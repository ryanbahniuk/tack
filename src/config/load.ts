import { existsSync, statSync } from "node:fs";
import { CONFIG_PATH, expandHome } from "../paths";
import { DEFAULT_UNSANDBOXED_COMMANDS, ATTENDED_ROLES, ConfigSchema, isHttpMcpServer, runtimeServesRole, type AgentSandbox, type Model, type ResolvedRoles, type ResolvedPersona, type TackConfig, type Connection } from "./schema";
import { connectionOfKind, withBuiltInConnections } from "../publish/connections";
import { validateBootDependencies } from "../boot/dependencies";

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
  const mod = (await import(`${path}?v=${statSync(path).mtimeMs}`)) as { default?: unknown; config?: unknown };
  const raw = mod.default ?? mod.config;
  if (raw === undefined) {
    throw new Error(`Config at ${path} must \`export default\` a config object.`);
  }

  const parsed = ConfigSchema.parse(raw);
  if (parsed.browser?.chromePath) warnChromePathOnce();

  // Normalize once so all consumers see ordered, distinct candidate keys.
  const { readme: readmeRole, projection: projectionRole, connector, ...requiredRoles } = parsed.roles;
  if (readmeRole) warnDeprecatedOnce(projectionRole ? "roles.readme is deprecated and ignored because roles.projection is set" : "roles.readme is deprecated; rename it to roles.projection");
  const roles = Object.fromEntries(
    Object.entries({ ...requiredRoles, projection: projectionRole ?? readmeRole ?? parsed.roles.supervisor, ...(connector ? { connector } : {}) }).map(([role, value]) => [role, [...new Set(Array.isArray(value) ? value : [value])]]),
  ) as ResolvedRoles;
  const models: Model[] = parsed.models.map((model) => {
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
          (role === "projection" && !projectionRole && !readmeRole ? " (roles.projection defaults to roles.supervisor when unset.)" : ""),
      );
    }
  }

  const names = new Set<string>();
  const personas = parsed.personas.map((persona) => {
    if (names.has(persona.name)) throw new Error(`Duplicate persona name "${persona.name}".`);
    names.add(persona.name);
    const model = [...new Set(typeof persona.model === "string" ? [persona.model] : persona.model ?? [])];
    for (const key of model) {
      if (!byKey.has(key)) {
        throw new Error(`personas.${persona.name}.model = "${key}" is not a defined model. Known: ${[...byKey.keys()].join(", ") || "(none)"}`);
      }
    }
    return { ...persona, model };
  });

  if (parsed.jira?.watch.model && !byKey.has(parsed.jira.watch.model)) {
    throw new Error(`jira.watch.model = "${parsed.jira.watch.model}" is not a defined model. Known: ${[...byKey.keys()].join(", ") || "(none)"}`);
  }

  // `jira.mcpServer` must name a mounted server — a typo would otherwise surface only
  // as a silent "jira unavailable" on the dashboard, so fail loudly here instead.
  if (parsed.jira) {
    const server = parsed.supervisorMcpServers.find((s) => s.name === parsed.jira!.mcpServer);
    if (!server) {
      const known = parsed.supervisorMcpServers.map((s) => s.name).join(", ") || "(none)";
      throw new Error(
        `jira.mcpServer = "${parsed.jira.mcpServer}" is not a supervisorMcpServers entry. Known: ${known}`,
      );
    }
    if (isHttpMcpServer(server))
      throw new Error(
        `jira.mcpServer = "${server.name}" is an HTTP server; Tack's Jira watcher needs a command-based (stdio) server`,
      );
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

  const claudeAvailable = () => Boolean(parsed.runtimes.claude || models.some(m => m.runtime === "claude" && !m.gateway) || Bun.which("claude"));
  const { connections, projections } = resolveProjectionConfig(parsed, claudeAvailable);

  const connectorNames = new Set<string>();
  const supervisorConnectors = parsed.supervisorConnectors.map((connector) => {
    if (connectorNames.has(connector.name)) throw new Error(`Duplicate supervisor connector "${connector.name}".`);
    connectorNames.add(connector.name);
    if (!connector.tools.length) throw new Error(`Connector "${connector.name}" has empty tools.`);
    const names = new Set<string>();
    const prefix = `mcp__${connector.name}__`;
    const tools = connector.tools.map((entry) => {
      const value = typeof entry === "string" ? entry : entry.name;
      if (!value || value.includes("*") || (value.startsWith("mcp__") && (!value.startsWith(prefix) || value.length === prefix.length)))
        throw new Error(`Connector "${connector.name}" has invalid tool "${value}".`);
      const name = value.startsWith("mcp__") ? value : prefix + value;
      if (names.has(name)) throw new Error(`Connector "${connector.name}" has duplicate tool "${value}".`);
      names.add(name);
      return { name, readOnly: typeof entry !== "string" && entry.readOnly === true };
    });
    return { name: connector.name, ...(connector.description === undefined ? {} : { description: connector.description }), tools };
  });

  return {
    supervisorConnectors,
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
    // Home-expand each server's command so a `~/bin/...` launcher resolves; args
    // are left verbatim (they're the server's own flags, not Tack-owned paths).
    supervisorMcpServers: parsed.supervisorMcpServers.map((s) =>
      isHttpMcpServer(s) ? s : { ...s, command: expandHome(s.command) },
    ),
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

function resolveProjectionConfig(parsed: ReturnType<typeof ConfigSchema.parse>, claudeAvailable: () => boolean): { connections: Connection[]; projections: { defaultConnection: string } } {
  const declared: Connection[] = parsed.connections;
  const names = new Set<string>();
  for (const { name } of declared) {
    if (names.has(name)) throw new Error(`Duplicate connection name "${name}".`);
    names.add(name);
  }
  const legacy = parsed.readme;
  for (const [key, kind] of [["confluence", "confluence"], ["googleDoc", "google-doc"]] as const) {
    if (!legacy?.[key]) continue;
    warnDeprecatedOnce(declared.some(c => c.kind === kind || c.name === kind)
      ? `readme.${key} is deprecated and ignored because connections defines ${kind}`
      : `readme.${key} is deprecated; move it to a ${kind} entry in connections`);
  }
  const connections = withBuiltInConnections(declared, { confluence: legacy?.confluence, "google-doc": legacy?.googleDoc });
  if (legacy?.publisher) warnDeprecatedOnce("readme.publisher is deprecated; use projections.defaultConnection");
  const explicit = parsed.projections?.defaultConnection;
  if (explicit && !connections.some(c => c.name === explicit))
    throw new Error(`projections.defaultConnection = "${explicit}" is not a connection. Known: ${connections.map(c => c.name).join(", ")}`);
  const kind = legacy?.publisher ?? (claudeAvailable() ? "claude-artifact" : "local");
  return { connections, projections: { defaultConnection: explicit ?? (connectionOfKind({ connections }, kind) ?? connections[0]!).name } };
}

const warned = new Set<string>();
function warnDeprecatedOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`! ${message}`);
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

/** Prefer another model's perspective without making a single-model setup unusable. */
export function modelForPersona(config: TackConfig, persona: ResolvedPersona,
  { avoidKey, rng = Math.random }: { avoidKey?: string | null; rng?: () => number } = {}): Model {
  const candidates = persona.model.length ? persona.model : roleModelKeys(config, "agent");
  const different = candidates.filter((key) => key !== avoidKey);
  const keys = different.length ? different : candidates;
  return resolveModel(config, keys.length === 1 ? keys[0]! : keys[Math.floor(rng() * keys.length)]!);
}

export const CHROME_PATH_DEPRECATION = "screenshots now use Claude in Chrome in an attended session; browser.chromePath is ignored";
let warnedChromePath = false;
/** stderr only, once per process: MCP servers load config and own stdout. */
function warnChromePathOnce(): void {
  if (warnedChromePath) return;
  warnedChromePath = true;
  console.warn(`! ${CHROME_PATH_DEPRECATION}`);
}
