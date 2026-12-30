import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { prepareAgent, runAgent } from "../src/agent/execute";
import { runAgentTask } from "../src/agent/task";
import { ConfigSchema } from "../src/config/schema";
import { createSession, deleteSession, setAgentWorktree } from "../src/db";
import { ClaudeRuntime, HEADLESS_ENV } from "../src/runtimes/claude";
import { CodexRuntime } from "../src/runtimes/codex";
import { GrokRuntime, GROK_ENV } from "../src/runtimes/grok";
import * as proc from "../src/runtimes/proc";
import * as availability from "../src/runtimes/availability";
import * as resolution from "../src/runtimes/resolve";
import * as worktrees from "../src/worktree/worktree";
import * as pathAccess from "../src/config/path-access";
import type { AgentEvent, RunOptions } from "../src/runtimes/types";
import { RESTART_MESSAGE } from "../src/session/refresh-message";

const mocks: Array<{ mockRestore(): void }> = [];
const sessions: string[] = [];
const originalNvmDir = process.env.NVM_DIR;
let dir: string, bin: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tack-node-plumbing-"));
  process.env.NVM_DIR = join(dir, "nvm");
  bin = join(process.env.NVM_DIR, "versions/node/v24.1.0/bin");
});
afterEach(() => {
  for (const mock of mocks.splice(0)) mock.mockRestore();
  for (const id of sessions.splice(0)) deleteSession(id);
  if (originalNvmDir === undefined) delete process.env.NVM_DIR;
  else process.env.NVM_DIR = originalNvmDir;
  rmSync(dir, { recursive: true, force: true });
});
function install() { mkdirSync(bin, { recursive: true }); writeFileSync(join(dir, ".nvmrc"), "24"); }
function fixture() {
  const config = ConfigSchema.parse({
    models: [{ key: "m", provider: "p", name: "M", version: "1", runtime: "claude", id: "m" }],
    roles: { supervisor: "m", agent: "m", summary: "m" },
    personas: [{ name: "builder", description: "Build", model: ["m"], runtime: "claude", permissions: { access: "write", canOpenPr: true, network: "sandbox" } }, { name: "monitor", description: "Monitor", model: ["m"], runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: ["m"], runtime: "claude", permissions: { access: "write" } }],
    projects: [{ name: "p", path: dir, description: "P" }],
  });
  const session = createSession({}); sessions.push(session.id);
  const agent = prepareAgent({ session, project: config.projects[0]!, model: config.models[0]!, prompt: "Task" });
  return { config, agent };
}

for (const resolved of [true, false]) test(`runAgent ${resolved ? "prepends nvm Node and describes it" : "leaves PATH and context unchanged without nvm Node"}`, async () => {
  if (resolved) install();
  const { config, agent } = fixture();
  mocks.push(spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }));
  mocks.push(spyOn(resolution, "resolveRuntime").mockReturnValue({ kind: "claude", bin: "claude", version: "test", policy: "off", satisfied: true }));
  mocks.push(spyOn(worktrees, "acquirePrimaryForBranch").mockReturnValue({ repo: dir, path: dir, branch: "test", base: "HEAD" }));
  mocks.push(spyOn(worktrees, "worktreeDiff").mockReturnValue(""));
  const unreadable = spyOn(pathAccess, "unreadablePathDirs").mockReturnValue(resolved ? [bin] : []);
  mocks.push(unreadable);
  let seen: RunOptions | undefined;
  mocks.push(spyOn(ClaudeRuntime.prototype, "run").mockImplementation(async function* (opts: RunOptions): AsyncGenerator<AgentEvent> {
    seen = opts; yield { type: "done", ok: true };
  }));
  for await (const _ of runAgent(agent.id, config)) {}
  expect(seen).toBeDefined();
  const context = readFileSync(seen!.contextFile!, "utf8");
  if (resolved) {
    expect(seen!.env!.PATH!.split(delimiter)[0]).toBe(bin);
    expect(Object.keys(seen!.env!)).toEqual(["PATH"]);
    expect(unreadable.mock.calls[0]![1]!.PATH).toBe(seen!.env!.PATH);
    expect(context).toContain(`Node v24.1.0 from nvm (\`${bin}\`) is first on PATH for your shell and for \`run_task\`.`);
    expect(context).toContain(`These PATH directories are unreadable in the sandbox, so tools in them won't run: ${bin}`);
  } else {
    expect(seen!.env).toBeUndefined();
    expect(context).not.toContain("from nvm");
  }
});

for (const resolved of [true, false]) test(`installer ${resolved ? "prepends the worktree nvm bin" : "inherits the same environment without a resolved bin"}`, async () => {
  if (resolved) install();
  const { config, agent } = fixture(); setAgentWorktree(agent.id, dir, "test");
  await runAgentTask(agent.session_id, agent.id, "npm ci", {
    loadConfig: async () => config,
    spawn: (_argv, options) => {
      if (resolved) {
        expect(options.env.PATH!.split(delimiter)[0]).toBe(bin);
        expect(options.env.HOME).toBe(process.env.HOME);
      } else expect(options.env).toBe(process.env);
      return { exited: Promise.resolve({ exitCode: 0 }), kill() {} };
    },
  });
});

for (const Runtime of [ClaudeRuntime, CodexRuntime, GrokRuntime]) test(`${Runtime.name} forwards the run environment to streamJson`, async () => {
  const env = { PATH: "/nvm/bin:/bin", TOOLCHAIN_TEST: "forwarded" };
  const stream = spyOn(proc, "streamJson").mockImplementation(async function* () { return { code: 0, stderrTail: "" }; });
  mocks.push(stream);
  const runtime = new Runtime();
  const kind = runtime.kind;
  for await (const _ of runtime.run({
    cwd: dir, bin: kind, prompt: "Task", logPath: join(dir, "run.log"), env,
    model: { key: "m", provider: "p", name: "M", version: "1", runtime: kind, id: "m" },
  })) {}
  expect(stream).toHaveBeenCalledTimes(1);
  expect(stream.mock.calls[0]![1].env).toEqual(kind === "grok" ? { ...GROK_ENV, ...env } : kind === "claude" ? { ...env, ...HEADLESS_ENV } : env);
});

test("restart guidance retries earlier sandbox, toolchain and installer blockers under current instructions", () => {
  expect(RESTART_MESSAGE).toContain("Re-read your current instructions, especially the sandbox and run_task guidance");
  expect(RESTART_MESSAGE).toContain("Use continue_agent once on agents that stopped on sandbox, toolchain or installer problems");
  expect(RESTART_MESSAGE).toContain("Do not repeat earlier advice for the human to run commands or change config until a retry under the current code fails");
});
