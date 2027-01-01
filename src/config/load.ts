import { existsSync, statSync } from "node:fs";
import { ZodError } from "zod";
import { CONFIG_PATH, expandHome } from "../paths";
import { warnUnlessQuiet } from "../util/quiet-warnings";
import { DEFAULT_UNSANDBOXED_COMMANDS, ATTENDED_ROLES, FIXER_PERSONA, VERIFIER_PERSONA, ConfigSchema, runtimeServesRole, type AgentSandbox, type Model, type ResolvedRoles, type ResolvedPersona, type TackConfig, type Connection, type RuntimeKind } from "./schema";
import { connectionOfKind, withBuiltInConnections } from "../publish/connections";
import { validateBootDependencies } from "../boot/dependencies";
import { modelFamily, repairStaleClaudePricing } from "../runtimes/catalog";

export class ConfigError extends Error {
  constructor(path: string, error: unknown) {
    const issues = error instanceof ZodError
      ? error.issues.map(issue => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      : [`(root): ${error instanceof Error ? error.message : String(error)}`];
    super(`Tack config at ${path} is invalid:\n${issues.map(issue => `  - ${issue}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/**
 * Loads and validates the user's config. The config file is a `.ts` module that
 * `export default`s a config object (Bun imports it natively). The import is keyed
 * by mtime because Bun caches modules by specifier: a command that edits the config
 * and then reloads it (e.g. `models sync`) would otherwise get the stale copy.
 */
export async function loadConfig(path = CONFIG_PATH): Promise<TackConfig> {
  if (!existsSync(path)) {
    throw new Error(`No config found at ${path}. Run \`tack init\` to create one.`);
  }
  let parsed: ReturnType<typeof ConfigSchema.parse>;
  try {
    const mod = (await import(`${path}?v=${statSync(path).mtimeMs}`)) as { default?: unknown; config?: unknown };
    const raw = mod.default ?? mod.config;
    if (raw === undefined) {
      throw new Error(`Config at ${path} must \`export default\` a config object.`);
    }
    rejectRemovedKeys(raw);
    parsed = ConfigSchema.parse(raw);
  } catch (error) {
    throw new ConfigError(path, error);
  }
  if (parsed.browser?.chromePath) warnChromePathOnce();
  if (parsed.agentHost !== undefined) warnAgentHostOnce();

  // Normalize once so all consumers see ordered, distinct candidate keys.
  const { projection: projectionRole, agent: legacyAgent, ...requiredRoles } = parsed.roles;
  const roles = Object.fromEntries(
    Object.entries({ ...requiredRoles, projection: projectionRole ?? parsed.roles.supervisor }).map(([role, value]) => [role, [...new Set(Array.isArray(value) ? value : [value])]]),
  ) as ResolvedRoles;
  const repairs = repairStaleClaudePricing(parsed.models);
  if (repairs.size) warnStalePricingOnce([...repairs.keys()]);
  const models: Model[] = parsed.models.map((authored) => {
    const model = repairs.has(authored.key) ? { ...authored, pricing: repairs.get(authored.key)! } : authored;
    if (!model.gateway) return model;
    if (model.runtime === "grok") throw new Error(`Model "${model.key}" uses the openrouter gateway, which has no launcher for the grok runtime.`);
    const settings = parsed.gateways?.[model.gateway]?.[model.runtime];
    return { ...model, launcher: { bin: expandHome(settings?.bin ?? "ori"), args: settings?.args ?? [model.runtime] } };
  });
  const byKey = new Map(models.map((m) => [m.key, m]));
  for (const [role, keys] of Object.entries(roles)) {
    for (const key of keys) {
      if (!byKey.has(key)) {
        const known = [...byKey.keys()].join(", ") || "(none)";
        throw new Error(`roles.${role} = "${key}" is not a defined model. Known: ${known}`);
      }
    }
  }
  for (const role of ATTENDED_ROLES) {
    const incompatible = roles[role].find((key) => !runtimeServesRole(byKey.get(key)!, role));
    if (incompatible) {
      throw new Error(
        `roles.${role} = "${incompatible}" uses the grok runtime, which Tack supports for headless runs only (agent, summary, reviews, PR fixes). ` +
          `The ${role} role needs the attended hooks (plan approval, prompt and permission notifications) that only claude implements — pin it to a claude or codex model.` +
          (role === "projection" && !projectionRole ? " (roles.projection defaults to roles.supervisor when unset.)" : ""),
      );
    }
  }

  const names = new Set<string>();
  const personas: ResolvedPersona[] = parsed.personas.map((persona) => {
    if (names.has(persona.name)) throw new Error(`Duplicate persona name "${persona.name}".`);
    names.add(persona.name);
    const model = [...new Set(typeof persona.model === "string" ? [persona.model] : persona.model)];
    for (const key of model) {
      if (!byKey.has(key)) {
        throw new Error(`personas.${persona.name}.model = "${key}" is not a defined model. Known: ${[...byKey.keys()].join(", ") || "(none)"}`);
      }
      if (persona.runtime && byKey.get(key)!.runtime !== persona.runtime) throw new Error(`personas.${persona.name}.model = "${key}" uses runtime "${byKey.get(key)!.runtime}", not persona runtime "${persona.runtime}".`);
    }
    return { ...persona, model, runtimes: [...new Set(model.map((key) => byKey.get(key)!.runtime))] };
  });
  if (!names.has("builder") && legacyAgent) {
    const model = [...new Set(Array.isArray(legacyAgent) ? legacyAgent : [legacyAgent])];
    for (const key of model) {
      if (!byKey.has(key)) throw new Error(`roles.agent = "${key}" is not a defined model. Known: ${[...byKey.keys()].join(", ") || "(none)"}`);
    }
    personas.push({ name: "builder", description: "Implement the assigned task.", model, runtimes: [...new Set(model.map((key) => byKey.get(key)!.runtime))], permissions: { access: "write", canOpenPr: true, network: "sandbox" } });
    names.add("builder");
    warnUnlessQuiet("! roles.agent is deprecated; configure the builder persona instead.");
  }
  for (const persona of personas) {
    if (persona.name === FIXER_PERSONA && persona.permissions.access !== "write") throw new Error('Persona "fixer" requires write access.');
    if (persona.name === VERIFIER_PERSONA) {
      if (persona.runtime && persona.runtime !== "claude") throw new Error('Persona "verifier" requires runtime "claude".');
      if (persona.model.some(key => { const m = byKey.get(key)!; return m.runtime !== "claude" || !!m.gateway; })) throw new Error('Persona "verifier" requires claude models without a gateway.');
      if (persona.permissions.access !== "read" || persona.permissions.canOpenPr) throw new Error('Persona "verifier" requires read access and canOpenPr false.');
    }
    if (persona.permissions.access !== "write") continue;
    const ungated = persona.model.map((key) => byKey.get(key)!).filter((m) => !runtimeHasPreActionGate(m.runtime));
    if (ungated.length) warnUngatedWriteOnce(persona.name, ungated);
  }
  for (const name of ["builder", "monitor", "fixer"]) if (!names.has(name)) throw new Error(name === "fixer" ? `Required persona "fixer" is missing. Add one to personas, e.g. { name: "fixer", description: "Address PR review feedback, failing CI and merge conflicts.", model: "${parsed.models[0]?.key ?? "<a defined model>"}", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }.` : `Required persona "${name}" is missing.`);

  if (parsed.jira?.watch.model && !byKey.has(parsed.jira.watch.model)) {
    throw new Error(`jira.watch.model = "${parsed.jira.watch.model}" is not a defined model. Known: ${[...byKey.keys()].join(", ") || "(none)"}`);
  }

  for (const project of parsed.projects) {
    if (project.boot?.recipe && !parsed.bootRecipes[project.boot.recipe])
      throw new Error(`projects.${project.name}.boot.recipe = "${project.boot.recipe}" is not a bootRecipes entry. Known: ${Object.keys(parsed.bootRecipes).join(", ") || "(none)"}`);
    if (project.frontend && !(project.boot?.url ?? (project.boot?.recipe ? parsed.bootRecipes[project.boot.recipe]?.url : undefined)))
      throw new Error(`projects.${project.name}.frontend is true but it has no boot url; set boot.url (or a url on its boot recipe) to the address the app serves`);
  }
  validateBootDependencies(parsed.projects);

  const hostNames = new Set<string>();
  for (const { name } of parsed.hosts) {
    if (hostNames.has(name)) throw new Error(`Duplicate host name "${name}".`);
    hostNames.add(name);
  }
  parsed.hosts.forEach((host, index) => {
    if (host.duties && index > 0) throw new Error(`hosts.${host.name}.duties is only supported on the first entry in hosts (background duties run on hosts[0], like agents).`);
  });

  if (!parsed.hosts.length && parsed.personas.some(p => p.placement === "remote")) throw new Error(`A persona with placement "remote" requires at least one entry in hosts.`);

  const claudeAvailable = () => Boolean(parsed.runtimes.claude || models.some(m => m.runtime === "claude" && !m.gateway) || Bun.which("claude"));
  const resolved = resolveProjectionConfig(parsed, claudeAvailable);
  const connectionNames = new Set<string>(), mounted = new Set<string>();
  const connections: Connection[] = resolved.connections.map((connection) => {
    if (connectionNames.has(connection.name)) throw new Error(`Duplicate connection name "${connection.name}".`);
    connectionNames.add(connection.name);
    const servers = connection.mcpServers ?? (connection.kind === "confluence" ? [{ name: "Atlassian" }] : connection.kind === "google-doc" ? [{ name: "claude_ai_Google_Drive" }] : []);
    const serverNames = new Set<string>();
    for (const server of servers) {
      if ("host" in server && server.host && !hostNames.has(server.host)) throw new Error(`Connection "${connection.name}" server "${server.name}" runs on host "${server.host}", which is not an entry in hosts.`);
      if (serverNames.has(server.name)) throw new Error(`Connection "${connection.name}" has duplicate server "${server.name}".`);
      serverNames.add(server.name);
    }
    const tools = connection.tools?.map((entry) => {
      const value = typeof entry === "string" ? entry : entry.name;
      if (!value || value.includes("*")) throw new Error(`Connection "${connection.name}" has invalid tool "${value}".`);
      let name = value;
      if (!value.startsWith("mcp__")) {
        if (servers.length !== 1) throw new Error(`Connection "${connection.name}" requires fully qualified tool names when it does not have exactly one server.`);
        name = `mcp__${servers[0]!.name}__${value}`;
      }
      if (![...serverNames].some(server => name.startsWith(`mcp__${server}__`) && name.length > `mcp__${server}__`.length)) throw new Error(`Connection "${connection.name}" has invalid tool "${value}".`);
      return { name, readOnly: typeof entry !== "string" && entry.readOnly === true };
    });
    if (tools && !tools.length) throw new Error(`Connection "${connection.name}" has empty tools.`);
    if (tools && new Set(tools.map(t => t.name)).size !== tools.length) throw new Error(`Connection "${connection.name}" has duplicate tools.`);
    if (connection.kind === "mcp" && !tools) {
      if (connection.runtime || connection.model) throw new Error(`Connection "${connection.name}" without tools cannot set runtime or model.`);
      for (const server of servers) {
        if (!("command" in server) && !("url" in server)) throw new Error(`Connection "${connection.name}" without tools requires inline servers.`);
        if (mounted.has(server.name)) throw new Error(`Duplicate mounted MCP server "${server.name}".`);
        mounted.add(server.name);
      }
    }
    if (connection.kind === "mcp" && tools && !connection.model && !connection.runtime && !models.some(m => m.runtime === "claude" && !m.gateway)) throw new Error(`Connection "${connection.name}" requires a configured claude model without a gateway.`);
    const model = connection.model ? byKey.get(connection.model) : connection.runtime ? models.find(m => m.runtime === connection.runtime && !m.gateway) : undefined;
    if ((connection.model || connection.runtime) && !model) throw new Error(`Connection "${connection.name}" has no matching configured model.`);
    if (connection.runtime && model && model.runtime !== connection.runtime) throw new Error(`Connection "${connection.name}" runtime and model disagree.`);
    if (model && (connection.kind === "local" ? !runtimeServesRole(model, "projection") : model.runtime !== "claude" || !!model.gateway)) throw new Error(`Connection "${connection.name}" requires ${connection.kind === "local" ? "a projection-capable model" : "a claude model without a gateway"}.`);
    return { ...connection, ...(connection.mcpServers || servers.length ? { mcpServers: servers.map(s => "command" in s && !s.host ? { ...s, command: expandHome(s.command) } : s) } : {}), ...(tools ? { tools } : {}), ...(model ? { runtime: model.runtime, model: model.key } : {}) };
  });
  if (parsed.jira) {
    const connection = connections.find(c => c.name === parsed.jira!.connection);
    const servers = connection?.mcpServers ?? [];
    if (servers.length !== 1 || !("command" in servers[0]!)) throw new Error(`jira.connection = "${parsed.jira.connection}" must name a connection with exactly one inline stdio server.`);
  }
  const projections = resolved.projections;

  return {
    bootRecipes: parsed.bootRecipes,
    hosts: parsed.hosts,
    projects: parsed.projects.map((p) => ({
      ...p,
      path: expandHome(p.path),
      ...(p.agentSandbox ? { agentSandbox: expandSandbox(p.agentSandbox) } : {}),
    })),
    ...(parsed.projectsDir ? { projectsDir: expandHome(parsed.projectsDir) } : {}),
    models,
    gateways: parsed.gateways,
    roles,
    connections,
    projections,
    personas,
    runtimes: {
      claude: expandBin(parsed.runtimes.claude),
      codex: expandBin(parsed.runtimes.codex),
      grok: expandBin(parsed.runtimes.grok),
    },
    readAllowlist: parsed.readAllowlist.map(expandHome),
    ...(parsed.agentSandbox ? { agentSandbox: expandSandbox(parsed.agentSandbox) } : {}),
    prWatch: parsed.prWatch,
    baseCache: parsed.baseCache,
    dashboard: parsed.dashboard,
    agentReuse: parsed.agentReuse,
    autoOpenPrs: parsed.autoOpenPrs,
    autoLinkPrs: parsed.autoLinkPrs,
    autoLinkDocuments: parsed.autoLinkDocuments,
    draftPrs: parsed.draftPrs,
    jira: parsed.jira,
  };
}

function resolveProjectionConfig(parsed: ReturnType<typeof ConfigSchema.parse>, claudeAvailable: () => boolean) {
  const connections = withBuiltInConnections(parsed.connections as unknown as Connection[]);
  const explicit = parsed.projections?.defaultConnection;
  if (explicit && !connections.some(c => c.name === explicit && c.kind !== "mcp")) throw new Error(`projections.defaultConnection = "${explicit}" is not a publish connection.`);
  if (explicit) return { connections, projections: { defaultConnection: explicit } };
  const kind = claudeAvailable() ? "claude-artifact" : "local";
  const fallback = connectionOfKind({ connections }, kind) ?? connections.find(c => c.kind !== "mcp");
  if (!fallback) throw new Error("No publish connection is configured. Add a publish destination to connections.");
  return { connections, projections: { defaultConnection: fallback.name } };
}

function rejectRemovedKeys(raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const obj = raw as Record<string, any>;
  const reject = (o: any, key: string, path: string, replacement: string) => {
    if (o && typeof o === "object" && Object.hasOwn(o, key)) throw new Error(`${path} was removed; use ${replacement}.`);
  };
  reject(obj, "supervisorConnectors", "supervisorConnectors", "connections");
  reject(obj, "supervisorMcpServers", "supervisorMcpServers", "connections[].mcpServers");
  reject(obj, "readme", "readme", "connections and projections");
  reject(obj.roles, "readme", "roles.readme", "roles.projection");
  reject(obj.roles, "connector", "roles.connector", "connections[].model");
  reject(obj.jira, "mcpServer", "jira.mcpServer", "jira.connection");
  if (Array.isArray(obj.connections)) for (const c of obj.connections) reject(c, "mcpServer", "connections[].mcpServer", "connections[].mcpServers");
}

function expandSandbox(s: AgentSandbox): AgentSandbox {
  return { ...s, allowedDomains: s.allowedDomains, readPaths: s.readPaths.map(expandHome), writePaths: s.writePaths.map(expandHome) };
}

/**
 * The sandbox allowances for `projectName`'s worktree agents: the de-duplicated
 * union of the top-level and per-project blocks, including installer defaults.
 */
export function effectiveAgentSandbox(config: TackConfig, projectName: string): AgentSandbox | undefined {
  const project = config.projects.find((p) => p.name === projectName)?.agentSandbox;
  const blocks = [config.agentSandbox, project].filter((b): b is AgentSandbox => !!b);
  const union = (key: "allowedDomains" | "readPaths" | "writePaths") => [...new Set(blocks.flatMap((b) => b[key]))];
  return {
    allowedDomains: union("allowedDomains"), readPaths: union("readPaths"), writePaths: union("writePaths"),
    ...(blocks.some((b) => b.allowLocalBinding) ? { allowLocalBinding: true } : {}),
    unsandboxedCommands: [...new Set([...(config.agentSandbox?.unsandboxedCommands ?? DEFAULT_UNSANDBOXED_COMMANDS), ...(project?.unsandboxedCommands ?? [])])],
  };
}

/** Home-expands a runtime's `bin` path, if set. */
function expandBin(
  settings: { bin?: string; version?: string } | undefined,
): { bin?: string; version?: string } | undefined {
  if (!settings) return undefined;
  return { ...settings, bin: settings.bin ? expandHome(settings.bin) : undefined };
}

/** Resolves a model by its key, throwing a clear error if it isn't defined. */
export function resolveModel(config: TackConfig, key: string): Model {
  const model = config.models.find((m) => m.key === key);
  if (!model) {
    const known = config.models.map((m) => m.key).join(", ") || "(none)";
    throw new Error(`Unknown model "${key}". Defined: ${known}`);
  }
  return model;
}

/** Returns the distinct candidate keys for a functional role, in config order. */
export function roleModelKeys(config: TackConfig, role: keyof ResolvedRoles): string[] {
  return config.roles[role] ?? [];
}

/** Picks uniformly among a role's models; a single candidate is always used. */
export function modelForRole(config: TackConfig, role: keyof ResolvedRoles, rng = Math.random): Model {
  const keys = roleModelKeys(config, role);
  return resolveModel(config, keys.length === 1 ? keys[0]! : keys[Math.floor(rng() * keys.length)]!);
}

/** Resolve a configured reviewer lens, with actionable typo feedback. */
export function resolvePersona(config: TackConfig, name: string): ResolvedPersona {
  const persona = config.personas.find((p) => p.name === name);
  if (!persona) throw new Error(`Unknown persona "${name}". Known: ${config.personas.map((p) => p.name).join(", ") || "(none)"}`);
  return persona;
}

export function fixerPersona(config: TackConfig): ResolvedPersona {
  return resolvePersona(config, FIXER_PERSONA);
}

export function agentPersona(config: TackConfig, agent: { persona: string | null; fix_target_pr_id: string | null; workspace_type: string | null }): ResolvedPersona {
  if (agent.fix_target_pr_id != null && !agent.workspace_type) return fixerPersona(config);
  return resolvePersona(config, agent.persona ?? "builder");
}

/** Prefer another model's perspective without making a single-model setup unusable. */
export function modelForPersona(config: TackConfig, persona: ResolvedPersona,
  { avoidKey, rng = Math.random }: { avoidKey?: string | null; rng?: () => number } = {}): Model {
  const candidates = persona.model;
  if (persona.background && avoidKey) {
    const author = resolveModel(config, avoidKey);
    const differentFamily = candidates.filter((key) => modelFamily(resolveModel(config, key).id) !== modelFamily(author.id));
    if (differentFamily.length) return resolveModel(config, differentFamily.length === 1 ? differentFamily[0]! : differentFamily[Math.floor(rng() * differentFamily.length)]!);
    warnUnlessQuiet(`! Background persona "${persona.name}" has no model in a different family from "${avoidKey}"; using the same family.`);
  }
  const different = candidates.filter((key) => key !== avoidKey);
  const keys = different.length ? different : candidates;
  return resolveModel(config, keys.length === 1 ? keys[0]! : keys[Math.floor(rng() * keys.length)]!);
}

/**
 * Whether write runs on this runtime get the `tack gate check` PreToolUse hook. Only
 * claude: codex 0.163 loads `-c hooks…` but leaves them untrusted without a persisted
 * `trusted_hash`, and its only bypass (`--dangerously-bypass-hook-trust`) would also run
 * hooks an agent plants in the worktree. Grok has no gate.
 */
export function runtimeHasPreActionGate(runtime: RuntimeKind): boolean {
  return runtime === "claude";
}

export function ungatedWriteWarning(persona: string, models: Pick<Model, "key" | "runtime">[]): string {
  return `personas.${persona}: models ${models.map((m) => `${m.key} (${m.runtime})`).join(", ")} run without the pre-action gate; only claude models are gated.`;
}

const warnedUngatedWrite = new Set<string>();
function warnUngatedWriteOnce(persona: string, models: Model[]): void {
  const message = `! ${ungatedWriteWarning(persona, models)}`;
  if (warnedUngatedWrite.has(message)) return;
  warnedUngatedWrite.add(message);
  warnUnlessQuiet(message);
}

const warnedStalePricing = new Set<string>();
/** stderr only: MCP servers own stdout. */
function warnStalePricingOnce(keys: string[]): void {
  const message = `! Stale Claude pricing in config.ts for ${keys.join(", ")} is corrected in memory; run \`tack models sync\` to update config.ts`;
  if (warnedStalePricing.has(message)) return;
  warnedStalePricing.add(message);
  warnUnlessQuiet(message);
}

export const CHROME_PATH_DEPRECATION = "screenshots now use Claude in Chrome in an attended session; browser.chromePath is ignored";
let warnedChromePath = false;
/** stderr only, once per process: MCP servers load config and own stdout. */
function warnChromePathOnce(): void {
  if (warnedChromePath) return;
  warnedChromePath = true;
  warnUnlessQuiet(`! ${CHROME_PATH_DEPRECATION}`);
}

export const AGENT_HOST_DEPRECATION = "agentHost is no longer used; agents run on the first entry in hosts";
let warnedAgentHost = false;
function warnAgentHostOnce(): void {
  if (warnedAgentHost) return;
  warnedAgentHost = true;
  warnUnlessQuiet(`! ${AGENT_HOST_DEPRECATION}`);
}

export function inlineConnectionServers(connection: Connection): import("./schema").McpServer[] {
  return (connection.mcpServers ?? []).filter((s): s is import("./schema").McpServer => "command" in s || "url" in s);
}
export function mountedConnectionServers(config: TackConfig): import("./schema").McpServer[] {
  return (config.connections ?? []).filter(c => c.kind === "mcp" && !c.tools).flatMap(inlineConnectionServers);
}
