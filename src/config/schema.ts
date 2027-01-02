import { z } from "zod";
import { PUBLISHER_KINDS, type PublisherKind } from "../publish/types";
import { DEFAULT_PANES, type PaneSizes } from "../dashboard/layout";

/**
 * A runtime is the coding CLI Tack drives as a subprocess. Every model belongs to
 * exactly one runtime. Bedrock (for open-weight models) is intentionally absent
 * until Chime approves it — when it lands it becomes a third runtime here.
 */
export const RuntimeKind = z.enum(["claude", "codex", "grok"]);
export type RuntimeKind = z.infer<typeof RuntimeKind>;

/** Roles whose attended hooks (plan approval, prompt and permission notifications)
 * only claude implements, so headless-only runtimes can't back them. */
export const FIXER_PERSONA = "fixer";
export const VERIFIER_PERSONA = "verifier";

export const ATTENDED_ROLES = ["supervisor", "projection"] as const;
const HEADLESS_ONLY_RUNTIMES: readonly RuntimeKind[] = ["grok"];

export function runtimeServesRole(model: Pick<Model, "runtime"> | RuntimeKind, role: string): boolean {
  const runtime = typeof model === "string" ? model : model.runtime;
  return !(HEADLESS_ONLY_RUNTIMES.includes(runtime) && (ATTENDED_ROLES as readonly string[]).includes(role));
}

/**
 * Structured facts about a repo's tech stack, auto-filled by the summary model
 * alongside `description`. Kept separate from the prose description so the
 * supervisor can route on stack (`language`, `frameworks`) as well as purpose.
 */
export const ProjectMetadataSchema = z.object({
  /** The primary programming language the repo is written in, e.g. "TypeScript". */
  language: z.string().min(1),
  /** The 5-10 most prominent frameworks/libraries/tools used in the repo. */
  frameworks: z.array(z.string()).default([]),
});
export type ProjectMetadata = z.infer<typeof ProjectMetadataSchema>;

/** Named recipes let projects reuse one boot procedure while retaining local overrides. */
export const BootRecipeSchema = z.object({
  vars: z.record(z.string(), z.string()).optional(),
  up: z.array(z.string()).optional(), run: z.string().optional(), workers: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), z.string()).optional(),
  down: z.array(z.string()).optional(), status: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(), url: z.string().optional(), lock: z.string().optional(),
});
export type BootRecipe = z.infer<typeof BootRecipeSchema>;

export const DEFAULT_ALLOWED_AUTHORS = ["cursor", "coderabbitai", "copilot-pull-request-reviewer", "copilot"] as const;

const allowAuthorsSchema = (bots: string[]) => z.preprocess(
  (value) => Array.isArray(value) ? { bots: value, humans: [] } : value,
  z.object({ bots: z.array(z.string().min(1)).default(bots), humans: z.array(z.string().min(1)).default([]) }),
);
export const AllowAuthorsSchema = allowAuthorsSchema([]);
export type AllowAuthors = z.infer<typeof AllowAuthorsSchema>;
/**
 * Extra network hosts and paths a worktree agent's shell commands may use, for
 * toolchains (private gem/npm registries, version managers) the default sandbox
 * blocks. Ops changes require human confirmation because it widens the agent sandbox.
 */
export const DEFAULT_UNSANDBOXED_COMMANDS = [
  "bundle install", "bundle update", "bundle lock", "bundle add", "gem install",
  "npm install", "npm ci", "yarn install", "yarn add", "pnpm install", "pnpm add",
  "bun install", "bun add", "pip install", "uv sync", "uv add", "uv pip install",
  "poetry install", "poetry lock", "go mod download", "cargo fetch",
  "bin/rails generate", "bin/rails db:migrate", "bin/rails db:rollback",
];

export const AgentSandboxSchema = z.object({
  unsandboxedCommands: z.array(z.string().min(1)).optional(),
  allowedDomains: z.array(z.string().min(1)).default([]),
  allowLocalBinding: z.boolean().optional(),
  readPaths: z.array(z.string().min(1)).default([]),
  writePaths: z.array(z.string().min(1)).default([]),
});
export type AgentSandbox = z.infer<typeof AgentSandboxSchema>;

/** A machine running its own Tack, reached over SSH. Connectivity and auth stay in ~/.ssh/config. */
export const HostSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, "host names use letters, digits, '.', '_' and '-'"),
  ssh: z.string().regex(/^[^-\s]\S*$/, "ssh must be a host alias: no spaces, not starting with '-'"),
  remoteTackHome: z.string().min(1).optional(),
  remoteTackBin: z.string().min(1).optional(),
  /** Sandbox paths on the agent host. */
  sandbox: AgentSandboxSchema.optional(),
  /** Background duties that run their outside work on this box. Only `hosts[0]` is honored. */
  duties: z.strictObject({ github: z.boolean().default(false), monitor: z.boolean().default(false), watch: z.boolean().default(false) }).optional(),
});
export type HostConfig = z.infer<typeof HostSchema>;

export const ProjectSchema = z.object({
  placement: z.enum(["auto", "local"]).optional(),
  name: z.string().min(1),
  path: z.string().min(1),
  /** Canonical GitHub URL, set when the project was added from one. */
  repo: z.string().min(1).optional(),
  /** Load-bearing: the supervisor reasons over this to pick relevant repos. */
  description: z.string().min(1),
  /** Auto-filled tech-stack facts; optional so hand-authored configs stay valid. */
  metadata: ProjectMetadataSchema.optional(),
  prWatch: z.object({ allowAuthors: AllowAuthorsSchema.default({ bots: [], humans: [] }) }).optional(),
  frontend: z.boolean().optional(),
  boot: BootRecipeSchema.extend({ recipe: z.string().min(1).optional(), dependsOn: z.array(z.string().min(1)).optional() }).optional(),
  /** Unioned with the top-level `agentSandbox` for this project's agents. */
  agentSandbox: AgentSandboxSchema.optional(),
});
export type Project = z.infer<typeof ProjectSchema>;

/**
 * Optional pricing in USD per 1M tokens, used to compute cost when the runtime
 * doesn't report a dollar figure. The `codex` runtime reports tokens only, so its
 * models MUST carry pricing to get a cost; the `claude` runtime reports
 * `total_cost_usd` directly and ignores this.
 */
export const PricingSchema = z.object({
  inputPer1M: z.number().nonnegative().optional(),
  outputPer1M: z.number().nonnegative().optional(),
  cacheReadPer1M: z.number().nonnegative().optional(),
  cacheWritePer1M: z.number().nonnegative().optional(),
});
export type Pricing = z.infer<typeof PricingSchema>;

/**
 * A model available to Tack. `key` is the stable handle referenced by roles, and
 * is version-qualified (e.g. `opus-5`) so multiple versions of one model coexist;
 * `provider`/`name`/`version` describe the model (e.g. "anthropic" / "Opus" / "5");
 * `id` is what we pass to the CLI (`claude --model <id>` / `codex exec -m <id>`).
 * `effort` maps to `--effort` (claude) / `-c model_reasoning_effort=` (codex).
 */
export const ModelSchema = z.object({
  key: z.string().min(1),
  provider: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  runtime: RuntimeKind,
  gateway: z.enum(["openrouter"]).optional(),
  id: z.string().min(1),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  pricing: PricingSchema.optional(),
});
export type Launcher = { bin: string; args: string[] };
export type Model = z.infer<typeof ModelSchema> & { launcher?: Launcher };

const GatewayLauncherSchema = z.object({ bin: z.string().min(1).optional(), args: z.array(z.string()).optional() });
export const GatewaysSchema = z.object({
  openrouter: z.object({ claude: GatewayLauncherSchema.optional(), codex: GatewayLauncherSchema.optional() }).optional(),
});

/** A reviewer lens: description gives reviewer instructions. */
export const PersonaSchema = z.object({
  placement: z.enum(["auto", "local", "remote"]).optional(),
  name: z.string().min(1),
  description: z.string().min(1),
  model: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  runtime: RuntimeKind.optional(),
  permissions: z.object({
    access: z.enum(["read", "write"]).default("read"),
    canOpenPr: z.boolean().default(false),
    network: z.enum(["none", "sandbox"]).default("none"),
  }),
  background: z.boolean().optional(),
});
export type ResolvedPersona = Omit<z.infer<typeof PersonaSchema>, "model"> & { model: string[]; runtimes: RuntimeKind[] };

/**
 * Every functional role names one model key or a non-empty list of keys. Lists
 * are de-duplicated at load; multiple keys mean a uniform random pick per use.
 * `supervisor` plans and coordinates; `summary` is a cheap model for
 * chores like auto-describing a project from its README. All required so a
 * misconfiguration fails loudly at load rather than mid-run.
 */
export const RolesSchema = z.object({
  supervisor: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  summary: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  projection: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
});
export type Roles = z.infer<typeof RolesSchema>;
export type ResolvedRoles = Record<keyof Roles, string[]>;
const LegacyRolesSchema = RolesSchema.extend({
  agent: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
});

/**
 * How Tack reacts when a runtime's installed `--version` doesn't satisfy its
 * `version` pin. Self-updating CLIs (claude updates itself in the background) drift
 * from an exact pin constantly, so a hard failure is hostile by default:
 *  - `"warn"` (default): log one notice and keep going — the pin is advisory.
 *  - `"strict"`: a mismatch throws, stopping the run. For reproducible setups where
 *    an unexpected CLI upgrade must not silently change behavior.
 *  - `"off"`: don't check the version at all.
 * Lives here (not in code) so the choice is per-runtime and every runtime inherits it.
 */
export const VersionPolicy = z.enum(["warn", "strict", "off"]);
export type VersionPolicy = z.infer<typeof VersionPolicy>;

/**
 * Per-runtime binary + version pin. `bin` points Tack at a specific CLI
 * executable (defaults to the runtime name on PATH); `version` is checked against
 * the binary's `--version` before any run, with `versionPolicy` deciding how a
 * mismatch is handled (default `"warn"` — advisory, not fatal).
 */
export const RuntimeSettingsSchema = z.object({
  bin: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  versionPolicy: VersionPolicy.optional(),
});
export type RuntimeSettings = z.infer<typeof RuntimeSettingsSchema>;

export const RuntimesSchema = z
  .object({
    claude: RuntimeSettingsSchema.optional(),
    codex: RuntimeSettingsSchema.optional(),
    grok: RuntimeSettingsSchema.optional(),
  })
  .default({});
export type Runtimes = z.infer<typeof RuntimesSchema>;

/**
 * An extra MCP server to mount for the supervisor, beyond Tack's own tool server.
 * The supervisor runs with `--strict-mcp-config`, so it sees ONLY Tack's servers
 * plus whatever is listed here — it never inherits the user's global or plugin MCP
 * config from the filesystem. Use this to give the supervisor read access to an
 * external source it must reason over (e.g. a JIRA/Atlassian MCP server so it can
 * open a ticket named in the problem). NOTE: a mounted server's tools are
 * auto-allowed under the supervisor's read-only posture, so only mount servers
 * whose use you accept — including any write tools they expose.
 *
 * Two forms, exactly one of `command` / `url`:
 *  - stdio `{ name, command, args?, env? }` — Tack's runtime spawns the process;
 *    `env` passes settings through to it.
 *  - http `{ name, url, headers? }` — a streamable-HTTP server. The runtime CLI
 *    owns any OAuth sign-in and token cache; `headers` is only for static,
 *    non-secret headers.
 */
/** `toolTimeoutSec` is Tack-internal (never user config): a per-call budget for slow
 * Tack tools such as a screenshot agent's `boot_app`, for runtimes that cap MCP calls. */
export type McpStdioServer = { name: string; command: string; args: string[]; env?: Record<string, string>; host?: string; toolTimeoutSec?: number };
export type McpHttpServer = { name: string; url: string; headers?: Record<string, string> };
export type McpServer = McpStdioServer | McpHttpServer;

export function isHttpMcpServer(s: McpServer): s is McpHttpServer {
  return "url" in s;
}

const httpUrl = z.string().refine((v) => {
  try {
    const { protocol } = new URL(v);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}, "must be an http(s) URL");

export const McpServerSchema = z
  .object({
    name: z.string().min(1),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    host: z.string().min(1).optional(),
    url: httpUrl.optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .superRefine((s, ctx) => {
    if (s.command !== undefined && s.url !== undefined)
      ctx.addIssue({ code: "custom", message: `MCP server "${s.name}" sets both command and url; use command for a stdio server or url for an HTTP server, not both` });
    else if (s.command === undefined && s.url === undefined)
      ctx.addIssue({ code: "custom", message: `MCP server "${s.name}" needs either command (stdio) or url (HTTP)` });
    else if (s.url !== undefined && (s.args !== undefined || s.env !== undefined || s.host !== undefined))
      ctx.addIssue({ code: "custom", message: `MCP server "${s.name}" is an HTTP server; args, env and host apply only to command-based servers` });
    else if (s.command !== undefined && s.headers !== undefined)
      ctx.addIssue({ code: "custom", message: `MCP server "${s.name}" is a command-based server; headers apply only to url-based servers` });
  })
  .transform((s): McpServer =>
    s.url !== undefined
      ? { name: s.name, url: s.url, ...(s.headers ? { headers: s.headers } : {}) }
      : { name: s.name, command: s.command!, args: s.args ?? [], ...(s.env ? { env: s.env } : {}), ...(s.host ? { host: s.host } : {}) },
  );

const panePercent = z.number().int().min(1).max(99).optional();

const paneColumn = (top: number | undefined, bottom: number | undefined, fallback: [number, number]): [number, number] =>
  top === undefined && bottom === undefined ? fallback : [top ?? 100 - bottom!, bottom ?? 100 - top!];

const DashboardPanesSchema = z
  .object({ sessions: panePercent, hold: panePercent, inbox: panePercent, prs: panePercent })
  .transform((p): PaneSizes => {
    const [sessions, hold] = paneColumn(p.sessions, p.hold, [DEFAULT_PANES.sessions, DEFAULT_PANES.hold]);
    const [inbox, prs] = paneColumn(p.inbox, p.prs, [DEFAULT_PANES.inbox, DEFAULT_PANES.prs]);
    return { sessions, hold, inbox, prs };
  })
  .superRefine((p, ctx) => {
    if (p.sessions + p.hold !== 100)
      ctx.addIssue({ code: "custom", path: ["sessions"], message: `dashboard.panes.sessions + dashboard.panes.hold must equal 100 (got ${p.sessions} + ${p.hold})` });
    if (p.inbox + p.prs !== 100)
      ctx.addIssue({ code: "custom", path: ["inbox"], message: `dashboard.panes.inbox + dashboard.panes.prs must equal 100 (got ${p.inbox} + ${p.prs})` });
  })
  .default(DEFAULT_PANES);

/**
 * PR watch: each session with open PRs runs a background watcher that polls them
 * every `intervalSeconds`. This also sets how often `tack dashboard` refreshes PR
 * status and restarts missing watchers. New review feedback from allowed authors,
 * failing CI (`fixCi`, default true), or a merge conflict spawns a `pr_fix` agent;
 * afterwards Tack pushes its commits
 * (`autoPush`, always non-force) and replies to each comment on GitHub (`reply`).
 * `autoReady` promotes drafts once all feedback is addressed and CI is green.
 * `maxFixRunsPerDay` caps automatic (watcher) fix runs per PR per rolling 24h;
 * supervisor fix_pr runs are exempt. Failed automatic runs count to prevent loops.
 */
export const PrWatchSchema = z
  .object({
    enabled: z.boolean().default(true),
    intervalSeconds: z.number().min(60).default(300),
    autoReady: z.boolean().default(true),
    autoPush: z.boolean().default(true),
    reply: z.boolean().default(true),
    fixCi: z.boolean().default(true),
    allowAuthors: allowAuthorsSchema([...DEFAULT_ALLOWED_AUTHORS]).default({ bots: [...DEFAULT_ALLOWED_AUTHORS], humans: [] }),
    maxFixRunsPerDay: z.number().int().nonnegative().default(5),
  })
  .default({
    enabled: true,
    intervalSeconds: 300,
    autoReady: true,
    autoPush: true,
    reply: true,
    fixCi: true,
    allowAuthors: { bots: [...DEFAULT_ALLOWED_AUTHORS], humans: [] },
    maxFixRunsPerDay: 5,
  });
export type PrWatch = z.infer<typeof PrWatchSchema>;

export const JiraConfigSchema = z.object({
  connection: z.string().min(1),
  siteUrl: z.string().min(1),
  cloudId: z.string().min(1).optional(),
  watch: z.object({
    mode: z.enum(["off", "evaluate", "update"]).default("off"),
    intervalSeconds: z.number().int().positive().default(300),
    comment: z.boolean().default(true),
    start: z.boolean().default(true),
    model: z.string().min(1).optional(),
  }).prefault({}),
});
export type JiraConfig = z.infer<typeof JiraConfigSchema>;

const connectionName = z.string().regex(/^[A-Za-z0-9_.-]+$/);
const inheritedServer = z.object({ name: z.string().min(1) }).strict();
export const ConnectionSchema = z.object({
  name: connectionName,
  kind: z.enum(["claude-artifact", "confluence", "google-doc", "local", "mcp"]),
  description: z.string().optional(), runtime: RuntimeKind.optional(), model: z.string().min(1).optional(),
  mcpServers: z.array(z.union([inheritedServer, McpServerSchema])).optional(),
  tools: z.array(z.union([z.string(), z.object({ name: z.string(), readOnly: z.boolean().optional() })])).optional(),
  site: z.string().min(1).optional(), spaceKey: z.string().min(1).optional(), parentId: z.string().min(1).optional(), folderId: z.string().min(1).optional(),
});
export type ConnectionServer = McpServer | { name: string };
export interface Connection {
  name: string;
  kind: PublisherKind | "mcp";
  description?: string;
  runtime?: RuntimeKind;
  model?: string;
  mcpServers?: ConnectionServer[];
  tools?: { name: string; readOnly: boolean }[];
  site?: string;
  spaceKey?: string;
  parentId?: string;
  folderId?: string;
}
export type SupervisorConnector = Connection & { tools: { name: string; readOnly: boolean }[] };

export const ConfigSchema = z.object({
  projects: z.array(ProjectSchema).default([]),
  /** Hosts available for agent execution. */
  hosts: z.array(HostSchema).default([]),
  agentHost: z.unknown().optional(),
  /** Where `projects add <github-url>` clones (`<projectsDir>/<repo>`); defaults to `REPOS_DIR/<owner>/<repo>`. */
  projectsDir: z.string().min(1).optional(),
  bootRecipes: z.record(z.string(), BootRecipeSchema).default({}),
  models: z.array(ModelSchema).default([]),
  roles: LegacyRolesSchema,
  /** Named external integrations and publishing destinations. */
  connections: z.array(ConnectionSchema).default([]),
  projections: z.object({ defaultConnection: z.string().min(1).optional() }).optional(),
  personas: z.array(PersonaSchema).default([]),
  /** Per-runtime binary path + pinned version. */
  runtimes: RuntimesSchema,
  gateways: GatewaysSchema.optional(),
  /** Extra read-only paths the supervisor may investigate beyond project roots. */
  readAllowlist: z.array(z.string()).default([]),
  /** Sandbox allowances for every worktree agent (see `AgentSandboxSchema`). */
  agentSandbox: AgentSandboxSchema.optional(),
  /** Background PR polling + auto-fix (see `PrWatchSchema`). */
  prWatch: PrWatchSchema,
  baseCache: z.object({ enabled: z.boolean().default(true), intervalSeconds: z.number().positive().default(120), maxAgeSeconds: z.number().nonnegative().default(600) }).default({ enabled: true, intervalSeconds: 120, maxAgeSeconds: 600 }),
  dashboard: z.object({
    shellAfterEdit: z.boolean().default(true),
    shellInTmux: z.boolean().default(true),
    panes: DashboardPanesSchema,
  }).default({ shellAfterEdit: true, shellInTmux: true, panes: DEFAULT_PANES }),
  agentReuse: z.object({
    enabled: z.boolean().default(true),
    maxIdleHours: z.number().nonnegative().default(24),
  }).default({ enabled: true, maxIdleHours: 24 }),
  /**
   * When the session's work is done, the supervisor commits and opens one PR per
   * unit of work in every affected repo on its own (default) — the N reviewable PRs
   * are the deliverable, and a human still reviews and merges each. Set `false` to
   * put PR opening back behind the human: the supervisor asks first, and each
   * `open_pr` call raises a per-call confirmation in attended sessions.
   */
  autoOpenPrs: z.boolean().default(true),
  /**
   * Adopt GitHub PR URLs found in the human's messages into the session (as
   * `link_pr` would) without waiting for the supervisor to call `link_pr`.
   * Local bookkeeping plus read-only `gh`; never writes to GitHub.
   */
  autoLinkPrs: z.boolean().default(true),
  /**
   * Link Confluence and Google document URLs found in the human's messages to the
   * session as documents. References only: nothing is fetched or stored.
   */
  autoLinkDocuments: z.boolean().default(true),
  /** Force new PRs to draft; the watcher promotes addressed, green PRs. */
  draftPrs: z.boolean().default(true),
  /** Optional Jira ticket tracking through a connection. */
  jira: JiraConfigSchema.optional(),
  /** Deprecated and ignored: screenshots now use Claude in Chrome in an attended
   * session. Still accepted so existing configs keep loading (with a warning). */
  browser: z.object({ chromePath: z.string().min(1).optional() }).optional(),
});

/** Shape accepted from a user's config file. */
export type TackConfigInput = z.input<typeof ConfigSchema>;

/** Fully resolved config used throughout the app (paths home-expanded, roles normalized). */
export interface TackConfig {
  projects: Project[];
  hosts?: HostConfig[];
  projectsDir?: string;
  bootRecipes: Record<string, BootRecipe>;
  models: Model[];
  roles: ResolvedRoles;
  connections?: Connection[];
  projections?: { defaultConnection: string };
  personas: ResolvedPersona[];
  runtimes: Runtimes;
  gateways?: z.infer<typeof GatewaysSchema>;
  readAllowlist: string[];
  agentSandbox?: AgentSandbox;
  prWatch: PrWatch;
  baseCache: { enabled: boolean; intervalSeconds: number; maxAgeSeconds: number };
  dashboard: { shellAfterEdit: boolean; shellInTmux: boolean; panes: PaneSizes };
  agentReuse: { enabled: boolean; maxIdleHours: number };
  autoOpenPrs: boolean;
  autoLinkPrs: boolean;
  autoLinkDocuments: boolean;
  draftPrs: boolean;
  jira?: JiraConfig;
}

/** Identity helper for config authoring: `export default defineConfig({...})`. */
export function defineConfig(input: TackConfigInput): TackConfigInput {
  return input;
}
