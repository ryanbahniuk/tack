import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "../config/schema";
import {
  buildGrokCmd,
  excludeGrokDir,
  GROK_ENV,
  GrokRuntime,
  grokMcpToml,
  grokModelKey,
  grokSandboxToml,
  parseGrokModels,
  prepareGrokWorkspace,
  tackHomeDeny,
} from "./grok";
import { MODEL_CATALOG } from "./catalog";
import type { AgentEvent, RunOptions } from "./types";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix = "tack-grok-"): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

const model: Model = { key: "grok-4.7", provider: "xai", name: "Grok", version: "4.7", runtime: "grok", id: "grok-4.7" };
const base: RunOptions = { bin: "grok", cwd: "/w", prompt: "Go", model, logPath: "/tmp/log", sessionRef: "11111111-2222-3333-4444-555555555555" };
const flagValue = (cmd: string[], flag: string) => cmd[cmd.indexOf(flag) + 1];
const allValues = (cmd: string[], flag: string) => cmd.flatMap((a, i) => (a === flag ? [cmd[i + 1]] : []));

describe("grok command line", () => {
  test("a fresh write run is headless streaming-json, pre-assigns the session, and uses the Tack sandbox profile", () => {
    const cmd = buildGrokCmd(base);
    expect(cmd.slice(0, 5)).toEqual(["grok", "-p", "Go", "--output-format", "streaming-json"]);
    expect(cmd).toContain("--no-auto-update");
    expect(flagValue(cmd, "--cwd")).toBe("/w");
    expect(flagValue(cmd, "-m")).toBe("grok-4.7");
    expect(flagValue(cmd, "-s")).toBe(base.sessionRef!);
    expect(cmd).not.toContain("-r");
    expect(cmd).toContain("--always-approve");
    expect(flagValue(cmd, "--sandbox")).toBe("tack-agent");
    expect(cmd).not.toContain("--deny");
    expect(cmd).not.toContain("--effort");
  });

  test("never passes --sandbox off in any posture", () => {
    for (const o of [base, { ...base, readOnly: true }, { ...base, readOnly: true, disallowShell: true }]) {
      expect(flagValue(buildGrokCmd(o), "--sandbox")).not.toBe("off");
    }
  });

  test("read-only runs use the built-in read-only profile and deny the Edit tool but keep Bash", () => {
    const cmd = buildGrokCmd({ ...base, readOnly: true });
    expect(flagValue(cmd, "--sandbox")).toBe("read-only");
    expect(cmd).toContain("--always-approve");
    expect(allValues(cmd, "--deny")).toEqual(["Edit"]);
  });

  test("disallowShell on a read-only run also denies Bash", () => {
    expect(allValues(buildGrokCmd({ ...base, readOnly: true, disallowShell: true }), "--deny")).toEqual(["Edit", "Bash"]);
  });

  test("a resume passes -r instead of -s, and forks only when asked", () => {
    const resumed = buildGrokCmd({ ...base, resume: true });
    expect(flagValue(resumed, "-r")).toBe(base.sessionRef!);
    expect(resumed).not.toContain("-s");
    expect(resumed).not.toContain("--fork-session");
    expect(buildGrokCmd({ ...base, resume: true, fork: true })).toContain("--fork-session");
  });

  test("effort maps to --effort, with Tack's max as grok's xhigh", () => {
    expect(flagValue(buildGrokCmd({ ...base, model: { ...model, effort: "medium" } }), "--effort")).toBe("medium");
    expect(flagValue(buildGrokCmd({ ...base, model: { ...model, effort: "max" } }), "--effort")).toBe("xhigh");
  });

  test("the context file is referenced by path through --rules, never inlined", () => {
    const rules = flagValue(buildGrokCmd({ ...base, contextFile: "/ctx/agent.md" }), "--rules")!;
    expect(rules).toContain("/ctx/agent.md");
    expect(rules).toContain("read that file in full");
    expect(buildGrokCmd(base)).not.toContain("--rules");
  });

  test("the run env switches off claude/cursor MCP imports", () => {
    expect(GROK_ENV).toEqual({ GROK_CLAUDE_MCPS_ENABLED: "0", GROK_CURSOR_MCPS_ENABLED: "0", GROK_CLAUDE_HOOKS_ENABLED: "0", GROK_CURSOR_HOOKS_ENABLED: "0" });
  });

  test("interactiveCommand keeps the posture but drops -p and --output-format, seeding a non-empty prompt", () => {
    const rt = new GrokRuntime();
    const spec = rt.interactiveCommand({ ...base, readOnly: true });
    expect(spec.args).not.toContain("-p");
    expect(spec.args).not.toContain("--output-format");
    expect(flagValue(spec.args, "--sandbox")).toBe("read-only");
    expect(spec.args.at(-1)).toBe("Go");
    expect(rt.interactiveCommand({ ...base, prompt: "  " }).args.at(-1)).not.toBe("  ");
  });
});

describe("grok .grok/ files", () => {
  test("MCP config holds only mcp_servers tables for stdio and http servers", () => {
    const out = grokMcpToml([
      { name: "tack", command: "/usr/bin/tack", args: ["__mcp", "--x"], env: { A: "1" } },
      { name: "jira", url: "https://mcp.example/mcp", headers: { "X-Org": "o" } },
    ]);
    expect(out).toContain('[mcp_servers.tack]\ncommand = "/usr/bin/tack"\nargs = ["__mcp", "--x"]\nenv = { A = "1" }');
    expect(out).toContain('[mcp_servers.jira]\nurl = "https://mcp.example/mcp"\nheaders = { X-Org = "o" }');
    expect(out.split("\n").filter((l) => l.startsWith("[")).every((l) => l.startsWith("[mcp_servers."))).toBe(true);
  });

  test("sandbox profile extends workspace, denies credentials, and restricts network without allowed domains", () => {
    const home = tmp();
    const out = grokSandboxToml({ cwd: "/w" }, home);
    expect(out).toContain(JSON.stringify(join(home, "config.ts")));
    expect(out).toContain(JSON.stringify(join(home, "state.db")));
    expect(out).toContain("[profiles.tack-agent]");
    expect(out).toContain('extends = "workspace"');
    expect(out).toContain("restrict_network = true");
    expect(out).not.toContain("read_write");
    for (const p of [".ssh", ".aws", ".config/gh", ".gnupg"]) expect(out).toContain(JSON.stringify(join(homedir(), p)));
    expect(out).toContain('"**/.env"');
    expect(out).toContain('"**/*.pem"');
    expect(out.split("\n").filter((l) => l.startsWith("[")).length).toBe(1);
  });

  test("sandbox writePaths become read_write and any allowed domain lifts the network restriction", () => {
    const out = grokSandboxToml(
      { cwd: "/w", sandbox: { unsandboxedCommands: [], allowedDomains: ["rubygems.org"], readPaths: ["/r"], writePaths: ["/repo/.git/worktrees/a", "/repo/.git/objects", "/h/.gem"] } },
      tmp(),
    );
    expect(out).toContain('read_write = ["/repo/.git/worktrees/a", "/repo/.git/objects", "/h/.gem"]');
    expect(out).toContain("restrict_network = false");
    expect(out).not.toContain('"/r"');
  });

  test("tack home deny covers everything but the worktree, its context file and the coordination server's state", () => {
    const home = tmp();
    for (const d of ["worktrees/ses_a/agt_1", "worktrees/ses_a/agt_2", "worktrees/ses_b", "snapshots", "context/ses_a", "logs", "artifacts"]) mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, "config.ts"), "");
    writeFileSync(join(home, "state.db"), "");
    const deny = tackHomeDeny(join(home, "worktrees/ses_a/agt_1"), home, [join(home, "context/ses_a/agt_1.md")]);
    expect(deny.sort()).toEqual([join(home, "snapshots"), join(home, "worktrees/ses_a/agt_2"), join(home, "worktrees/ses_b")].sort());
  });

  function repo(): string {
    const dir = tmp("tack-grok-repo-");
    spawnSync("git", ["init", "-q"], { cwd: dir });
    return dir;
  }
  const mcp = [{ name: "tack", command: "tack", args: ["__mcp"] }];

  test("write runs get both files, and .grok/ is git-excluded exactly once", () => {
    const dir = repo();
    prepareGrokWorkspace({ cwd: dir, mcpServers: mcp });
    prepareGrokWorkspace({ cwd: dir, mcpServers: mcp });
    expect(existsSync(join(dir, ".grok/config.toml"))).toBe(true);
    expect(readFileSync(join(dir, ".grok/sandbox.toml"), "utf8")).not.toContain(join(dir, ".git"));
    const exclude = readFileSync(join(dir, ".git/info/exclude"), "utf8");
    expect(exclude.split("\n").filter((l) => l === ".grok/").length).toBe(1);
    expect(spawnSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).stdout).toBe("");
  });

  test("excluding appends after existing content without a trailing newline", () => {
    const dir = repo();
    writeFileSync(join(dir, ".git/info/exclude"), "*.log");
    excludeGrokDir(dir);
    expect(readFileSync(join(dir, ".git/info/exclude"), "utf8")).toBe("*.log\n.grok/\n");
  });

  test("read-only runs without MCP servers write nothing", () => {
    const dir = repo();
    prepareGrokWorkspace({ cwd: dir, readOnly: true });
    expect(existsSync(join(dir, ".grok"))).toBe(false);
  });

  test("works outside a git repo (summary runs in a log dir)", () => {
    const dir = tmp();
    prepareGrokWorkspace({ cwd: dir, readOnly: true, mcpServers: mcp });
    expect(existsSync(join(dir, ".grok/config.toml"))).toBe(true);
    expect(existsSync(join(dir, ".grok/sandbox.toml"))).toBe(false);
  });

  test("a repo that tracks .grok/config.toml is refused and left untouched", () => {
    const dir = repo();
    mkdirSync(join(dir, ".grok"));
    writeFileSync(join(dir, ".grok/config.toml"), "# project config\n");
    spawnSync("git", ["add", ".grok/config.toml"], { cwd: dir });
    expect(() => prepareGrokWorkspace({ cwd: dir, mcpServers: mcp })).toThrow(/tracks \.grok\/config\.toml/);
    expect(readFileSync(join(dir, ".grok/config.toml"), "utf8")).toBe("# project config\n");
    expect(existsSync(join(dir, ".grok/sandbox.toml"))).toBe(false);
  });
});

describe("grok run", () => {
  function fakeGrok(stdout: string, code = 0, stderr = ""): { bin: string; cwd: string } {
    const dir = tmp();
    writeFileSync(join(dir, "out.ndjson"), stdout);
    writeFileSync(join(dir, "err.txt"), stderr);
    const bin = join(dir, "grok");
    writeFileSync(bin, `#!/bin/sh\ncat "${dir}/out.ndjson"\ncat "${dir}/err.txt" >&2\nexit ${code}\n`);
    chmodSync(bin, 0o755);
    const cwd = join(dir, "work");
    mkdirSync(cwd);
    return { bin, cwd };
  }
  async function collect(opts: Partial<RunOptions> & { bin: string; cwd: string }): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];
    const logPath = join(opts.cwd, "..", "run.log");
    for await (const ev of new GrokRuntime().run({ ...base, readOnly: true, logPath, ...opts })) events.push(ev);
    return events;
  }
  const nd = (...lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";

  test("claude-style stream: session, tool calls, text, usage, pricing cost and result summary", async () => {
    const f = fakeGrok(
      nd(
        { type: "system", subtype: "init", sessionId: base.sessionRef },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Bash", input: { command: "ls" } }] } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "All done." }] } },
        { type: "result", subtype: "success", result: "Final answer.", usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500 } },
      ),
    );
    const events = await collect({ ...f, model: { ...model, pricing: { inputPer1M: 2, outputPer1M: 6, cacheReadPer1M: 0.5 } } });
    expect(events.filter((e) => e.type === "session")).toEqual([{ type: "session", ref: base.sessionRef! }]);
    expect(events).toContainEqual({ type: "tool_call", tool: "Bash", input: { command: "ls" } });
    expect(events.filter((e) => e.type === "text").map((e) => (e as any).text)).toEqual(["Looking.", "All done."]);
    expect(events).toContainEqual({ type: "usage", input: 1000, output: 200, cacheRead: 500, cacheWrite: 0 });
    const cost = events.find((e) => e.type === "cost") as any;
    expect(cost.source).toBe("pricing");
    expect(cost.usd).toBeCloseTo(0.002 + 0.0012 + 0.00025, 10);
    expect(events.at(-1)).toEqual({ type: "done", ok: true, summary: "Final answer." });
  });

  test("flat delta stream: chunks join into one message, OpenAI-style cached tokens are moved out of input", async () => {
    const f = fakeGrok(
      nd(
        { type: "session_started", session_id: "abc" },
        { type: "text_delta", delta: "Hel" },
        { type: "text_delta", delta: "lo" },
        { type: "tool_call", name: "Edit", arguments: { path: "a.ts" } },
        { type: "text_delta", delta: "Bye" },
        { type: "turn.completed", usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } } },
      ),
    );
    const events = await collect({ ...f, resume: true, fork: true });
    expect(events.filter((e) => e.type === "session")).toEqual([{ type: "session", ref: "abc" }]);
    expect(events.filter((e) => e.type === "text" || e.type === "tool_call")).toEqual([
      { type: "text", text: "Hello" },
      { type: "tool_call", tool: "Edit", input: { path: "a.ts" } },
      { type: "text", text: "Bye" },
    ]);
    expect(events).toContainEqual({ type: "usage", input: 60, output: 10, cacheRead: 40, cacheWrite: 0 });
    expect(events.some((e) => e.type === "cost")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "done", ok: true, summary: "Bye" });
  });

  test("ACP-style session/update chunks are understood", async () => {
    const f = fakeGrok(nd({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } } } }));
    const events = await collect(f);
    expect(events.at(-1)).toEqual({ type: "done", ok: true, summary: "Hi" });
  });

  test("a non-zero exit fails the run with the in-stream fatal or the stderr tail", async () => {
    const withFatal = await collect(fakeGrok(nd({ type: "error", message: "model grok-9 not found" }), 1));
    expect(withFatal.filter((e) => e.type === "error").map((e) => (e as any).message)).toEqual([
      "model grok-9 not found",
      "grok exited with code 1: model grok-9 not found",
    ]);
    expect(withFatal.at(-1)).toMatchObject({ type: "done", ok: false });

    const withStderr = await collect(fakeGrok("", 2, "error: unexpected argument '--bogus'\n"));
    expect(withStderr).toContainEqual({ type: "error", message: "grok exited with code 2: error: unexpected argument '--bogus'" });
    expect(withStderr.at(-1)).toMatchObject({ type: "done", ok: false });
  });

  test("a clean exit with no recognizable events is a failure, not a silent no-op", async () => {
    const events = await collect(fakeGrok("not json\n" + nd({ foo: 1 })));
    expect(events.some((e) => e.type === "error" && /no recognizable output/.test(e.message))).toBe(true);
    expect(events.at(-1)).toEqual({ type: "done", ok: false, summary: undefined });
  });

  test("a spawn failure is the last error persisted, not masked by \"no recognizable output\"", async () => {
    const cwd = tmp();
    const events = await collect({ bin: join(cwd, "missing-grok"), cwd });
    const errors = events.filter((e) => e.type === "error").map((e) => (e as any).message);
    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/ENOENT/);
    expect(events.at(-1)).toMatchObject({ type: "done", ok: false });
  });

  test("an error result event fails the run even with a zero exit", async () => {
    const events = await collect(fakeGrok(nd({ type: "result", is_error: true, result: "rate limited" })));
    expect(events).toContainEqual({ type: "error", message: "rate limited" });
    expect(events.at(-1)).toMatchObject({ type: "done", ok: false });
  });

  test("a repo tracking .grok/sandbox.toml fails the write run before grok starts", async () => {
    const f = fakeGrok(nd({ type: "result", result: "should not run" }));
    spawnSync("git", ["init", "-q"], { cwd: f.cwd });
    mkdirSync(join(f.cwd, ".grok"));
    writeFileSync(join(f.cwd, ".grok/sandbox.toml"), "[profiles.x]\n");
    spawnSync("git", ["add", ".grok/sandbox.toml"], { cwd: f.cwd });
    const events = await collect({ ...f, readOnly: false });
    expect(events.some((e) => e.type === "error" && /tracks \.grok\/sandbox\.toml/.test(e.message))).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "done", ok: false });
    expect(events.some((e) => e.type === "text")).toBe(false);
  });

  test("recoverUsage reports unknown: the session store format is undocumented", () => {
    expect(new GrokRuntime().recoverUsage()).toBeNull();
  });
});

const REAL_MODELS = readFileSync(join(import.meta.dir, "fixtures/grok-models.txt"), "utf8");

describe("grok models listing", () => {
  test("real `grok models` output: the default comes first, then the CLI's order", () => {
    const ids = parseGrokModels(REAL_MODELS)!.map((m) => m.id);
    expect(ids.slice(0, 4)).toEqual(["grok-4.7", "auto-smart", "grok-4.6", "composer-2.5"]);
    expect(ids).toHaveLength(25);
    expect(ids.at(-1)).toBe("gpt-5-mini");
  });

  test("providers come from the id prefix, and auto/unknown ids are routed by grok", () => {
    const byId = new Map(parseGrokModels(REAL_MODELS)!.map((m) => [m.id, m]));
    expect(byId.get("grok-4.7")!.provider).toBe("xai");
    expect(byId.get("claude-opus-5-5")!.provider).toBe("anthropic");
    expect(byId.get("gpt-5.6-luna")!.provider).toBe("openai");
    expect(byId.get("gemini-3.1-pro")!.provider).toBe("google");
    expect(byId.get("composer-2.5")!.provider).toBe("cursor");
    expect(byId.get("auto-smart")!.provider).toBe("grok");
  });

  test("keys are namespaced with grok- unless the id already is, so they can't collide with claude/codex keys", () => {
    const byId = new Map(parseGrokModels(REAL_MODELS)!.map((m) => [m.id, m]));
    expect(byId.get("grok-4.7")).toEqual({ key: "grok-4.7", provider: "xai", name: "Grok 4.7", version: "4.7", runtime: "grok", id: "grok-4.7" });
    expect(byId.get("claude-opus-5-5")).toMatchObject({ key: "grok-claude-opus-5-5", name: "Claude Opus 5.5", id: "claude-opus-5-5", runtime: "grok" });
    expect(byId.get("gpt-5.6-luna")).toMatchObject({ key: "grok-gpt-5.6-luna", name: "GPT 5.6 Luna", version: "5.6" });
    expect(byId.get("auto-smart")!.key).toBe("grok-auto-smart");
    expect(grokModelKey("grok-4.6")).toBe("grok-4.6");
    expect(new Set(parseGrokModels(REAL_MODELS)!.map((m) => m.key)).size).toBe(25);
  });

  test("the catalog seed follows the same key rule", () => {
    for (const m of MODEL_CATALOG.grok) expect(m.key).toBe(grokModelKey(m.id));
  });

  test("a missing header or no bullets yields null", () => {
    expect(parseGrokModels("")).toBeNull();
    expect(parseGrokModels("You are logged in with cursor.com.\n\nDefault model: grok-4.7\n")).toBeNull();
    expect(parseGrokModels("  - grok-4.7\n  - gpt-5.5\n")).toBeNull();
    expect(parseGrokModels("Available models:\n\n")).toBeNull();
  });

  test("garbage inside the list yields null rather than a partial list", () => {
    expect(parseGrokModels("Available models:\n  - grok-4.7\n  something odd\n  - gpt-5.5\n")).toBeNull();
    expect(parseGrokModels("Available models:\n  - grok-4.7 extra words\n")).toBeNull();
    expect(parseGrokModels("Available models:\n  - grok-4.7\n  - grok-4.7\n")).toBeNull();
    expect(parseGrokModels('[{"id": "grok-4.7"}]')).toBeNull();
  });

  test("listModels returns null when the binary fails", () => {
    expect(new GrokRuntime().listModels("/nonexistent/grok")).toBeNull();
  });
});
