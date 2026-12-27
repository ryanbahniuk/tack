import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { topLevelPropertySource, replaceTopLevelProperty, serializeModels, serializeProjects, serializeRoles, serializeRuntimes, toTsLiteral } from "./edit";
import { formatConfigSource } from "./format";
import { loadConfig } from "./load";
import { ConfigSchema, ModelSchema, ProjectSchema, RolesSchema, RuntimesSchema, type TackConfig } from "./schema";

/**
 * Structured edits to the user's `config.ts`, built for the ops agent's
 * `update_config` tool (and reusable by a future CLI). A change is computed and
 * fully validated first (`prepareConfigChange`) so the human can be shown an exact
 * diff, then written only on confirmation (`commitConfigChange`). Edits apply to
 * the RAW authored export, never the parsed config, so schema defaults the user
 * never wrote don't get baked into their file, and only the touched top-level
 * properties are re-rendered — comments and every other block survive verbatim.
 */

/**
 * One edit. `path` is a segment list, not a dotted string, because model keys
 * contain dots (`gpt-5.1`). Inside the `projects`/`personas`/`models` arrays a
 * segment names an element by its identifier (`name`, or `key` for models);
 * elsewhere segments are object keys (or numeric indexes into plain arrays).
 */
export const ConfigChangeSchema = z.object({
  op: z.enum(["set", "unset"]),
  path: z.array(z.string().min(1)).min(1),
  value: z.unknown().optional(),
});
export type ConfigChange = z.infer<typeof ConfigChangeSchema>;

const KEPT_PROJECT_ON_REPLACE = ["boot", "agentSandbox"] as const;

/** Arrays addressed by an element identifier rather than an index. */
const IDENTIFIED: Record<string, string> = { projects: "name", personas: "name", models: "key", connections: "name" };

export interface PreparedConfigChange {
  configPath: string;
  before: string;
  after: string;
  /** Unified, line-based diff of `before` → `after`, shown in the confirmation. */
  diff: string;
  /** `diff` without any `connections` env/header value, safe to hand to a model. */
  redactedDiff: string;
  /** Display form of each change's path, e.g. `models["gpt-5.1"].effort`. */
  changedPaths: string[];
  changesBoot: boolean;
  changesAccess: string[];
  /** SHA-256 of `before`; commit aborts if the file no longer hashes to this. */
  hash: string;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** `models["gpt-5.1"].effort` — identifier segments dotted, the rest bracket-quoted. */
export function formatConfigPath(path: string[]): string {
  return path.map((s, i) => (/^[A-Za-z_$][\w$]*$/.test(s) ? (i ? `.${s}` : s) : `[${JSON.stringify(s)}]`)).join("");
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function containsRedacted(value: unknown): boolean {
  if (typeof value === "string") return value.includes(REDACTED);
  if (Array.isArray(value)) return value.some(containsRedacted);
  return isObject(value) && Object.values(value).some(containsRedacted);
}

function hasComputedValues(source: string): boolean {
  if (/`(?:\\.|[^`])*\$\{/.test(source)) return true;
  const tokens = source.match(/(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/|[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|\.\.\.|[^\s])/g) ?? [];
  const code = tokens.filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
  return code.some((token, i) => {
    if (token === "...") return true;
    if (!/^[A-Za-z_$]/.test(token)) return false;
    return code[i + 1] !== ":" && !["true", "false", "null"].includes(token);
  });
}

/** Applies one change to `root` in place. */
function applyChange(root: Record<string, unknown>, change: ConfigChange): void {
  const { op, path } = change;
  if (path[0] === "roles" && path[1] === "agent" && op === "set") throw new Error("roles.agent was removed; edit the builder persona instead.");
  if (!(path[0]! in ConfigSchema.shape)) {
    throw new Error(`Unknown config setting "${path[0]}". Known: ${Object.keys(ConfigSchema.shape).join(", ")}`);
  }
  if (op === "set" && change.value === undefined) throw new Error(`set ${formatConfigPath(path)} needs a value (use unset to remove it).`);
  let container: unknown = root;
  for (let i = 0; i < path.length; i++) {
    const seg = path[i]!;
    const last = i === path.length - 1;
    const where = formatConfigPath(path.slice(0, i + 1));
    const idField = i === 1 ? IDENTIFIED[path[0]!] : undefined;
    if (Array.isArray(container) && idField) {
      const arr = container as unknown[];
      const idx = arr.findIndex((e) => isObject(e) && e[idField] === seg);
      if (last) {
        if (op === "unset") {
          if (idx < 0) throw new Error(`No ${path[0]} entry with ${idField} "${seg}".`);
          arr.splice(idx, 1);
          return;
        }
        // A whole element: its identifier must match the segment that names it.
        if (!isObject(change.value) || change.value[idField] !== seg) {
          throw new Error(`${where} must be set to an object whose ${idField} is ${JSON.stringify(seg)}.`);
        }
        const value = structuredClone(change.value);
        const existing = idx >= 0 ? arr[idx] : undefined;
        for (const key of KEPT_PROJECT_ON_REPLACE)
          if (path[0] === "projects" && isObject(existing) && existing[key] !== undefined && value[key] === undefined) value[key] = existing[key];
        if (idx >= 0) arr[idx] = value;
        else arr.push(value);
        return;
      }
      if (idx < 0) throw new Error(`No ${path[0]} entry with ${idField} "${seg}".`);
      container = arr[idx];
      continue;
    }
    if (Array.isArray(container)) {
      const arr = container as unknown[];
      const idx = /^\d+$/.test(seg) ? Number(seg) : NaN;
      if (!(idx >= 0 && idx <= arr.length) || (idx === arr.length && (!last || op === "unset"))) {
        throw new Error(`${where}: index out of range (array has ${arr.length} element${arr.length === 1 ? "" : "s"}).`);
      }
      if (last) {
        if (op === "unset") arr.splice(idx, 1);
        else arr[idx] = structuredClone(change.value);
        return;
      }
      container = arr[idx];
      continue;
    }
    if (!isObject(container)) throw new Error(`${formatConfigPath(path.slice(0, i))} is not an object, so it has no "${seg}".`);
    if (last) {
      if (op === "unset") delete container[seg]; // falls back to the schema default
      else container[seg] = structuredClone(change.value);
      return;
    }
    if (seg === "allowAuthors" && Array.isArray(container[seg]) &&
      (path.slice(0, i).join(".") === "prWatch" || (i === 3 && path[0] === "projects" && path[2] === "prWatch"))) {
      container[seg] = { bots: container[seg], humans: [] };
    }
    if (container[seg] === undefined) {
      if (op === "unset") return; // nothing there to remove
      // Creating an identified array (e.g. the first persona) or a nested object.
      container[seg] = i === 0 && IDENTIFIED[seg] ? [] : {};
    }
    container = container[seg];
  }
}

/**
 * Renders one top-level value. The dedicated serializers keep their blocks in the
 * file's established style; they need schema-shaped input, so a value that
 * doesn't parse falls back to the generic literal and fails validation with the
 * schema's own error instead of being mangled.
 */
function renderTopLevel(key: string, value: unknown, indent: string): string {
  const parsed = <T>(schema: z.ZodType<T>) => {
    const r = schema.safeParse(value);
    return r.success ? r.data : undefined;
  };
  if (key === "projects") {
    const p = parsed(z.array(ProjectSchema));
    if (p) return serializeProjects(p, indent);
  } else if (key === "models") {
    const m = parsed(z.array(ModelSchema));
    if (m) return serializeModels(m, indent);
  } else if (key === "roles") {
    const r = isObject(value) && "agent" in value ? undefined : parsed(RolesSchema);
    if (r) return serializeRoles(r, indent);
  } else if (key === "runtimes") {
    const r = parsed(RuntimesSchema);
    if (r) return serializeRuntimes(r, indent);
  }
  return toTsLiteral(value, indent);
}

/** Imports a config module fresh (keyed by content hash) and returns its raw export. */
async function importRaw(path: string, src: string): Promise<Record<string, unknown>> {
  const mod = (await import(`${path}?v=${sha256(src)}`)) as { default?: unknown; config?: unknown };
  const raw = mod.default ?? mod.config;
  if (!isObject(raw)) throw new Error(`Config at ${path} must \`export default\` a config object.`);
  return raw;
}

/** The raw, as-authored config object (no defaults applied, paths unexpanded). */
export async function readAuthoredConfig(configPath: string): Promise<Record<string, unknown>> {
  return importRaw(configPath, readFileSync(configPath, "utf8"));
}

/**
 * Writes `src` to a temp file beside the config and runs the real `loadConfig` on
 * it, so cross-references (roles → models, persona models, `jira.connection`, boot
 * recipes) are checked exactly as the next session start would. Same directory so
 * relative imports resolve identically and the final `rename` stays atomic.
 * Returns the temp path (caller removes or renames it) plus the parsed result.
 */
async function writeValidated(configPath: string, src: string): Promise<{ temp: string; config: TackConfig; raw: Record<string, unknown> }> {
  const temp = join(dirname(configPath), `.${basename(configPath, ".ts")}.${randomBytes(6).toString("hex")}.tmp.ts`);
  writeFileSync(temp, src, "utf8");
  try {
    // Import through the realpath: Bun caches a directory's listing under a
    // symlinked path (e.g. /tmp → /private/tmp) and then can't see a file created
    // after the scan, while the real path resolves fresh.
    const real = realpathSync(temp);
    const config = await loadConfig(real);
    return { temp, config, raw: await importRaw(real, src) };
  } catch (err) {
    rmSync(temp, { force: true });
    throw new Error(`The change would make the config invalid, so nothing was written: ${(err as Error).message}`);
  }
}

/**
 * Computes `changes` against the config file and validates the result, without
 * writing it. Changes apply in order, all or nothing (in memory). Throws on a
 * redacted value, a bad path, a change that leaves the file as it is, or a
 * result `loadConfig` rejects.
 */
export async function prepareConfigChange(configPath: string, changes: ConfigChange[], actor: "human" | "ops" | "supervisor" | "worker" = "human"): Promise<PreparedConfigChange> {
  if (changes.length === 0) throw new Error("No changes given.");
  const before = readFileSync(configPath, "utf8");
  const hash = sha256(before);
  const original = await importRaw(configPath, before);
  const next = structuredClone(original);
  for (const change of changes) {
    if (containsRedacted(change.value)) throw new Error("Env/header values in read_config are redacted; set a specific env or header key to its real value, or leave env/headers untouched.");
    applyChange(next, change);
  }

  if (actor === "supervisor" || actor === "worker") {
    const monitor = (value: unknown) => Array.isArray(value) ? value.find((p) => isObject(p) && p.name === "monitor") : undefined;
    if (!isDeepStrictEqual(monitor(original.personas), monitor(next.personas)))
      throw new Error("Only the human or Ops can edit the monitor persona.");
  }

  let after = before;
  const touched = [...new Set(changes.map((c) => c.path[0]!))];
  for (const key of touched) {
    if (isDeepStrictEqual(original[key], next[key])) continue;
    if (key === "connections") {
      const source = topLevelPropertySource(before, key);
      if (source && hasComputedValues(source)) throw new Error("Use `tack config edit` for connections: rewriting computed values would bake evaluated secrets into the file as literals.");
    }
    after = replaceTopLevelProperty(after, key, next[key] === undefined ? null : (indent) => renderTopLevel(key, next[key], indent));
  }
  if (after === before) throw new Error("These changes leave the config unchanged.");
  after = (await formatConfigSource(after)).output;

  const { temp, raw } = await writeValidated(configPath, after);
  rmSync(temp, { force: true });
  // The rewritten file must load to exactly what was asked for: guards against a
  // serializer dropping a field, or a value the text rewrite couldn't express
  // (e.g. a spread later in the object shadowing the edited key).
  const intended = ConfigSchema.safeParse(next);
  if (!intended.success || !isDeepStrictEqual(ConfigSchema.parse(raw), intended.data)) {
    throw new Error("The rewritten config doesn't load back to the requested values (is the edited key spread or computed?). Edit it with `tack config edit`.");
  }
  const bootBlocks = (config: Record<string, unknown>) => new Map(
    (Array.isArray(config.projects) ? config.projects : [])
      .filter((project): project is Record<string, unknown> => isObject(project) && project.boot !== undefined)
      .map((project) => [String(project.name), project.boot]),
  );
  const changesBoot = !isDeepStrictEqual(original.bootRecipes, next.bootRecipes) ||
    !isDeepStrictEqual(bootBlocks(original), bootBlocks(next));
  const changesAccess = ["connections", "runtimes", "readAllowlist", "agentSandbox"].filter((key) => !isDeepStrictEqual(original[key], next[key]));
  const sandboxBlocks = (config: Record<string, unknown>) => new Map(
    (Array.isArray(config.projects) ? config.projects : []).filter((p): p is Record<string, unknown> => isObject(p) && p.agentSandbox !== undefined).map((p) => [String(p.name), p.agentSandbox]),
  );
  const oldSandboxes = sandboxBlocks(original);
  const newSandboxes = sandboxBlocks(next);
  for (const name of new Set([...oldSandboxes.keys(), ...newSandboxes.keys()])) {
    if (!isDeepStrictEqual(oldSandboxes.get(name), newSandboxes.get(name))) changesAccess.push(`projects.${name}.agentSandbox`);
  }
  const diff = unifiedDiff(before, after, basename(configPath));
  const redactedDiff = await redactDiff(diff, { source: before, raw: original }, { source: after, raw: next }, basename(configPath));
  return { configPath, before, after, changesAccess, diff, redactedDiff, changedPaths: changes.map((c) => formatConfigPath(c.path)), changesBoot, hash };
}

/**
 * Writes a prepared change: re-validates it in a temp file, then atomically renames
 * it over the config. The hash re-check sits right before the rename, so an edit
 * the human made while the confirmation was open (or a concurrent CLI write) is
 * never silently overwritten. On any failure the config is untouched and the temp
 * file removed.
 */
export async function commitConfigChange(prepared: PreparedConfigChange): Promise<void> {
  const { temp } = await writeValidated(prepared.configPath, prepared.after);
  try {
    const current = existsSync(prepared.configPath) ? readFileSync(prepared.configPath, "utf8") : "";
    if (sha256(current) !== prepared.hash) {
      throw new Error("The config changed since this edit was computed, so nothing was written. Retry the change against the current config.");
    }
    renameSync(temp, prepared.configPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * Line-based unified diff (`---`/`+++` header, `@@` hunks, 3 lines of context).
 * An LCS table is fine here: config files are a few hundred lines at most.
 */
export function unifiedDiff(a: string, b: string, name = "config.ts", context = 3): string {
  const x = a.split("\n");
  const y = b.split("\n");
  const n = x.length;
  const m = y.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i]![j] = x[i] === y[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  type Op = { t: " " | "-" | "+"; line: string; ai: number; bi: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) ops.push({ t: " ", line: x[i]!, ai: i++, bi: j++ });
    // Deletions first on a tie, so a replaced line reads as `-old` then `+new`.
    else if (i < n && (j >= m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) ops.push({ t: "-", line: x[i]!, ai: i++, bi: j });
    else ops.push({ t: "+", line: y[j]!, ai: i, bi: j++ });
  }
  const out = [`--- a/${name}`, `+++ b/${name}`];
  let k = 0;
  while (k < ops.length) {
    if (ops[k]!.t === " ") { k++; continue; }
    // Grow a hunk around this change, merging changes closer than 2×context.
    const start = Math.max(0, k - context);
    let end = k;
    while (end < ops.length) {
      if (ops[end]!.t !== " ") { end++; continue; }
      let run = end;
      while (run < ops.length && ops[run]!.t === " ") run++;
      if (run === ops.length || run - end > 2 * context) { end = Math.min(ops.length, end + context); break; }
      end = run;
    }
    const hunk = ops.slice(start, end);
    const aLen = hunk.filter((o) => o.t !== "+").length;
    const bLen = hunk.filter((o) => o.t !== "-").length;
    const aStart = aLen ? hunk.find((o) => o.t !== "+")!.ai + 1 : hunk[0]!.ai;
    const bStart = bLen ? hunk.find((o) => o.t !== "-")!.bi + 1 : hunk[0]!.bi;
    out.push(`@@ -${aStart},${aLen} +${bStart},${bLen} @@`, ...hunk.map((o) => o.t + o.line));
    k = end;
  }
  return out.join("\n");
}

/** Placeholder for values that must never leave the config (MCP server credentials). */
export const REDACTED = "<redacted>";

/** A copy of the raw config with every `connections[].mcpServers[].env` / `.headers` value redacted. */
function connectionServers(raw: Record<string, unknown>): Record<string, unknown>[] {
  return (Array.isArray(raw.connections) ? raw.connections : []).filter(isObject).flatMap(c => Array.isArray(c.mcpServers) ? c.mcpServers.filter(isObject) : []);
}
export function redactConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(raw);
  for (const server of connectionServers(copy)) for (const field of ["env", "headers"]) {
    const values = server[field];
    if (isObject(values)) server[field] = Object.fromEntries(Object.keys(values).map(k => [k, REDACTED]));
  }
  return copy;
}

type ConfigSide = { source: string; raw: Record<string, unknown> };
function mcpSecrets(raw: Record<string, unknown>): string[] {
  return connectionServers(raw).flatMap(server => [server.env, server.headers].filter(isObject).flatMap(values => Object.values(values).map(String)));
}
async function redactDiff(diff: string, before: ConfigSide, after: ConfigSide, name: string): Promise<string> {
  const hasCredentials = [before, after].some(({ raw }) => connectionServers(raw).some(s => s.env !== undefined || s.headers !== undefined));
  if (!hasCredentials) return diff;
  const render = async ({ source, raw }: ConfigSide) => {
    const connections = redactConfig(raw).connections;
    if (connections === undefined) return (await formatConfigSource(source)).output;
    return (await formatConfigSource(replaceTopLevelProperty(source, "connections", indent => toTsLiteral(connections, indent)))).output;
  };
  let redacted = unifiedDiff(await render(before), await render(after), name);
  // A value can also sit outside the block (a const it refers to, a comment).
  const secrets = [...new Set([...mcpSecrets(before.raw), ...mcpSecrets(after.raw)])].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    const escaped = JSON.stringify(secret).slice(1, -1);
    for (const quote of ['"', "'", "`"]) redacted = redacted.replaceAll(`${quote}${escaped}${quote}`, `${quote}${REDACTED}${quote}`);
    // Short values like "1" would mangle unrelated text if replaced bare.
    if (secret.length >= 6) redacted = redacted.replaceAll(secret, REDACTED).replaceAll(escaped, REDACTED);
  }
  return redacted;
}
