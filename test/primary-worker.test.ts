import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { prepareContinuation } from "../src/agent/continue";
import { prepareAgent, runAgent } from "../src/agent/execute";
import { runAgentToCompletion } from "../src/agent/detached";
import { runAgentTask } from "../src/agent/task";
import { bootSession } from "../src/boot";
import { readArtifact } from "../src/artifacts/store";
import * as configLoad from "../src/config/load";
import { ConfigSchema, type Model, type TackConfig } from "../src/config/schema";
import {
  acquirePrimaryLock, approveSessionPlan, createSession, deleteSession, getAgent, getPrimaryLock,
  releasePrimaryLock, setAgentResumeRef,
} from "../src/db";
import { runSupervisorServer } from "../src/mcp/supervisor-server";
import * as prs from "../src/projects/prs";
import * as availability from "../src/runtimes/availability";
import { CodexRuntime } from "../src/runtimes/codex";
import * as resolution from "../src/runtimes/resolve";
import type { RunOptions } from "../src/runtimes/types";
import { deleteSession as removeSession } from "../src/session/lifecycle";
import { openManualPrimary } from "../src/session/manual";
import { sessionFileCollisions } from "../src/supervisor/conflicts";
import {
  acquirePrimaryForBranch, acquirePrimaryWorktree, changedFiles, createWorktree, headBranch, parkPrimary,
  primaryWorktreePath, PrimaryWorktreeLocked,
} from "../src/worktree/worktree";

const mocks: Array<{ mockRestore(): void }> = [];
const sessions: string[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const mock of mocks.splice(0).reverse()) mock.mockRestore();
  for (const id of sessions.splice(0)) deleteSession(id);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const model: Model = { key: "test", id: "test", name: "Test", runtime: "codex", provider: "test", version: "1" };

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "primary-worker-")));
  dirs.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(root, "init", "-q", "--bare", "remote.git");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "remote", "add", "origin", join(root, "remote.git"));
  git(repo, "push", "-q", "origin", "main");
  const session = createSession({});
  sessions.push(session.id);
  approveSessionPlan(session.id);
  const project = { name: "app", path: repo, description: "Test" };
  const config = ConfigSchema.parse({ models: [model], projects: [project], roles: { agent: "test", supervisor: "test", summary: "test" } }) as unknown as TackConfig;
  config.roles = { agent: ["test"], supervisor: ["test"], summary: ["test"] };
  config.personas = [
    { name: "builder", description: "Build", model: ["test"], runtime: "codex", permissions: { access: "read", canOpenPr: false, network: "none" } },
    { name: "monitor", description: "Monitor", model: ["test"], runtime: "codex", permissions: { access: "read", canOpenPr: false, network: "none" } },
    { name: "critic", description: "Critic", model: ["test"], runtime: "codex", permissions: { access: "read", canOpenPr: false, network: "none" } },
  ];
  const path = primaryWorktreePath(session.id, "app");
  const worker = (reviews?: string) =>
    prepareAgent({ session, project, model, prompt: "Task", ...(reviews ? { reviewsAgentId: reviews, persona: "critic" } : {}) });
  const branchOf = (id: string) => `tack/${session.id}/${id}`;
  return { repo, session, project, config, path, worker, branchOf };
}

function mockRuntime(work: (options: RunOptions) => void | Promise<void>, ok = true) {
  mocks.push(spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }));
  mocks.push(spyOn(resolution, "resolveRuntime").mockReturnValue({ kind: "codex", bin: "codex", version: "test", policy: "off", satisfied: true }));
  mocks.push(spyOn(CodexRuntime.prototype, "run").mockImplementation(async function* (options: RunOptions) {
    await work(options);
    yield { type: "done", ok };
  }));
}

async function run(id: string, config: TackConfig) {
  for await (const _ of runAgent(id, config)) { /* drain */ }
}

for (const outcome of ["success", "failure", "thrown error"] as const) {
  test(`worker leftovers are parked on its branch and the lock released on ${outcome}`, async () => {
    const { repo, session, config, path, worker, branchOf } = fixture();
    const agent = worker();
    mockRuntime(({ cwd }) => {
      expect(cwd).toBe(path);
      expect(getPrimaryLock(session.id, "app")?.holder_agent_id).toBe(agent.id);
      writeFileSync(join(cwd, "left.txt"), "leftover\n");
      if (outcome === "thrown error") throw new Error("boom");
    }, outcome === "success");
    if (outcome === "thrown error") await expect(run(agent.id, config)).rejects.toThrow("boom");
    else await run(agent.id, config);
    expect(getPrimaryLock(session.id, "app")).toBeNull();
    expect(git(path, "status", "--porcelain")).toBe("");
    expect(git(repo, "log", "-1", "--format=%s", branchOf(agent.id))).toBe("Park uncommitted changes");
    expect(git(repo, "log", "-1", "--format=%(trailers:key=Tack-Parked,valueonly)", branchOf(agent.id))).toBe(agent.id);
    expect(readArtifact(getAgent(agent.id)!.diff_ref)).toContain("leftover");
  });
}

test("SIGTERM parks the worker's leftovers, releases the lock and marks it stopped", async () => {
  const { repo, session, config, worker, branchOf } = fixture();
  const agent = worker();
  // Invoke only the runner's handler: emitting SIGTERM would reach other test files' listeners too.
  const once = spyOn(process, "once"); mocks.push(once);
  mockRuntime(({ cwd, signal }) => {
    writeFileSync(join(cwd, "left.txt"), "leftover\n");
    (once.mock.calls.find(c => c[0] === "SIGTERM")![1] as () => void)();
    expect(signal!.aborted).toBe(true);
    throw new Error("terminated");
  });
  await runAgentToCompletion(agent.id, config);
  expect(getAgent(agent.id)!.status).toBe("stopped");
  expect(getPrimaryLock(session.id, "app")).toBeNull();
  expect(git(repo, "show", `${branchOf(agent.id)}:left.txt`)).toBe("leftover");
});

test("a second worker in the project waits for the lock as pending and then runs on its own branch", async () => {
  const { session, config, path, worker, branchOf } = fixture();
  const first = worker(), second = worker();
  acquirePrimaryForBranch(config.projects[0]!.path, session.id, "app", { branch: branchOf(first.id), startPoint: "main" }, first.id, process.pid);
  expect(() => acquirePrimaryForBranch(config.projects[0]!.path, session.id, "app", { branch: branchOf(second.id), startPoint: "main" }, second.id, process.pid))
    .toThrow(PrimaryWorktreeLocked);
  let seen = "";
  mockRuntime(() => { seen = headBranch(path)!; });
  const running = runAgentToCompletion(second.id, config);
  await Bun.sleep(100);
  expect(getAgent(second.id)!.status).toBe("pending");
  expect(getAgent(second.id)!.activity).toBe(`waiting for primary worktree held by ${first.id}`);
  releasePrimaryLock(session.id, "app", first.id);
  await running;
  expect(seen).toBe(branchOf(second.id));
  expect(getAgent(second.id)!.attempt).toBe(first.attempt);
  expect(getAgent(second.id)!.status).toBe("done");
}, 15_000);

test("a continuation checks its own branch out in the primary again", async () => {
  const { session, config, path, worker, branchOf } = fixture();
  const first = worker(), second = worker();
  const seen: string[] = [];
  mockRuntime(({ cwd }) => { seen.push(`${headBranch(cwd)}:${existsSync(join(cwd, "mine.txt"))}`); writeFileSync(join(cwd, "mine.txt"), seen.length + "\n"); });
  await run(first.id, config);
  git(path, "checkout", "-q", "--detach", "main");
  await run(second.id, config);
  setAgentResumeRef(first.id, "conversation");
  prepareContinuation(session.id, first.id, "Again", config);
  await run(first.id, config);
  expect(seen[2]).toBe(`${branchOf(first.id)}:true`);
  expect(getAgent(first.id)!.worktree_path).toBe(path);
});

test("a local review sees the reviewed branch tip with the reviewed diff_base", async () => {
  const { repo, config, path, worker, branchOf } = fixture();
  const author = worker();
  mockRuntime(({ cwd }) => { if (!existsSync(join(cwd, "work.txt"))) writeFileSync(join(cwd, "work.txt"), "work\n"); });
  await run(author.id, config);
  const review = worker(author.id);
  await run(review.id, config);
  expect(getAgent(review.id)!.worktree_path).toBe(path);
  expect(getAgent(review.id)!.diff_base).toBe(getAgent(author.id)!.diff_base);
  expect(git(repo, "rev-parse", branchOf(review.id))).toBe(git(repo, "rev-parse", branchOf(author.id)));
});

test("a legacy per-agent worktree is still used and takes no lock", async () => {
  const { repo, session, config, worker } = fixture();
  const agent = worker();
  const legacy = createWorktree(repo, session.id, agent.id);
  let cwd = "";
  mockRuntime((options) => { cwd = options.cwd; expect(getPrimaryLock(session.id, "app")).toBeNull(); });
  await run(agent.id, config);
  expect(cwd).toBe(legacy.path);
});

test("a dead holder's dirt on a worker branch is parked by the next acquirer, even past a failing pre-commit hook", () => {
  const { repo, session, path, branchOf } = fixture();
  acquirePrimaryForBranch(repo, session.id, "app", { branch: branchOf("agt_dead"), startPoint: "main" }, "agt_dead", 2147483647);
  writeFileSync(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(repo, ".git", "hooks", "pre-commit"), 0o755);
  writeFileSync(join(path, "left.txt"), "leftover\n");
  acquirePrimaryForBranch(repo, session.id, "app", { branch: branchOf("agt_next"), startPoint: "main" }, "agt_next", process.pid);
  expect(git(repo, "show", `${branchOf("agt_dead")}:left.txt`)).toBe("leftover");
  expect(existsSync(join(path, "left.txt"))).toBe(false);
});

test("a dirty pr_fix or manual primary still refuses both kinds of acquirer and releases their lock", () => {
  const { repo, session, path, branchOf } = fixture();
  acquirePrimaryWorktree(repo, session.id, "app", "main", "fix", process.pid);
  releasePrimaryLock(session.id, "app", "fix");
  writeFileSync(join(path, "human.txt"), "human\n");
  expect(() => acquirePrimaryForBranch(repo, session.id, "app", { branch: branchOf("agt_a"), startPoint: "main" }, "agt_a", process.pid)).toThrow("uncommitted or untracked");
  expect(() => acquirePrimaryWorktree(repo, session.id, "app", "main", "fix", process.pid)).toThrow("uncommitted or untracked");
  expect(getPrimaryLock(session.id, "app")).toBeNull();
  expect(readFileSync(join(path, "human.txt"), "utf8")).toBe("human\n");
});

test("primary rows report changed files from their own refs, not whatever is checked out", async () => {
  const { repo, session, config, path, worker, branchOf } = fixture();
  const first = worker(), second = worker();
  mockRuntime(({ cwd }) => writeFileSync(join(cwd, headBranch(cwd) === branchOf(first.id) ? "one.txt" : "two.txt"), "x\n"));
  await run(first.id, config);
  await run(second.id, config);
  writeFileSync(join(path, "noise.txt"), "noise\n");
  expect(changedFiles(repo, branchOf(first.id), path, { fromRefs: true })).toEqual(["one.txt"]);
  expect(sessionFileCollisions([getAgent(first.id)!, getAgent(second.id)!], config)).toEqual([]);
  openManualPrimary(config, session.id, "app", undefined, getAgent(first.id)!);
  const manual = getPrimaryLock(session.id, "app")!;
  expect(manual.kind).toBe("manual");
  expect(headBranch(path)).toBe(branchOf(first.id));
});

test("opening a worker in the primary is refused while any holder, itself included, has it", () => {
  const { repo, session, config, worker, branchOf } = fixture();
  const agent = worker();
  acquirePrimaryForBranch(repo, session.id, "app", { branch: branchOf(agent.id), startPoint: "main" }, agent.id, process.pid);
  expect(() => openManualPrimary(config, session.id, "app", undefined, { ...getAgent(agent.id)!, branch: branchOf(agent.id) })).toThrow(agent.id);
});

test("open_pr checks the worker's branch out under its lock, rewords its parked commit to the PR title, releases it, and names another holder", async () => {
  const { repo, session, config, path, worker, branchOf } = fixture();
  const first = worker(), second = worker();
  mockRuntime(({ cwd }) => writeFileSync(join(cwd, headBranch(cwd) === branchOf(first.id) ? "one.txt" : "two.txt"), "x\n"));
  await run(first.id, config);
  await run(second.id, config);
  mocks.push(spyOn(configLoad, "loadConfig").mockResolvedValue(config));
  mocks.push(spyOn(McpServer.prototype, "connect").mockResolvedValue());
  const seen: string[] = [];
  mocks.push(spyOn(prs, "openSessionPr").mockImplementation(async () => {
    seen.push(`${headBranch(path)}:${getPrimaryLock(session.id, "app")?.holder_agent_id}`);
    return { url: "https://example.com/pull/1", number: 1, headBranch: "head" };
  }));
  const register = spyOn(McpServer.prototype, "registerTool"); mocks.push(register);
  await runSupervisorServer(session.id);
  const openPr = register.mock.calls.find(c => c[0] === "open_pr")![2] as unknown as
    (args: { agentId: string; title: string; body: string }) => Promise<unknown>;
  acquirePrimaryLock(session.id, "app", "agt_busy", process.pid);
  await expect(openPr({ agentId: first.id, title: "One", body: "" }))
    .rejects.toThrow("primary worktree for app is held by agt_busy; wait_for_agents and retry open_pr");
  releasePrimaryLock(session.id, "app", "agt_busy");
  expect(git(repo, "log", "-1", "--format=%s", branchOf(first.id))).toBe("Park uncommitted changes");
  await openPr({ agentId: first.id, title: "One", body: "Explains the change." });
  expect(seen).toEqual([`${branchOf(first.id)}:${first.id}`]);
  expect(git(repo, "log", "--format=%B", `origin/main..${branchOf(first.id)}`)).toBe("One\n\nExplains the change.");
  expect(getPrimaryLock(session.id, "app")).toBeNull();
  expect(git(repo, "rev-parse", "--verify", branchOf(first.id))).toBeTruthy();
});

test("run_task is refused once the agent no longer holds its primary lock", async () => {
  const { session, config, path, worker } = fixture();
  const agent = worker();
  mockRuntime(() => {});
  await run(agent.id, config);
  expect(getAgent(agent.id)!.worktree_path).toBe(path);
  await expect(runAgentTask(session.id, agent.id, "true", { loadConfig: async () => config })).rejects.toThrow("no longer holds its primary worktree lock");
});

test("booting a worker's work checks out its branch, or reports who holds the primary", async () => {
  const { repo, session, config, path, worker, branchOf } = fixture();
  const first = worker(), second = worker();
  mockRuntime(() => {});
  await run(first.id, config);
  await run(second.id, config);
  config.projects[0]!.boot = { up: ["true"] } as never;
  acquirePrimaryForBranch(repo, session.id, "app", { branch: branchOf(second.id) }, second.id, process.pid);
  const held = bootSession(config, session.id, { projects: ["app"], agents: { app: first.id } });
  expect(held[0]!.status).toBe("failed");
  expect(held[0]!.error).toContain(second.id);
  releasePrimaryLock(session.id, "app", second.id);
  const booted = bootSession(config, session.id, { projects: ["app"], agents: { app: first.id } });
  expect(booted[0]!.status).toBe("booted");
  expect(headBranch(path)).toBe(branchOf(first.id));
  expect(getPrimaryLock(session.id, "app")).toBeNull();
});

test("session delete removes the shared primary and every row's branch and base ref, repeatably", async () => {
  const { repo, session, config, path, worker, branchOf } = fixture();
  const first = worker(), second = worker();
  mockRuntime(() => {});
  await run(first.id, config);
  await run(second.id, config);
  removeSession(session.id, config);
  expect(existsSync(path)).toBe(false);
  for (const id of [first.id, second.id]) {
    expect(git(repo, "for-each-ref", `refs/heads/${branchOf(id)}`, `refs/tack-base/${session.id}/${id}`)).toBe("");
  }
  expect(() => removeSession(session.id, config)).not.toThrow();
  sessions.splice(sessions.indexOf(session.id), 1);
});

test("parking a clean primary makes no commit", () => {
  const { repo, session, path, branchOf } = fixture();
  acquirePrimaryForBranch(repo, session.id, "app", { branch: branchOf("agt_a"), startPoint: "main" }, "agt_a", process.pid);
  const before = git(path, "rev-parse", "HEAD");
  parkPrimary(path, branchOf("agt_a"), "agt_a");
  expect(git(path, "rev-parse", "HEAD")).toBe(before);
});
