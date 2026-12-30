import { afterEach, expect, test } from "bun:test";
import { readFileSync, realpathSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runAgentTask, stopTask, validateTaskCommand, type TaskDeps, type TaskExit, type TaskSpawner } from "../src/agent/task";
import { ConfigSchema, type RuntimeKind } from "../src/config/schema";
import { createAgent, createSession, deleteSession, setAgentWorktree, type AgentRow } from "../src/db";
import { createCoordinationServer } from "../src/mcp/coordination-server";
import { LOGS_DIR } from "../src/paths";
import { createRoleAgent, type TestRole } from "./agent-roles";

const sessions: string[] = [];
afterEach(() => { for (const id of sessions.splice(0)) deleteSession(id); });
const config = ConfigSchema.parse({
  models: [{ key: "m", provider: "p", name: "M", version: "1", runtime: "claude", id: "m" }],
  roles: { supervisor: "m", agent: "m", summary: "m" },
  personas: [{ name: "builder", description: "Build", model: ["m"], runtime: "claude", permissions: { access: "write", canOpenPr: true, network: "sandbox" } }, { name: "monitor", description: "Monitor", model: ["m"], runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: ["m"], runtime: "claude", permissions: { access: "write", network: "sandbox" } }],
  agentSandbox: { unsandboxedCommands: ["bundle update"] },
  projects: [
    { name: "p", path: "/p", description: "P", agentSandbox: { unsandboxedCommands: ["npm ci"] } },
    { name: "q", path: "/q", description: "Q" },
  ],
});
function fixture(projectName = "p", role: TestRole = null, runtime: RuntimeKind = "claude") {
  const session = createSession({ title: "installer" });
  sessions.push(session.id);
  const agent = createRoleAgent({ sessionId: session.id, projectName, runtime, model: "m" }, role);
  setAgentWorktree(agent.id, "/agent/worktree", "feature");
  return { sessionId: session.id, agentId: agent.id };
}
const success: TaskSpawner = () => ({ exited: Promise.resolve({ exitCode: 0 }), kill() {} });
const deps: TaskDeps = { loadConfig: async () => config, spawn: success };
function run(f: ReturnType<typeof fixture>, command: string, overrides: Partial<TaskDeps> = {}) {
  return runAgentTask(f.sessionId, f.agentId, command, { ...deps, ...overrides });
}

test("installer prefixes match whole argv words and allow package arguments", () => {
  expect(validateTaskCommand("  bundle   update chime-schemas --conservative  ", ["bundle update"]))
    .toEqual(["bundle", "update", "chime-schemas", "--conservative"]);
  expect(validateTaskCommand("bundle update", ["bundle update"])).toEqual(["bundle", "update"]);
  for (const command of ["bundle exec rake", "bundler update", "bundle updates", "bundle", ""]) {
    expect(() => validateTaskCommand(command, ["bundle update"])).toThrow("Allowed entries: bundle update");
  }
  expect(() => validateTaskCommand("npm ci", [])).toThrow("Allowed entries: none configured for this project");
});

test("rejection names the command and tells the agent to use its own shell", () => {
  const none = () => validateTaskCommand("  bun test\n", []);
  expect(none).toThrow("`bun test`");
  expect(none).toThrow("none configured for this project");
  expect(none).toThrow("in your own shell");
  expect(none).toThrow("agentSandbox.unsandboxedCommands");
  expect(() => validateTaskCommand("bun test", ["bundle update", "npm ci"])).toThrow("Allowed entries: bundle update, npm ci");
  let message = "";
  try { validateTaskCommand("x".repeat(500), []); } catch (e) { message = (e as Error).message; }
  expect(message).toContain("x".repeat(200));
  expect(message).not.toContain("x".repeat(201));
});

test("installer validation rejects metacharacters, every ASCII control and executable paths", () => {
  const forbidden = [...";&|<>$`(){}\\'\"*?~", ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)), "\x7f", "\x85"];
  for (const char of forbidden) expect(() => validateTaskCommand(`bundle update a${char}b`, ["bundle update"])).toThrow("Allowed entries");
  for (const command of ["/usr/bin/bundle update", "./bundle update", "bin/../x", "bin//rails", "./bin/rails", "/abs/bin/rails"]) {
    expect(() => validateTaskCommand(command, [command])).toThrow("Allowed entries");
  }
});

test("listed relative scripts match plain prefixes only", () => {
  expect(validateTaskCommand("bin/bundle update", ["bin/bundle update"])).toEqual(["bin/bundle", "update"]);
  expect(validateTaskCommand("bin/rails db:migrate RAILS_ENV=test", ["bin/rails db:migrate"])).toEqual(["bin/rails", "db:migrate", "RAILS_ENV=test"]);
  for (const command of ["bin/rails db:migrate", "bin/rails db:migrate:status", "bin/rails db:drop", "bin/rails db:reset", "bin/rails runner"]) {
    expect(() => validateTaskCommand(command, ["bin/rails generate"])).toThrow();
  }
  expect(() => validateTaskCommand("bin/rails db:migrate", ["bin/* db:migrate"])).toThrow();
});

test("relative task executables must resolve to files inside the worktree", async () => {
  const root = mkdtempSync(join(tmpdir(), "task-"));
  const outside = mkdtempSync(join(tmpdir(), "task-outside-"));
  try {
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "rails"), "script");
    writeFileSync(join(outside, "escape"), "script");
    symlinkSync(join(outside, "escape"), join(root, "bin", "escape"));
    const f = fixture();
    setAgentWorktree(f.agentId, root, "feature");
    const taskConfig = { ...config, agentSandbox: { ...config.agentSandbox!, unsandboxedCommands: ["bin/rails db:migrate", "bin/escape", "bin"] } };
    await run(f, "bin/rails db:migrate", { loadConfig: async () => taskConfig, spawn: (argv) => {
      expect(argv).toEqual([realpathSync(join(root, "bin", "rails")), "db:migrate"]);
      return { exited: Promise.resolve({ exitCode: 0 }), kill() {} };
    } });
    await expect(run(f, "bin/escape", { loadConfig: async () => taskConfig })).rejects.toThrow("not a file inside");
    mkdirSync(join(root, "bin", "dir"));
    taskConfig.agentSandbox.unsandboxedCommands.push("bin/dir");
    await expect(run(f, "bin/dir", { loadConfig: async () => taskConfig })).rejects.toThrow("not a file inside");
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("installer glob entries match the full command and stars include slashes in arguments", () => {
  for (const command of ["npm install foo", "npm install @scope/pkg", "npm install ./vendor/foo --save"]) {
    expect(validateTaskCommand(command, ["npm install *"])).toEqual(command.split(" "));
  }
  expect(validateTaskCommand("uv add foo", ["uv {add,sync} *"])).toEqual(["uv", "add", "foo"]);
  expect(validateTaskCommand("npm ci", ["npm c?"])).toEqual(["npm", "ci"]);
  expect(validateTaskCommand("npm ci", ["npm c[iu]"])).toEqual(["npm", "ci"]);
  expect(() => validateTaskCommand("x npm install foo", ["npm install *"])).toThrow();
  expect(() => validateTaskCommand("npm ci", ["npm install *"])).toThrow();
});

test("installer loads per-project lists lazily and passes argv, DB cwd and inherited env to its spawner", async () => {
  const f = fixture();
  let loads = 0;
  const result = await run(f, "npm ci --ignore-scripts", {
    loadConfig: async () => { loads++; return config; },
    spawn: (argv, options) => {
      expect(argv).toEqual(["npm", "ci", "--ignore-scripts"]);
      expect(options.cwd).toBe("/agent/worktree");
      expect(options.env).toBe(process.env);
      options.onOutput("stdout\n");
      options.onOutput("stderr\n");
      return { exited: Promise.resolve({ exitCode: 7 }), kill() { throw new Error("should not kill"); } };
    },
  });
  expect(loads).toBe(1);
  expect(result).toMatchObject({ exitCode: 7, timedOut: false, output: "stdout\nstderr\n" });
  expect(result.durationMs).toBeGreaterThanOrEqual(0);
  expect(readFileSync(join(LOGS_DIR, f.sessionId, `${f.agentId}.log`), "utf8")).toContain(result.output);
  await expect(run(f, "bundle update foo")).resolves.toMatchObject({ exitCode: 0 });
  await expect(run(fixture("q"), "npm ci")).rejects.toThrow("Allowed entries: bundle update");
});

test("installer timeout kills the process tree and returns its signal", async () => {
  let killed = 0;
  const result = await run(fixture(), "bundle update", {
    timeoutMs: 5,
    spawn: () => {
      let finish!: (exit: TaskExit) => void;
      return { exited: new Promise((resolve) => { finish = resolve; }), kill() { killed++; finish({ exitCode: null, signal: "SIGKILL" }); } };
    },
  });
  expect(killed).toBe(1);
  expect(result).toMatchObject({ exitCode: null, signal: "SIGKILL", timedOut: true });
});

test("installer returns a bounded marked output tail while saving all output to the agent log", async () => {
  const f = fixture();
  const full = "start\n" + "x".repeat(40_000) + "\nlast stderr\n";
  const result = await run(f, "bundle update", { spawn: (_argv, { onOutput }) => {
    onOutput(full.slice(0, 20_000)); onOutput(full.slice(20_000));
    return { exited: Promise.resolve({ exitCode: 0 }), kill() {} };
  } });
  expect(result.output.length).toBeLessThanOrEqual(30_000);
  expect(result.output).toStartWith("[output truncated;");
  expect(result.output).toEndWith("\nlast stderr\n");
  expect(readFileSync(join(LOGS_DIR, f.sessionId, `${f.agentId}.log`), "utf8")).toContain(full);
});

test("only one installer runs per agent, and failures release its slot", async () => {
  const f = fixture();
  let finish!: (exit: TaskExit) => void;
  const pending = run(f, "bundle update", { spawn: () => ({ exited: new Promise((resolve) => { finish = resolve; }), kill() {} }) });
  await expect(run(f, "bundle update")).rejects.toThrow("already running");
  await Bun.sleep(0);
  finish({ exitCode: 0 });
  await pending;
  await expect(run(f, "bundle update", { spawn: () => { throw new Error("spawn failed"); } })).rejects.toThrow("spawn failed");
  await expect(run(f, "bundle update")).resolves.toMatchObject({ exitCode: 0 });
});

test("installer refuses agents without a DB worktree or outside its session", async () => {
  const f = fixture();
  const other = fixture();
  await expect(runAgentTask(other.sessionId, f.agentId, "bundle update", deps)).rejects.toThrow("in this session");
  const agent = createAgent({ sessionId: f.sessionId, projectName: "p", model: "m" });
  await expect(runAgentTask(f.sessionId, agent.id, "bundle update", deps)).rejects.toThrow("worktree_path");
});

test("coordination exposes run_task to normal, pr_fix and review agents on every runtime, never screenshots", async () => {
  for (const runtime of ["claude", "codex", "grok"] as const) {
    for (const kind of [null, "fixer", "review", "screenshot"] as const) {
      const f = fixture("p", kind, runtime);
      let loads = 0;
      const { server, cleanup } = createCoordinationServer(f.sessionId, f.agentId, {
        task: { ...deps, loadConfig: async () => { loads++; return config; } },
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "1" });
      try {
        await Promise.all([server.connect(st), client.connect(ct)]);
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        expect(names.includes("run_task")).toBe(kind !== "screenshot");
        expect(names).not.toContain(["run", "installer"].join("_"));
        expect(loads).toBe(0);
        if (kind !== "screenshot") {
          const result = await client.callTool({ name: "run_task", arguments: { command: "npm ci" } });
          expect(result.isError).not.toBe(true);
          expect(result.content).toEqual([{ type: "text", text: expect.stringContaining('"exitCode":0') }]);
          expect(loads).toBe(1);
          const refused = await client.callTool({ name: "run_task", arguments: { command: "bundle exec rake" } });
          expect(refused.isError).toBe(true);
          expect(refused.content).toEqual([{ type: "text", text: expect.stringContaining("Allowed entries: bundle update, npm ci") }]);
        }
      } finally { cleanup(); await client.close(); }
    }
  }
});


test("shutdown kills an active installer and releases its slot", async () => {
  const f = fixture();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  let killed = false;
  const pending = run(f, "bundle update", { spawn: () => {
    let finish!: (exit: TaskExit) => void;
    const exited = new Promise<TaskExit>((resolve) => { finish = resolve; });
    started();
    return { exited, kill() { killed = true; finish({ exitCode: null, signal: "SIGKILL" }); } };
  } });
  await ready;
  stopTask(f.agentId);
  expect(await pending).toMatchObject({ signal: "SIGKILL", timedOut: false });
  expect(killed).toBe(true);
  await expect(run(f, "bundle update")).resolves.toMatchObject({ exitCode: 0 });
});

test("shutdown during lazy config loading prevents the installer from starting", async () => {
  const f = fixture();
  let loaded!: (value: typeof config) => void;
  let spawned = false;
  const pending = run(f, "bundle update", {
    loadConfig: () => new Promise((resolve) => { loaded = resolve; }),
    spawn: () => { spawned = true; throw new Error("should not spawn"); },
  });
  stopTask(f.agentId);
  loaded(config);
  await expect(pending).rejects.toThrow("cancelled during shutdown");
  expect(spawned).toBe(false);
  await expect(run(f, "bundle update")).resolves.toMatchObject({ exitCode: 0 });
});
