import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isHttpMcpServer, type McpServer, type Model } from "../config/schema";
import { TACK_HOME } from "../paths";
import { versionFromId } from "./catalog";
import type { AgentEvent, InteractiveSpec, RecoveredUsage, RunOptions, Runtime } from "./types";
import { streamJson, type StreamExit } from "./proc";
import { costFromPricing, type TokenUsage } from "./pricing";

/**
 * Drives Grok Build headless: `grok -p <prompt> --output-format streaming-json`.
 * Flags were checked against the docs at docs.grok.com/build (CLI reference,
 * headless scripting, sandbox, permissions, MCP, settings reference) for the 2.x
 * CLI. The installed binary couldn't be run while this was written, so no
 * `grok --version` output was captured. Re-check `grok --help` before relying
 * on a new flag.
 *
 * v1 scope: headless runs only (worker, pr_fix and review agents, the read-only
 * `summary` role). Config load refuses grok for `supervisor`/`projection`, whose
 * attended hooks are claude-only, so `interactiveCommand` exists only for the
 * interface.
 *
 * Posture: write runs get `--always-approve --sandbox tack-agent`. That is a
 * Tack-owned project profile in `<cwd>/.grok/sandbox.toml` extending `workspace`,
 * with the human's `agentSandbox.writePaths` as `read_write`, credential paths and
 * the rest of Tack's home in `deny`, and `restrict_network` unless domains are
 * allowed. Grok can't scope network by host, and its child-network block is a
 * no-op on macOS, so network is all-or-nothing on Linux and always on on macOS.
 * Read-only runs use the built-in `read-only` profile and deny the `Edit` tool, plus
 * `Bash` when `disallowShell` is set. Never `--sandbox off`, which is grok's default.
 *
 * MCP: grok has no inline MCP flag. It reads `[mcp_servers.*]` from the project
 * `.grok/config.toml`, so Tack writes one there too. Both files are git-excluded
 * through `info/exclude`, and a repo that tracks either one is refused rather than
 * overwritten (see `prepareGrokWorkspace`). The compat imports of `~/.claude.json` /
 * `.cursor/mcp.json` / `.mcp.json` are switched off by env so only Tack's servers
 * (and the user's own `~/.grok/config.toml`) load. Compat rules stay on.
 *
 * Context: `--rules` appends a short directive to read the context file, which
 * stays on disk (SPEC §4), as codex's `developer_instructions` does.
 *
 * Events: the streaming-json schema is undocumented. The extractors accept
 * Claude-style stream-json (`assistant` / `result`), flat `{type, text|delta}`
 * events, and ACP-style `session/update` chunks, scanning defensively like codex.ts.
 * Cost is computed from tokens x pricing (SPEC §5).
 */
export class GrokRuntime implements Runtime {
  readonly kind = "grok" as const;

  async *run(opts: RunOptions): AsyncIterable<AgentEvent> {
    let sessionId: string | null = null;
    let usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let sawError = false;
    let sawActivity = false;
    let summary = "";
    let resultText = "";
    let chunks = "";
    let exit: StreamExit = { code: 0, stderrTail: "" };
    let lastFatal = "";

    // A pre-assigned id is adopted by grok (`-s`), so it is known before the first
    // event. A resume keeps its id unless forked, when the new one arrives in-stream.
    if (opts.sessionRef && !(opts.resume && opts.fork)) {
      sessionId = opts.sessionRef;
      yield { type: "session", ref: sessionId };
    }

    const flushChunks = function* (): Generator<AgentEvent> {
      if (!chunks.trim()) return void (chunks = "");
      summary = chunks;
      yield { type: "text", text: chunks };
      chunks = "";
    };

    try {
      prepareGrokWorkspace(opts);
      const stream = streamJson(buildGrokCmd(opts), {
        cwd: opts.cwd,
        baseEnv: opts.baseEnv,
        env: { ...GROK_ENV, ...opts.env },
        logPath: opts.logPath,
        signal: opts.signal,
      });
      let next = await stream.next();
      for (; !next.done; next = await stream.next()) {
        const ev = next.value as any;

        const sid = findSessionId(ev);
        if (sid) {
          sawActivity = true;
          if (sid !== sessionId) {
            sessionId = sid;
            yield { type: "session", ref: sid };
          }
        }

        const u = findUsage(ev);
        if (u) {
          usage = u;
          sawActivity = true;
        }

        const chunk = findTextChunk(ev);
        if (chunk) {
          chunks += chunk;
          sawActivity = true;
        }

        const text = findAssistantText(ev);
        if (text) {
          chunks = "";
          summary = text;
          sawActivity = true;
          yield { type: "text", text };
        }

        const tools = findToolCalls(ev);
        if (tools.length) {
          yield* flushChunks();
          sawActivity = true;
          for (const t of tools) yield { type: "tool_call", tool: t.name, input: t.input };
        }

        const result = findResultText(ev);
        if (result !== null) {
          sawActivity = true;
          if (result) resultText = result;
        }

        const fatal = fatalError(ev);
        if (fatal) {
          sawError = true;
          sawActivity = true;
          lastFatal = fatal;
          yield { type: "error", message: fatal };
        }
      }
      exit = next.value ?? exit;
      yield* flushChunks();
    } catch (err) {
      yield { type: "error", message: (err as Error).message };
      sawError = true;
      sawActivity = true;
    }

    yield { type: "usage", ...usage };
    const usd = costFromPricing(opts.model.pricing, usage);
    if (usd !== null) yield { type: "cost", usd, source: "pricing" };

    if (exit.code !== 0) {
      sawError = true;
      const why = lastFatal || exit.stderrTail.trim();
      yield { type: "error", message: `grok exited with code ${exit.code}${why ? `: ${why}` : ""}` };
    } else if (!sawActivity && !sawError) {
      sawError = true;
      yield {
        type: "error",
        message:
          "grok produced no recognizable output — its streaming-json schema may have drifted from Tack's parser, or the run was blocked before it started",
      };
    }

    yield { type: "done", ok: !sawError, summary: (resultText || summary) || undefined };
  }

  interactiveCommand(opts: RunOptions): InteractiveSpec {
    const prompt = opts.prompt.trim() ? [opts.prompt] : [];
    return { command: opts.bin, args: [...grokFlags(opts), ...prompt], env: GROK_ENV };
  }

  /** `~/.grok/sessions` is keyed by cwd in an undocumented format, so Tack can't
   * recover usage from it. Headless runs report usage in-stream instead. */
  recoverUsage(): RecoveredUsage | null {
    return null;
  }

  listModels(bin: string): Model[] | null {
    const r = spawnSync(bin, ["models"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, ...GROK_ENV } });
    if (r.error || r.status !== 0) return null;
    return parseGrokModels(r.stdout);
  }
}

/** The documented switches that stop grok importing MCP servers and hooks from
 * claude/cursor config, so a run sees only the servers Tack mounts (plus
 * `~/.grok/config.toml`) and never hooks an agent wrote to `.claude/settings.json`. */
export const GROK_ENV: Record<string, string> = {
  GROK_CLAUDE_MCPS_ENABLED: "0",
  GROK_CURSOR_MCPS_ENABLED: "0",
  GROK_CLAUDE_HOOKS_ENABLED: "0",
  GROK_CURSOR_HOOKS_ENABLED: "0",
};

export const GROK_SANDBOX_PROFILE = "tack-agent";

export function buildGrokCmd(opts: RunOptions): string[] {
  return [opts.bin, "-p", opts.prompt, "--output-format", "streaming-json", ...grokFlags(opts)];
}

/** Grok's `--effort` levels are low/medium/high/xhigh, so Tack's `max` maps to its top. */
function grokEffort(effort: Model["effort"]): string | undefined {
  return effort === "max" ? "xhigh" : effort;
}

/** Everything but the prompt/output flags, shared by `run` and the TUI. */
function grokFlags(opts: RunOptions): string[] {
  const flags = ["--no-auto-update", "--cwd", opts.cwd, "-m", opts.model.id];
  const effort = grokEffort(opts.model.effort);
  if (effort) flags.push("--effort", effort);
  if (opts.resume && opts.sessionRef) {
    flags.push("-r", opts.sessionRef);
    if (opts.fork) flags.push("--fork-session");
  } else if (opts.sessionRef) {
    flags.push("-s", opts.sessionRef);
  }
  flags.push("--always-approve");
  if (opts.readOnly) {
    flags.push("--sandbox", "read-only", "--deny", "Edit");
    if (opts.disallowShell) flags.push("--deny", "Bash");
  } else {
    flags.push("--sandbox", GROK_SANDBOX_PROFILE);
  }
  if (opts.contextFile) {
    flags.push(
      "--rules",
      `Tack, the supervisor coordinating this run, wrote your operating context to ${opts.contextFile}. ` +
        "Before doing anything else, read that file in full and follow it for the rest of the session.",
    );
  }
  return flags;
}

// --- Tack-owned `.grok/` files ------------------------------------------------

const toml = (s: string) => JSON.stringify(s);
const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : toml(k));
const tomlArray = (xs: string[]) => `[${xs.map(toml).join(", ")}]`;
const tomlTable = (m: Record<string, string>) =>
  `{ ${Object.entries(m).map(([k, v]) => `${tomlKey(k)} = ${toml(v)}`).join(", ")} }`;

/** `[mcp_servers.<name>]` tables (grok's documented stdio / http keys) and nothing else. */
export function grokMcpToml(servers: McpServer[]): string {
  const out = ["# Written by Tack for this run; git-excluded. Do not edit."];
  for (const s of servers) {
    out.push("", `[mcp_servers.${tomlKey(s.name)}]`);
    if (isHttpMcpServer(s)) {
      out.push(`url = ${toml(s.url)}`);
      if (s.headers && Object.keys(s.headers).length) out.push(`headers = ${tomlTable(s.headers)}`);
    } else {
      out.push(`command = ${toml(s.command)}`, `args = ${tomlArray(s.args)}`);
      if (s.env && Object.keys(s.env).length) out.push(`env = ${tomlTable(s.env)}`);
      if (s.toolTimeoutSec) out.push(`tool_timeout_sec = ${s.toolTimeoutSec}`);
    }
  }
  return out.join("\n") + "\n";
}

export const CREDENTIAL_DENY = ["~/.ssh", "~/.aws", "~/.config/gh", "~/.gnupg", "**/.env", "**/*.pem"];

/** Tack-home entries an agent run still needs: its context file and the state the
 * coordination MCP server reads, in case grok sandboxes MCP children too. */
const TACK_HOME_KEEP = new Set(["state.db", "state.db-wal", "state.db-shm", "config.ts", "artifacts", "logs", "context"]);

/**
 * Grok's `deny` has no "except", so "Tack's home except this worktree" becomes the
 * siblings of each directory on the path from the home down to the worktree,
 * minus `TACK_HOME_KEEP` and the context file's ancestors.
 */
export function tackHomeDeny(cwd: string, home: string = TACK_HOME, keepPaths: string[] = []): string[] {
  const root = resolve(home);
  if (!existsSync(root)) return [];
  const keep = [resolve(cwd), ...keepPaths.map((p) => resolve(p))];
  const onKeptPath = (p: string) => keep.some((k) => k === p || k.startsWith(p + sep));
  const deny: string[] = [];
  const walk = (dir: string, top: boolean) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries.sort()) {
      const p = join(dir, name);
      if (top && TACK_HOME_KEEP.has(name)) continue;
      if (onKeptPath(p)) {
        if (!keep.includes(p)) walk(p, false);
        continue;
      }
      deny.push(p);
    }
  };
  walk(root, true);
  return deny;
}

export function grokSandboxToml(
  opts: Pick<RunOptions, "cwd" | "sandbox" | "contextFile">,
  home: string = TACK_HOME,
): string {
  const writes = [...new Set(opts.sandbox?.writePaths ?? [])];
  const deny = [join(home, "config.ts"), join(home, "state.db"), ...CREDENTIAL_DENY.map(expandTilde), ...tackHomeDeny(opts.cwd, home, [...writes, ...(opts.contextFile ? [opts.contextFile] : [])])];
  return [
    "# Written by Tack for this run; git-excluded. Do not edit.",
    `[profiles.${GROK_SANDBOX_PROFILE}]`,
    `extends = "workspace"`,
    `restrict_network = ${(opts.sandbox?.allowedDomains.length ?? 0) === 0}`,
    ...(writes.length ? [`read_write = ${tomlArray(writes)}`] : []),
    `deny = ${tomlArray(deny)}`,
    "",
  ].join("\n");
}

function expandTilde(p: string): string {
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: !r.error && r.status === 0, out: (r.stdout ?? "").trim() };
}

/** Adds `.grok/` to the repo's `info/exclude` (shared by all its worktrees), once. */
export function excludeGrokDir(cwd: string): void {
  const res = git(cwd, ["rev-parse", "--git-path", "info/exclude"]);
  if (!res.ok || !res.out) return;
  const path = isAbsolute(res.out) ? res.out : join(cwd, res.out);
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (current.split("\n").some((l) => l.trim() === ".grok/" || l.trim() === "/.grok/")) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, current + (current && !current.endsWith("\n") ? "\n" : "") + ".grok/\n");
}

/**
 * Files under `<cwd>/.grok/hooks` that differ from the repo's committed ones (untracked,
 * or changed since HEAD). Grok has no switch to skip project hooks, so Tack refuses to
 * start rather than let a hook one run wrote execute in the next. Outside a repo every
 * hook file counts.
 */
export function plantedGrokHooks(cwd: string, inRepo: boolean): string[] {
  const dir = join(cwd, ".grok", "hooks");
  if (!existsSync(dir)) return [];
  const onDisk = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => relative(cwd, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
  if (!inRepo) return onDisk;
  const lines = (args: string[]) => new Set(git(cwd, args).out.split("\n").filter(Boolean));
  const tracked = lines(["ls-files", "--", ".grok/hooks"]);
  const head = git(cwd, ["diff", "--name-only", "--relative", "--no-renames", "HEAD", "--", ".grok/hooks"]);
  const changed = head.ok ? new Set(head.out.split("\n").filter(Boolean)) : tracked;
  return onDisk.filter((f) => !tracked.has(f) || changed.has(f));
}

/**
 * Writes the run's Tack-owned `.grok/config.toml` (when MCP servers are mounted) and
 * `.grok/sandbox.toml` (write runs) into `opts.cwd`, git-excluded. Throws without
 * touching anything when the repo tracks a file it would write: that is the
 * project's own grok config, which Tack must neither clobber nor commit over.
 */
export function prepareGrokWorkspace(opts: Pick<RunOptions, "cwd" | "readOnly" | "mcpServers" | "sandbox" | "contextFile">): void {
  const inRepo = git(opts.cwd, ["rev-parse", "--is-inside-work-tree"]).out === "true";
  const planted = plantedGrokHooks(opts.cwd, inRepo);
  if (planted.length) {
    throw new Error(
      `Refusing to start grok: ${planted.join(", ")} ${planted.length === 1 ? "is" : "are"} not committed in this repo, and grok runs project hooks outside the sandbox. ` +
        "An earlier agent run may have written them. Review and delete them, or commit them if they are the project's own.",
    );
  }
  // Tack's config from an earlier run (or a planted one) would otherwise load stale MCP servers.
  const staleConfig = !opts.mcpServers?.length && existsSync(join(opts.cwd, ".grok", "config.toml")) && !(inRepo && git(opts.cwd, ["ls-files", "--", ".grok/config.toml"]).out);
  const names = [...(opts.mcpServers?.length || staleConfig ? ["config.toml"] : []), ...(opts.readOnly ? [] : ["sandbox.toml"])];
  if (!names.length) return;

  if (inRepo) {
    const tracked = git(opts.cwd, ["ls-files", "--", ...names.map((f) => `.grok/${f}`)]).out;
    if (tracked) {
      const list = tracked.split("\n").join(", ");
      throw new Error(
        `This repo tracks ${list}, which the grok runtime needs to write for Tack's MCP servers and sandbox profile. ` +
          "Tack won't overwrite a project's grok config: run this project's agents on claude or codex, or untrack the file.",
      );
    }
    excludeGrokDir(opts.cwd);
  }
  const dir = join(opts.cwd, ".grok");
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const body = name === "config.toml" ? grokMcpToml(opts.mcpServers ?? []) : grokSandboxToml(opts, TACK_HOME);
    writeFileSync(join(dir, name), body);
  }
}

// --- `grok models` --------------------------------------------------------------

/** Vendors by id prefix. Anything else (e.g. `auto-smart`) is routed by the Grok
 * service itself, so its provider is `grok`. */
const VENDOR_PREFIXES: [string, string][] = [
  ["grok-", "xai"],
  ["claude-", "anthropic"],
  ["gpt-", "openai"],
  ["gemini-", "google"],
  ["composer-", "cursor"],
];

/**
 * Config keys are unique across runtimes, and grok hosts ids that are also claude
 * or codex model keys (`gpt-5.6-luna`, `claude-opus-5-5`). So grok keys are
 * namespaced: `grok-…` ids stay as they are, everything else gets a `grok-` prefix.
 */
export function grokModelKey(id: string): string {
  return id.startsWith("grok-") ? id : `grok-${id}`;
}

const WORD_CASE: Record<string, string> = { gpt: "GPT" };

/** `claude-opus-5-5` → `Claude Opus 5.5`, `gpt-5.4-mini` → `GPT 5.4 Mini`. */
function readableName(id: string): string {
  const words: string[] = [];
  for (const t of id.split("-").filter(Boolean)) {
    const prev = words.at(-1);
    if (/^\d+$/.test(t) && prev && /^\d+$/.test(prev)) words[words.length - 1] = `${prev}.${t}`;
    else words.push(WORD_CASE[t.toLowerCase()] ?? (/^\d/.test(t) ? t : t[0]!.toUpperCase() + t.slice(1)));
  }
  return words.join(" ");
}

export function grokModel(id: string): Model {
  return {
    key: grokModelKey(id),
    provider: VENDOR_PREFIXES.find(([prefix]) => id.startsWith(prefix))?.[1] ?? "grok",
    name: readableName(id),
    version: versionFromId(id),
    runtime: "grok",
    id,
  };
}

const MODEL_BULLET = /^\s*([-*])\s+(\S+)(\s+\(default\))?\s*$/;

/**
 * The `grok models` listing as Tack models, default first and then in the CLI's
 * order. The output is plain text: a login banner, `Default model: <id>`, then an
 * `Available models:` header followed by `  - <id>` bullets, with the default
 * marked `* <id> (default)`. Only the bullets under the header count. A missing
 * header, no bullets, or any other line inside the list makes the whole listing
 * null: a partial list would prune real models in `tack models sync`.
 */
export function parseGrokModels(stdout: string): Model[] | null {
  const lines = stdout.split("\n");
  const header = lines.findIndex((l) => l.trim() === "Available models:");
  if (header < 0) return null;
  const ids: string[] = [];
  let defaultId: string | null = null;
  for (const line of lines.slice(header + 1)) {
    if (!line.trim()) {
      if (ids.length) break;
      continue;
    }
    const m = line.match(MODEL_BULLET);
    if (!m) return null;
    const id = m[2]!;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:\/-]*$/.test(id) || ids.includes(id)) return null;
    if (m[1] === "*" || m[3]) defaultId ??= id;
    ids.push(id);
  }
  if (!ids.length) return null;
  const ordered = defaultId ? [defaultId, ...ids.filter((id) => id !== defaultId)] : ids;
  return ordered.map(grokModel);
}

// --- Defensive extraction across plausible streaming-json shapes ----------------

function evType(ev: any): string {
  return String(ev?.type ?? ev?.event ?? ev?.kind ?? "").toLowerCase();
}

function findSessionId(ev: any): string | null {
  const t = evType(ev);
  const id =
    ev?.sessionId ??
    ev?.session_id ??
    ev?.session?.id ??
    ev?.params?.sessionId ??
    (t.startsWith("session") || t === "init" || t === "system" ? ev?.id : null);
  return typeof id === "string" && id ? id : null;
}

function num(...xs: unknown[]): number {
  for (const x of xs) if (typeof x === "number" && Number.isFinite(x)) return x;
  return 0;
}

/**
 * Token usage in Tack's disjoint buckets. Anthropic-style counts (`cache_read_input_tokens`)
 * keep input separate from cache, while OpenAI/xAI-style counts
 * (`prompt_tokens_details.cached_tokens`, `cached_tokens`) include cached tokens in
 * the prompt count. That share is moved out of `input` so it isn't billed twice.
 */
function findUsage(ev: any): TokenUsage | null {
  const u = ev?.usage ?? ev?.tokenUsage ?? ev?.token_usage ?? ev?.result?.usage ?? ev?.message?.usage;
  if (!u || typeof u !== "object") return null;
  const rawInput = num(u.input_tokens, u.inputTokens, u.prompt_tokens, u.promptTokens);
  const output = num(u.output_tokens, u.outputTokens, u.completion_tokens, u.completionTokens);
  const anthropicCache = num(u.cache_read_input_tokens, u.cacheReadInputTokens, u.cacheReadTokens);
  const includedCache = num(u.prompt_tokens_details?.cached_tokens, u.cached_tokens, u.cachedTokens, u.cached_input_tokens, u.cachedInputTokens);
  const cacheWrite = num(u.cache_creation_input_tokens, u.cacheCreationInputTokens, u.cacheWriteTokens);
  if (!rawInput && !output && !anthropicCache && !includedCache && !cacheWrite) return null;
  return anthropicCache
    ? { input: rawInput, output, cacheRead: anthropicCache, cacheWrite }
    : { input: Math.max(0, rawInput - includedCache), output, cacheRead: includedCache, cacheWrite };
}

function contentText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("");
  }
  if (content?.type === "text" && typeof content.text === "string") return content.text;
  return "";
}

const ASSISTANT_TYPES = new Set(["assistant", "assistant_message", "agent_message", "message", "text"]);

/** A complete assistant message (not a streamed fragment). */
function findAssistantText(ev: any): string | null {
  const t = evType(ev);
  if (!ASSISTANT_TYPES.has(t)) return null;
  const role = ev?.role ?? ev?.message?.role;
  if (role && role !== "assistant") return null;
  const text = contentText(ev?.message?.content ?? ev?.content ?? ev?.text ?? (typeof ev?.message === "string" ? ev.message : ""));
  return text.trim() ? text : null;
}

/** A streamed fragment of assistant text, joined until the message ends. */
function findTextChunk(ev: any): string | null {
  const update = ev?.params?.update ?? ev?.update;
  if (update?.sessionUpdate === "agent_message_chunk") return contentText(update.content) || null;
  const t = evType(ev);
  if (!/(delta|chunk)$/.test(t) || /(thinking|reasoning)/.test(t)) return null;
  const d = ev?.delta ?? ev?.text ?? ev?.content;
  const text = typeof d === "string" ? d : contentText(d?.text ?? d);
  return text || null;
}

const TOOL_TYPES = new Set(["tool_call", "tool_use", "tool_start", "tool_call_start", "tool_call_started", "tool"]);

function findToolCalls(ev: any): { name: string; input?: unknown }[] {
  const calls: { name: string; input?: unknown }[] = [];
  const content = ev?.message?.content;
  if (evType(ev) === "assistant" && Array.isArray(content)) {
    for (const b of content) if (b?.type === "tool_use" && b.name) calls.push({ name: String(b.name), input: b.input });
    return calls;
  }
  const update = ev?.params?.update ?? ev?.update;
  if (update?.sessionUpdate === "tool_call") {
    const name = update.title ?? update.kind ?? update.toolName;
    if (name) calls.push({ name: String(name), input: update.rawInput });
    return calls;
  }
  if (!TOOL_TYPES.has(evType(ev))) return calls;
  const tc = ev?.tool_call ?? ev?.toolCall ?? ev;
  const name = tc?.name ?? tc?.tool ?? tc?.tool_name ?? tc?.toolName ?? tc?.function?.name;
  if (typeof name === "string" && name) {
    calls.push({ name, input: tc?.input ?? tc?.arguments ?? tc?.args ?? tc?.params ?? tc?.function?.arguments });
  }
  return calls;
}

const RESULT_TYPES = new Set(["result", "final", "done", "complete", "completed", "end", "turn.completed"]);

/** The final result's text ("" when it has none), or null for other events. */
function findResultText(ev: any): string | null {
  if (!RESULT_TYPES.has(evType(ev))) return null;
  const r = ev?.result ?? ev?.text ?? ev?.message ?? ev?.content;
  return typeof r === "string" ? r : contentText(r?.content ?? r);
}

function fatalError(ev: any): string | null {
  const t = evType(ev);
  if (t === "error" || t === "fatal" || t.endsWith(".failed") || t === "turn_failed") {
    const m = ev?.message ?? ev?.error?.message ?? ev?.error ?? `grok ${t}`;
    return typeof m === "string" ? m : JSON.stringify(m);
  }
  if (RESULT_TYPES.has(t) && (ev?.is_error === true || ev?.isError === true || /error|fail/i.test(String(ev?.subtype ?? ev?.status ?? "")))) {
    const m = ev?.error?.message ?? ev?.error ?? ev?.result ?? `grok run failed (${ev?.subtype ?? ev?.status})`;
    return typeof m === "string" ? m : JSON.stringify(m);
  }
  return null;
}
