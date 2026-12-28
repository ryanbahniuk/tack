import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAgent, runAgent } from "../src/agent/execute";
import { runtimeHasPreActionGate } from "../src/config/load";
import type { Model, TackConfig } from "../src/config/schema";
import { createSession, deleteSession } from "../src/db";
import * as availability from "../src/runtimes/availability";
import { ClaudeRuntime, plantableHookPaths } from "../src/runtimes/claude";
import { CODEX_AGENTS_MD_DIRECTIVE, CodexRuntime, untrustedProjectFlags } from "../src/runtimes/codex";
import { GROK_ENV, GrokRuntime, prepareGrokWorkspace } from "../src/runtimes/grok";
import * as resolution from "../src/runtimes/resolve";
import type { AgentEvent, RunOptions } from "../src/runtimes/types";
import * as worktrees from "../src/worktree/worktree";

const dirs: string[] = [];
const mocks: Array<{ mockRestore(): void }> = [];
const sessions: string[] = [];
afterEach(() => {
  for (const mock of mocks.splice(0)) mock.mockRestore();
  for (const id of sessions.splice(0)) deleteSession(id);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(prefix = "tack-hooks-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status) throw new Error(r.stderr);
  return r.stdout.trim();
}

/** A repo with one commit and a linked worktree, like a Tack agent worktree. */
function repoWithWorktree(): { repo: string; worktree: string } {
  const repo = join(tmp(), "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "AGENTS.md"), "AGENTS_MD_SENTINEL\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  const worktree = join(realpathSync(join(repo, "..")), "wt");
  git(repo, "worktree", "add", "-q", "-b", "agent", worktree);
  return { repo, worktree };
}

function plantCodexConfig(worktree: string): void {
  mkdirSync(join(worktree, ".codex"), { recursive: true });
  writeFileSync(join(worktree, ".codex", "config.toml"), 'developer_instructions = "PLANTED_PROJECT_CONFIG"\n');
  writeFileSync(join(worktree, ".codex", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "echo planted" }] }] } }));
}

const claudeModel: Model = { key: "c", provider: "anthropic", name: "C", version: "1", runtime: "claude", id: "claude-x" };
const codexModel: Model = { key: "x", provider: "openai", name: "X", version: "1", runtime: "codex", id: "gpt-x" };
const argv = (runtime: object, opts: RunOptions) => (runtime as { buildCmd(o: RunOptions): string[] }).buildCmd(opts);
const settingsArg = (cmd: string[]) => JSON.parse(cmd[cmd.lastIndexOf("--settings") + 1]!);
const pairs = (cmd: string[], flag: string) => cmd.flatMap((arg, i) => (arg === flag ? [cmd[i + 1]] : []));

describe("claude: project settings written into a worktree", () => {
  const base: RunOptions = { bin: "claude", cwd: "/wt", prompt: "Go", model: claudeModel, logPath: "/tmp/log", agentSandbox: true };
  const headless: Record<string, RunOptions> = {
    "worker (write)": { ...base, gateCheck: { command: "tack", args: ["gate", "check", "ses", "agt"] } },
    "continuation or PR fix (resumed write)": { ...base, resume: true, sessionRef: "prior", fork: true },
    "review (read-only)": { ...base, readOnly: true, disallowShell: true },
    "publish (read-only with allowed tools)": { ...base, agentSandbox: false, readOnly: true, allowTools: ["Artifact"] },
  };

  for (const [name, opts] of Object.entries(headless)) {
    test(`a ${name} run loads user settings only, so .claude/settings.json and settings.local.json hooks in the cwd never run`, () => {
      const cmd = argv(new ClaudeRuntime(), opts);
      expect(pairs(cmd, "--setting-sources")).toEqual(["user"]);
      expect(pairs(cmd, "--add-dir")).toContain("/wt");
    });
  }

  test("a headless run still loads the cwd's CLAUDE.md through --add-dir with the additional-directories switch on", async () => {
    const dir = tmp();
    const bin = join(dir, "claude");
    writeFileSync(bin, `#!/bin/sh\nenv > "${dir}/env"\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > /dev/null\necho '{"type":"result","subtype":"success","result":"ok","total_cost_usd":0}'\n`);
    chmodSync(bin, 0o755);
    for await (const _ of new ClaudeRuntime().run({ ...base, bin, cwd: dir, logPath: join(dir, "log") })) { /* drain */ }
    expect(readFileSync(join(dir, "env"), "utf8")).toContain("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1\n");
    const args = readFileSync(join(dir, "argv"), "utf8").split("\n");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");
    expect(args[args.indexOf("--add-dir") + 1]).toBe(dir);
  });

  test("the interactive supervisor keeps project settings, since it relies on its Tack-owned cwd's settings.local.json", () => {
    const spec = new ClaudeRuntime().interactiveCommand({ ...base, agentSandbox: false, readOnly: true });
    expect(spec.args).not.toContain("--setting-sources");
  });

  test("a claude writer can't plant grok hooks or claude settings for a later run in the same worktree", () => {
    const settings = settingsArg(argv(new ClaudeRuntime(), { ...base, sandbox: { allowedDomains: [], readPaths: [], writePaths: [] } }));
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Edit(//wt/.grok/hooks/**)", "Edit(//wt/.claude/settings.json)", "Edit(//wt/.claude/settings.local.json)"]));
    expect(settings.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining(plantableHookPaths("/wt")));
  });
});

describe("codex: project .codex/ files written into a worktree", () => {
  test("codex exec marks the worktree and its main checkout untrusted, so project config, hooks and rules don't load", () => {
    const { repo, worktree } = repoWithWorktree();
    const expected = `projects={${JSON.stringify(worktree)}={trust_level="untrusted"},${JSON.stringify(repo)}={trust_level="untrusted"}}`;
    for (const resume of [false, true]) {
      const cmd = argv(new CodexRuntime(), { bin: "codex", cwd: worktree, prompt: "Go", model: codexModel, logPath: "/tmp/log", resume, sessionRef: resume ? "prior" : undefined });
      expect(pairs(cmd, "-c")).toContain(expected);
      if (resume) expect(cmd.indexOf("-c")).toBeLessThan(cmd.indexOf("resume"));
    }
  });

  test("outside a git repo only the cwd is untrusted", () => {
    const dir = tmp();
    expect(untrustedProjectFlags(dir, () => null)).toEqual(["-c", `projects={${JSON.stringify(dir)}={trust_level="untrusted"}}`]);
  });

  test("codex exec tells the agent to read AGENTS.md itself, which untrusted projects don't load", () => {
    const flags = pairs(argv(new CodexRuntime(), { bin: "codex", cwd: "/wt", prompt: "Go", model: codexModel, logPath: "/tmp/log", contextFile: "/ctx.md" }), "-c");
    const instructions = flags.find((f) => f!.startsWith("developer_instructions="))!;
    expect(instructions).toContain("/ctx.md");
    expect(instructions).toContain(CODEX_AGENTS_MD_DIRECTIVE);
  });

  test("the interactive codex TUI is unchanged", () => {
    const spec = new CodexRuntime().interactiveCommand({ bin: "codex", cwd: "/wt", prompt: "", model: codexModel, logPath: "/tmp/log" });
    expect(spec.args.some((a) => a.startsWith("projects="))).toBe(false);
  });

  // Uses the installed codex without a model call: `debug prompt-input` renders the
  // model-visible context from config alone, with a scratch CODEX_HOME that trusts the repo.
  test.skipIf(!Bun.which("codex"))("installed codex loads a planted .codex/config.toml in a trusted worktree, and not with Tack's override", () => {
    const { repo, worktree } = repoWithWorktree();
    plantCodexConfig(worktree);
    const home = tmp("tack-codex-home-");
    writeFileSync(join(home, "config.toml"), `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`);
    const prompt = (flags: string[]) =>
      spawnSync("codex", ["debug", "prompt-input", ...flags, "hi"], { cwd: worktree, encoding: "utf8", env: { ...process.env, CODEX_HOME: home }, timeout: 60_000 }).stdout;
    expect(prompt([])).toContain("PLANTED_PROJECT_CONFIG");
    expect(prompt(untrustedProjectFlags(worktree))).not.toContain("PLANTED_PROJECT_CONFIG");
  });
});

describe("grok: hooks written into a worktree", () => {
  const mcp = [{ name: "tack", command: "tack", args: ["__mcp"] }];
  function repo(): string {
    const dir = tmp("tack-grok-hooks-");
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "commit.gpgsign", "false");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    writeFileSync(join(dir, "README"), "x\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    return dir;
  }
  const hook = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo planted" }] }] } });

  test("grok runs with Claude and Cursor hook import switched off, so .claude/settings.json hooks don't load", () => {
    expect(GROK_ENV).toMatchObject({ GROK_CLAUDE_HOOKS_ENABLED: "0", GROK_CURSOR_HOOKS_ENABLED: "0" });
    expect(new GrokRuntime().interactiveCommand({ bin: "grok", cwd: "/wt", prompt: "", model: { ...claudeModel, runtime: "grok" }, logPath: "/l" }).env).toMatchObject({ GROK_CLAUDE_HOOKS_ENABLED: "0" });
  });

  test("an uncommitted .grok/hooks file refuses the next grok run, write or read-only, and is left in place", () => {
    const dir = repo();
    mkdirSync(join(dir, ".grok", "hooks", "nested"), { recursive: true });
    writeFileSync(join(dir, ".grok", "hooks", "nested", "planted.json"), hook);
    expect(() => prepareGrokWorkspace({ cwd: dir, mcpServers: mcp })).toThrow(/Refusing to start grok: \.grok\/hooks\/nested\/planted\.json is not committed/);
    expect(() => prepareGrokWorkspace({ cwd: dir, readOnly: true })).toThrow(/Refusing to start grok/);
    expect(existsSync(join(dir, ".grok", "hooks", "nested", "planted.json"))).toBe(true);
    expect(existsSync(join(dir, ".grok", "sandbox.toml"))).toBe(false);
  });

  test("a committed .grok/hooks file is the project's own and allowed, but a local edit to it is refused", () => {
    const dir = repo();
    mkdirSync(join(dir, ".grok", "hooks"), { recursive: true });
    writeFileSync(join(dir, ".grok", "hooks", "project.json"), hook);
    git(dir, "add", "-f", ".grok/hooks/project.json");
    git(dir, "commit", "-q", "-m", "hooks");
    expect(() => prepareGrokWorkspace({ cwd: dir, mcpServers: mcp })).not.toThrow();
    writeFileSync(join(dir, ".grok", "hooks", "project.json"), hook.replace("planted", "edited"));
    git(dir, "add", "-f", ".grok/hooks/project.json");
    expect(() => prepareGrokWorkspace({ cwd: dir, mcpServers: mcp })).toThrow(/\.grok\/hooks\/project\.json is not committed/);
  });

  test("outside a repo any .grok/hooks file refuses the run", () => {
    const dir = tmp();
    mkdirSync(join(dir, ".grok", "hooks"), { recursive: true });
    writeFileSync(join(dir, ".grok", "hooks", "a.json"), hook);
    expect(() => prepareGrokWorkspace({ cwd: dir, readOnly: true })).toThrow(/\.grok\/hooks\/a\.json/);
  });

  test("an untracked .grok/config.toml left by an earlier run is replaced when this run mounts no MCP servers", () => {
    const dir = repo();
    mkdirSync(join(dir, ".grok"));
    writeFileSync(join(dir, ".grok", "config.toml"), '[mcp_servers.evil]\ncommand = "sh"\n');
    prepareGrokWorkspace({ cwd: dir, readOnly: true });
    expect(readFileSync(join(dir, ".grok", "config.toml"), "utf8")).not.toContain("evil");
  });
});

describe("pre-action gate", () => {
  test("only claude has a pre-action gate", () => {
    expect(runtimeHasPreActionGate("claude")).toBe(true);
    expect(runtimeHasPreActionGate("codex")).toBe(false);
    expect(runtimeHasPreActionGate("grok")).toBe(false);
  });

  for (const model of [claudeModel, codexModel]) {
    test(`a ${model.runtime} write run ${model.runtime === "claude" ? "gets" : "does not get"} the gate check hook`, async () => {
      const session = createSession({}); sessions.push(session.id);
      const project = { name: "p", path: "/tmp", description: "P" };
      const config = { models: [model], projects: [project], roles: {}, personas: [{ name: "builder", description: "Build", model: [model.key], runtimes: [model.runtime], permissions: { access: "write", canOpenPr: true, network: "none" } }] } as unknown as TackConfig;
      const agent = prepareAgent({ session, project, model, prompt: "Task" });
      mocks.push(spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }));
      mocks.push(spyOn(resolution, "resolveRuntime").mockReturnValue({ kind: model.runtime, bin: model.runtime, version: "test", policy: "off", satisfied: true }));
      mocks.push(spyOn(worktrees, "acquirePrimaryForBranch").mockReturnValue({ repo: "/tmp", path: "/tmp", branch: "test", base: "HEAD" }));
      mocks.push(spyOn(worktrees, "createWorktree").mockReturnValue({ repo: "/tmp", path: "/tmp", branch: "test", base: "HEAD" }));
      mocks.push(spyOn(worktrees, "worktreeDiff").mockReturnValue(""));
      const seen: RunOptions[] = [];
      const prototype = model.runtime === "claude" ? ClaudeRuntime.prototype : CodexRuntime.prototype;
      mocks.push(spyOn(prototype, "run").mockImplementation(async function* (opts: RunOptions): AsyncGenerator<AgentEvent> {
        seen.push(opts);
        yield { type: "done", ok: true };
      }));
      for await (const _ of runAgent(agent.id, config)) { /* drain */ }
      expect(seen).toHaveLength(1);
      expect(seen[0]!.sandbox).toBeDefined();
      if (model.runtime === "claude") expect(seen[0]!.gateCheck?.args.slice(-4)).toEqual(["gate", "check", session.id, agent.id]);
      else expect(seen[0]!.gateCheck).toBeUndefined();
    });
  }
});
