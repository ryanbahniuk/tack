import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareContinuation } from "../src/agent/continue";
import { prepareAgent, runAgent } from "../src/agent/execute";
import { runAgentToCompletion } from "../src/agent/detached";
import * as detached from "../src/agent/detached";
import * as availability from "../src/runtimes/availability";
import * as resolution from "../src/runtimes/resolve";
import * as worktrees from "../src/worktree/worktree";
import * as prs from "../src/projects/prs";
import { ClaudeRuntime } from "../src/runtimes/claude";
import { CodexRuntime } from "../src/runtimes/codex";
import type { AgentEvent, RunOptions } from "../src/runtimes/types";
import { ConfigSchema, type Model, type TackConfig } from "../src/config/schema";
import * as configLoad from "../src/config/load";
import { migrate } from "../src/db/migrate";
import {
  approveSessionPlan, createAgent, createRunFlag, resolveRunFlag, createSession, deleteSession, getAgent, getDb, listSessionPrs,
  listPrFixAgents, listPrFixRuns, listAgentPrFeedback, listUnassignedPrFeedback, listPrFeedback, insertBaselinePrFeedback, insertPrFeedback, assignPrFeedback, recordPrFeedbackDecision, markPrFeedbackHandled, setSessionPrStatus, markAgentPostFixed, setAgentCost, setAgentResumeRef, setAgentError, setAgentStatus, setAgentUsage, setAgentWorktree, upsertSessionPr,
} from "../src/db";
import { readArtifact, writePrDescription, readPrDescription, writePrFeedbackArtifact } from "../src/artifacts/store";
import { prContinuationDecision, prFixBusy, prFixLineageLabel, prLineageHead, spawnPrFixAgent } from "../src/prwatch/watch";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runSupervisorServer } from "../src/mcp/supervisor-server";

const mocks: Array<{ mockRestore(): void }> = [];
const sessions: string[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const m of mocks.splice(0).reverse()) m.mockRestore();
  for (const id of sessions.splice(0)) deleteSession(id);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const model: Model = { key: "test", id: "test", name: "Test", runtime: "codex", provider: "test", version: "1" };
const other: Model = { ...model, key: "other", runtime: "claude" };
function fixture() {
  const session = createSession({});
  sessions.push(session.id);
  approveSessionPlan(session.id);
  const project = { name: "app", path: "/tmp", description: "Test" };
  const config = ConfigSchema.parse({ models: [model, other], projects: [project], roles: { agent: "test", supervisor: "test", summary: "test" } }) as unknown as TackConfig;
  config.roles = { supervisor: ["test"], summary: ["test"], projection: ["test"] };
  config.personas = [{ name: "builder", description: "Build", model: ["test"], runtime: "codex", permissions: { access: "read", canOpenPr: false, network: "none" } }, { name: "fixer", description: "Fix", model: ["test"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }];
  const a = prepareAgent({ session, project, model, prompt: "Original assignment" });
  setAgentStatus(a.id, "done");
  setAgentResumeRef(a.id, "conversation");
  setAgentWorktree(a.id, "/tmp", "tack/test");
  mocks.push(spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }));
  upsertSessionPr({ sessionId: session.id, agentId: a.id, projectName: "app", number: 1,
    url: "https://example.com/pull/1", state: "closed", headBranch: "pr-branch" });
  const pr = listSessionPrs(session.id)[0]!;
  return { session, project, config, a: getAgent(a.id)!, pr };
}
function mockRuntime(seen: RunOptions[], events: AgentEvent[]) {
  mocks.push(spyOn(resolution, "resolveRuntime").mockReturnValue({ kind: "codex", bin: "codex", version: "test", policy: "off", satisfied: true }));
  mocks.push(spyOn(worktrees, "existingWorktree").mockReturnValue({ repo: "/tmp", path: "/tmp", branch: "tack/test", base: "base" }));
  mocks.push(spyOn(worktrees, "worktreeDiff").mockReturnValue(""));
  mocks.push(spyOn(CodexRuntime.prototype, "run").mockImplementation(async function* (opts: RunOptions) {
    seen.push(opts);
    yield* events;
  }));
}

test("continue_agent queues same row through the supervisor tool and preserves prompt artifacts", async () => {
  const { session, config, a } = fixture();
  mocks.push(spyOn(configLoad, "loadConfig").mockResolvedValue(config));
  mocks.push(spyOn(detached, "spawnAgentRunner").mockReturnValue(123));
  mocks.push(spyOn(McpServer.prototype, "connect").mockResolvedValue());
  const register = spyOn(McpServer.prototype, "registerTool"); mocks.push(register);
  await runSupervisorServer(session.id);
  const handler = register.mock.calls.find(c => c[0] === "continue_agent")![2] as unknown as
    (args: { agentId: string; prompt: string }) => Promise<unknown>;
  await handler({ agentId: a.id, prompt: "Follow up" });
  const first = getAgent(a.id)!;
  expect(first.status).toBe("pending");
  expect(readArtifact(first.prompt_ref)).toBe("Original assignment");
  expect(readArtifact(first.continuation_prompt_ref)).toBe("Follow up");
  setAgentStatus(a.id, "failed");
  prepareContinuation(session.id, a.id, "Try again", config);
  expect(getAgent(a.id)!.continuation_prompt_ref).not.toBe(first.continuation_prompt_ref);
  expect(readArtifact(first.continuation_prompt_ref)).toBe("Follow up");
});

for (const refusal of ["session", "pending", "running", "stopped", "pr_fix", "open", "draft", "resume", "worktree", "runtime", "plan"] as const) {
  test(`continue_agent refuses ${refusal} with remediation`, () => {
    const { session, config, a, pr } = fixture();
    let sessionId = session.id;
    const expected: Record<typeof refusal, string> = {
      session: "spawn_agent", pending: "wait_for_agents", running: "wait_for_agents", stopped: "wait_for_agents",
      pr_fix: "fix_pr", open: "fix_pr", draft: "fix_pr", resume: "spawn_agent",
      worktree: "spawn_agent", runtime: "spawn_agent", plan: "request_plan_approval",
    };
    if (refusal === "session") { const s = createSession({}); sessions.push(s.id); approveSessionPlan(s.id); sessionId = s.id; }
    if (["pending", "running", "stopped"].includes(refusal)) setAgentStatus(a.id, refusal as "pending");
    if (refusal === "pr_fix") getDb().run("UPDATE agents SET fix_origin = 'auto', session_pr_id = ?, fix_target_pr_id = ? WHERE id = ?", [pr.id, pr.id, a.id]);
    if (refusal === "open" || refusal === "draft") getDb().run("UPDATE session_prs SET state = ? WHERE id = ?", [refusal, pr.id]);
    if (refusal === "resume") getDb().run("UPDATE agents SET resume_ref = NULL WHERE id = ?", [a.id]);
    if (refusal === "worktree") setAgentWorktree(a.id, "/missing-continuation-worktree", "branch");
    if (refusal === "plan") getDb().run("UPDATE sessions SET plan_approved_at = NULL WHERE id = ?", [session.id]);
    expect(() => prepareContinuation(sessionId, a.id, "Next", config, refusal === "runtime" ? "other" : undefined))
      .toThrow(expected[refusal]);
    expect(getAgent(a.id)!.continuation_prompt_ref).toBeNull();
  });
}

test("continuation resumes with next turn; streaming totals add once per run, output is latest", async () => {
  const { session, config, a } = fixture();
  setAgentCost(a.id, 3, "pricing");
  setAgentUsage(a.id, { input: 100, output: 10, cacheRead: 20, cacheWrite: 30 });
  prepareContinuation(session.id, a.id, "Next turn", config);
  const seen: RunOptions[] = [];
  mockRuntime(seen, [
    { type: "session", ref: "child" },
    { type: "usage", input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
    { type: "usage", input: 5, output: 6, cacheRead: 7, cacheWrite: 8 },
    { type: "cost", usd: 1, source: "pricing" }, { type: "cost", usd: 2, source: "pricing" },
    { type: "done", ok: true, summary: "Latest" },
  ]);
  for await (const _ of runAgent(a.id, config)) {}
  expect(seen[0]).toMatchObject({ resume: true, fork: true, sessionRef: "conversation", prompt: "Next turn", cwd: "/tmp" });
  expect(getAgent(a.id)).toMatchObject({ cost: 5, tokens_input: 105, tokens_output: 16, cache_read: 27, cache_write: 38, resume_ref: "child" });
  expect(readArtifact(getAgent(a.id)!.output_ref)).toBe("Latest");
  for await (const _ of runAgent(a.id, config, { resume: true })) {}
  expect(seen[1]).toMatchObject({ resume: true, fork: false, sessionRef: "child" });
});

test("transient continuation retry keeps the conversation", async () => {
  const { session, config, a } = fixture();
  prepareContinuation(session.id, a.id, "Next", config);
  const seen: RunOptions[] = [];
  mockRuntime(seen, []);
  mocks.push(spyOn(CodexRuntime.prototype, "run").mockImplementation(async function* (opts: RunOptions): AsyncGenerator<AgentEvent> {
    seen.push(opts);
    yield { type: "session", ref: "child" };
    if (seen.length === 1) { yield { type: "error", message: "429 overloaded" }; yield { type: "done", ok: false }; }
    else yield { type: "done", ok: true };
  }));
  await runAgentToCompletion(a.id, config);
  expect(seen).toHaveLength(2);
  expect(seen[1]).toMatchObject({ resume: true, fork: false, sessionRef: "child" });
  expect(seen[1]!.prompt).not.toBe("Original assignment");
}, 15000);

for (const reason of ["eligible", "reuse disabled", "fresh requested", "head is not done", "runtime mismatch",
  "idle window exceeded", "dirty worktree", "non-fast-forwardable head", "missing resume_ref", "worktree missing"] as const) {
  test(`PR continuation decision: ${reason}`, async () => {
    const { config, a, pr } = fixture();
    if (reason === "reuse disabled") config.agentReuse.enabled = false;
    if (reason === "head is not done") setAgentStatus(a.id, "failed");
    if (reason === "missing resume_ref") getDb().run("UPDATE agents SET resume_ref = NULL WHERE id = ?", [a.id]);
    if (reason === "idle window exceeded") getDb().run("UPDATE agents SET finished_at = '2000-01-01T00:00:00Z' WHERE id = ?", [a.id]);
    if (reason === "worktree missing") setAgentWorktree(a.id, "/missing-continuation-worktree", "branch");
    mocks.push(spyOn(worktrees, "fastForwardPrWorktree").mockResolvedValue(
      reason === "dirty worktree" || reason === "non-fast-forwardable head" ? { reason } : { base: "start-sha" }));
    const result = await prContinuationDecision(pr, reason === "runtime mismatch" ? other : model, config, reason === "fresh requested");
    if (reason === "eligible") expect(result).toMatchObject({ head: { id: a.id }, base: "start-sha" });
    else expect(result).toEqual({ head: null, reason });
  });
}

test("lineage selection skips runtime and post-fix failures; continuation row reuses cwd with a per-run diff", async () => {
  const { session, project, config, a, pr } = fixture();
  const good = createAgent({ sessionId: session.id, projectName: "app", model: model.key, runtime: "codex", prFix: true, sessionPrId: pr.id });
  setAgentStatus(good.id, "done"); markAgentPostFixed(good.id, "pushed", "sha");
  setAgentResumeRef(good.id, "latest"); setAgentWorktree(good.id, "/tmp", "lineage-branch");
  for (const outcome of ["failed", "push_rejected"] as const) {
    const bad = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr.id });
    setAgentStatus(bad.id, outcome === "failed" ? "failed" : "done"); markAgentPostFixed(bad.id, outcome);
  }
  expect(prLineageHead(pr)!.id).toBe(good.id);
  mocks.push(spyOn(worktrees, "fastForwardPrWorktree").mockResolvedValue({ base: "run-base" }));
  mocks.push(spyOn(detached, "spawnAgentRunner").mockReturnValue(123));
  setSessionPrStatus(pr.id, { state: "open" });
  const result = await spawnPrFixAgent(session, pr, project, config, { origin: "supervisor", conflict: false, baseBranch: "main", title: "PR" });
  expect(result.continued).toBe(good.id);
  expect(result.agent).toMatchObject({ continues_agent_id: good.id, resume_ref: "latest", worktree_path: "/tmp", branch: "lineage-branch", diff_base: "run-base", cost: 0 });
  expect(result.agent.id).not.toBe(a.id);
  const seen: RunOptions[] = []; mockRuntime(seen, [{ type: "done", ok: true }]);
  const diff = spyOn(worktrees, "worktreeDiff").mockReturnValue("only this run"); mocks.push(diff);
  for await (const _ of runAgent(result.agent.id, config, { triggerPrWatch: async () => ({ kind: "disabled" }) })) {}
  expect(diff.mock.calls[0]![1]).toBe("run-base");
  expect(seen[0]).toMatchObject({ resume: true, fork: true, sessionRef: "latest", cwd: "/tmp" });
  expect(seen[0]!.prompt).toContain("PR");
});

test("runtime argv: Claude forks only when supported; Codex resume ignores fork", () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-fork-")); dirs.push(dir);
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho --fork-session\n"); chmodSync(bin, 0o755);
  const opts: RunOptions = { bin, cwd: dir, prompt: "Next", model: other, resume: true, fork: true, sessionRef: "ref" };
  const cmd = (runtime: object, options: RunOptions) => (runtime as { buildCmd(o: RunOptions): string[] }).buildCmd(options);
  expect(cmd(new ClaudeRuntime(), opts)).toContain("--fork-session");
  expect(cmd(new ClaudeRuntime(), opts)).toContain("ref");
  const old = join(dir, "old"); writeFileSync(old, "#!/bin/sh\necho old\n"); chmodSync(old, 0o755);
  expect(cmd(new ClaudeRuntime(), { ...opts, bin: old })).not.toContain("--fork-session");
  const codex = cmd(new CodexRuntime(), { ...opts, model });
  expect(codex.slice(-3)).toEqual(["resume", "ref", "Next"]);
  expect(codex).toEqual(cmd(new CodexRuntime(), { ...opts, model, fork: false }));
});

test("v13 upgrades existing agents and applies idempotently; reuse config defaults", () => {
  const db = new Database(":memory:");
  try {
    migrate(db);
    db.exec("ALTER TABLE agents DROP COLUMN continues_agent_id; ALTER TABLE agents DROP COLUMN continuation_prompt_ref; ALTER TABLE agents DROP COLUMN continuation_started_at; ALTER TABLE agents DROP COLUMN diff_base; ALTER TABLE sessions DROP COLUMN supervisor_config_version; ALTER TABLE sessions DROP COLUMN pr_watch_config_version; ALTER TABLE agents DROP COLUMN persona; ALTER TABLE agents DROP COLUMN reviews_agent_id; ALTER TABLE agents DROP COLUMN review_ref; ALTER TABLE session_prs DROP COLUMN ready_promoted_at; ALTER TABLE sessions DROP COLUMN pr_fix_enabled; ALTER TABLE sessions DROP COLUMN summary_ref; ALTER TABLE sessions DROP COLUMN summary_at; ALTER TABLE session_prs DROP COLUMN body_ref; DELETE FROM _migrations WHERE version >= 13;");
    migrate(db); migrate(db);
    expect((db.query("PRAGMA table_info(agents)").all() as { name: string }[]).map(c => c.name))
      .toContain("continues_agent_id");
    expect(ConfigSchema.parse({ roles: { agent: "x", supervisor: "x", summary: "x" } }).agentReuse)
      .toEqual({ enabled: true, maxIdleHours: 24 });
  } finally { db.close(); }
});

test("real Git: fast-forward lineage, push its branch to PR, reject dirty/diverged worktrees", async () => {
  const { session, project, config, a, pr } = fixture();
  const root = mkdtempSync(join(tmpdir(), "tack-lineage-git-")); dirs.push(root);
  const repo = join(root, "repo");
  const remote = join(root, "origin.git");
  const peer = join(root, "peer");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(root, "init", "--bare", remote);
  git(root, "init", "-b", "main", repo);
  const identity = (dir: string) => {
    git(dir, "config", "user.name", "Test"); git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "commit.gpgsign", "false");
  };
  identity(repo);
  git(repo, "commit", "--allow-empty", "-m", "Base");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "origin", "HEAD:pr-branch");
  git(root, "clone", "--branch", "pr-branch", remote, peer);
  identity(peer);
  writeFileSync(join(peer, "upstream"), "remote change");
  git(peer, "add", "."); git(peer, "commit", "-m", "Remote change"); git(peer, "push");
  const remoteHead = git(peer, "rev-parse", "HEAD");
  setAgentWorktree(a.id, repo, "main");
  mocks.push(spyOn(detached, "spawnAgentRunner").mockReturnValue(123));
  setSessionPrStatus(pr.id, { state: "open" });
  const result = await spawnPrFixAgent(session, pr, { ...project, path: repo }, config,
    { origin: "supervisor", conflict: false, baseBranch: "main", title: "PR" });
  expect(result.continued).toBe(a.id);
  expect(result.agent.diff_base).toBe(remoteHead);
  expect(git(repo, "rev-parse", "HEAD")).toBe(remoteHead);
  writeFileSync(join(repo, "fix"), "fix");
  git(repo, "add", "."); git(repo, "commit", "-m", "Fix");
  const patch = worktrees.worktreeDiff({ repo, path: repo, branch: "main", base: "HEAD" }, result.agent.diff_base!);
  expect(patch).toContain("fix");
  expect(patch).not.toContain("remote change");
  setAgentStatus(result.agent.id, "done");
  config.prWatch.autoPush = true; config.prWatch.reply = false;
  const { postFix } = await import("../src/prwatch/watch");
  await postFix(getAgent(result.agent.id)!, pr, { ...project, path: repo }, config, () => {});
  expect(getAgent(result.agent.id)!.fix_outcome).toBe("pushed");
  expect(git(remote, "rev-parse", "refs/heads/pr-branch")).toBe(git(repo, "rev-parse", "HEAD"));
  writeFileSync(join(repo, "dirty"), "untracked");
  expect(await worktrees.fastForwardPrWorktree(repo, "pr-branch")).toEqual({ reason: "dirty worktree" });
  rmSync(join(repo, "dirty"));
  git(repo, "commit", "--allow-empty", "-m", "Private local commit");
  git(peer, "pull", "--ff-only");
  git(peer, "commit", "--allow-empty", "-m", "Other remote commit"); git(peer, "push");
  expect(await worktrees.fastForwardPrWorktree(repo, "pr-branch")).toEqual({ reason: "non-fast-forwardable head" });
});

test("archive before a continuation starts still sends its next turn and forks", async () => {
  const { session, config, a } = fixture();
  prepareContinuation(session.id, a.id, "New instruction", config);
  const seen: RunOptions[] = [];
  mockRuntime(seen, [{ type: "session", ref: "child" }, { type: "done", ok: true }]);
  await runAgentToCompletion(a.id, config, { resume: true });
  expect(seen[0]).toMatchObject({ resume: true, fork: true, prompt: "New instruction" });
});

test("continue_agent allows a model switch within the runtime", () => {
  const { session, config, a } = fixture();
  config.models.push({ ...model, key: "alternate", id: "alternate" });
  const result = prepareContinuation(session.id, a.id, "Next", config, "alternate");
  expect(result).toMatchObject({ id: a.id, model: "alternate", runtime: "codex", resume_ref: "conversation" });
});

test("a queued PR continuation reserves the lineage during its remote fetch", async () => {
  const { session, project, config, pr } = fixture();
  let release!: (value: { base: string }) => void;
  mocks.push(spyOn(worktrees, "fastForwardPrWorktree").mockImplementation(() =>
    new Promise(resolve => { release = resolve; })));
  mocks.push(spyOn(detached, "spawnAgentRunner").mockReturnValue(123));
  const opts = { origin: "supervisor", conflict: false, baseBranch: "main", title: "PR" } as const;
  mocks.push(spyOn(prs, "fetchPrBody").mockResolvedValue("body"));
  setSessionPrStatus(pr.id, { state: "open" });
  const first = spawnPrFixAgent(session, pr, project, config, opts);
  await expect(spawnPrFixAgent(session, pr, project, config, opts)).rejects.toThrow("already running");
  release({ base: "base" });
  expect((await first).continued).not.toBeNull();
});

for (const state of ["merged", "closed"]) {
  test(`PR fix refuses a stored ${state} PR without creating an agent`, async () => {
    const { session, project, config, pr } = fixture();
    // The caller's snapshot can predate the status update; trust the row instead.
    setSessionPrStatus(pr.id, { state });
    const launch = spyOn(detached, "spawnAgentRunner").mockReturnValue(123);
    mocks.push(launch);
    await expect(spawnPrFixAgent(session, { ...pr, state: "open" }, project, config, {
      origin: "supervisor", conflict: false, baseBranch: "main", title: "PR",
    })).rejects.toThrow(`PR #1 is ${state}; nothing to fix.`);
    expect(listPrFixAgents(pr.id)).toEqual([]);
    expect(launch).not.toHaveBeenCalled();
  });
}

// ---------------------------------------------------------------------------
// One pr_fix record per PR, requeued for every fix run
// ---------------------------------------------------------------------------

const fixOpts = { origin: "auto", conflict: false, baseBranch: "main", title: "PR" } as const;

/** A PR whose first fix run (a new record continuing the author) finished and was
 * post-fixed with `outcome`, leaving a resumable conversation behind. */
async function firstFix(outcome: "pushed" | "no_changes" | "failed" | "push_rejected" | "stopped" = "pushed") {
  const f = fixture();
  setSessionPrStatus(f.pr.id, { state: "open" });
  const ff = spyOn(worktrees, "fastForwardPrWorktree").mockResolvedValue({ base: "base-1" }); mocks.push(ff);
  const reset = spyOn(worktrees, "resetPrWorktree").mockImplementation(async (_repo, sessionId, agentId) =>
    ({ path: `/worktrees/${agentId}`, branch: `tack/${sessionId}/${agentId}`, base: "fresh-base" })); mocks.push(reset);
  const launch = spyOn(detached, "spawnAgentRunner").mockReturnValue(123); mocks.push(launch);
  const first = await spawnPrFixAgent(f.session, f.pr, f.project, f.config, fixOpts);
  expect(first).toMatchObject({ lineage: "continued", continued: f.a.id });
  setAgentStatus(first.agent.id, outcome === "failed" ? "failed" : outcome === "stopped" ? "stopped" : "done");
  setAgentResumeRef(first.agent.id, "fix-conversation");
  setAgentCost(first.agent.id, 2, "pricing");
  markAgentPostFixed(first.agent.id, outcome, outcome === "pushed" ? "sha-1" : undefined);
  return { ...f, fix: getAgent(first.agent.id)!, ff, reset, launch, pr: listSessionPrs(f.session.id)[0]! };
}
const feedback = (sourceId: string) => ({
  sourceId, kind: "issue_comment" as const, author: "alice", body: `please ${sourceId}`, url: "https://example.com/c", isBot: false,
});

test("later fixes requeue the same pr_fix record and resume its own conversation with a per-run diff", async () => {
  const { session, project, config, fix, ff, launch, pr } = await firstFix();
  ff.mockResolvedValue({ base: "base-2" });
  writePrDescription(session.id, fix.id, "proposed", "stale");
  const second = await spawnPrFixAgent(session, pr, project, config, { ...fixOpts, fresh: [feedback("IC_2")] });
  expect(second).toMatchObject({ requeued: true, lineage: "reused", continued: fix.id, items: 1 });
  expect(readPrDescription(session.id, fix.id, "proposed")).toBe("");
  expect(second.fallbackReason).toBeUndefined();
  expect(prFixLineageLabel(second)).toBe(`requeued ${fix.id}, resuming its own conversation`);
  expect(listPrFixAgents(pr.id).map(a => a.id)).toEqual([fix.id]);
  expect(second.agent).toMatchObject({
    id: fix.id, status: "pending", post_fixed_at: null, fix_outcome: null, fix_pushed_sha: null,
    fix_origin: "auto", diff_base: "base-2", finished_at: null, continuation_started_at: null,
    error: null, resume_ref: "fix-conversation", cost: 2, model: "test",
  });
  expect(readArtifact(second.agent.continuation_prompt_ref)).toContain("IC_2");
  expect(listAgentPrFeedback(fix.id).map(f => f.source_id)).toEqual(["IC_2"]);
  expect(launch).toHaveBeenLastCalledWith(session.id, fix.id, expect.anything());
  expect(prFixBusy(pr.id)).toBe(true);

  const seen: RunOptions[] = []; mockRuntime(seen, [
    { type: "session", ref: "fix-conversation-2" }, { type: "cost", usd: 1, source: "pricing" }, { type: "done", ok: true },
  ]);
  const diff = spyOn(worktrees, "worktreeDiff").mockReturnValue("only run 2"); mocks.push(diff);
  let nudged = false;
  for await (const _ of runAgent(fix.id, config, { triggerPrWatch: () => { nudged = true; return new Promise(() => {}); } })) {}
  expect(nudged).toBe(true);
  expect(seen[0]).toMatchObject({ resume: true, fork: true, sessionRef: "fix-conversation", cwd: "/tmp" });
  expect(seen[0]!.prompt).toContain("IC_2");
  expect(diff.mock.calls[0]![1]).toBe("base-2");
  expect(getAgent(fix.id)).toMatchObject({ status: "done", cost: 3, resume_ref: "fix-conversation-2", diff_base: "base-2" });
  expect(readArtifact(join(fix.prompt_ref!, "..", "transcript.md"))).toContain("resumed");

  // Post-fix touches only this run's item and finishes this run's history entry.
  config.prWatch.reply = false;
  const { postFix } = await import("../src/prwatch/watch");
  await postFix({ ...getAgent(fix.id)!, worktree_path: null }, pr, project, config, () => {});
  expect(listPrFixRuns(fix.id).map(r => r.outcome)).toEqual(["pushed", "no_changes"]);
  expect(listPrFixRuns(fix.id)[0]!.pushed_sha).toBe("sha-1");

  // And a third run reuses it again, resuming the latest conversation.
  ff.mockResolvedValue({ base: "base-3" });
  const third = await spawnPrFixAgent(session, pr, project, config, { ...fixOpts, origin: "supervisor" });
  expect(third).toMatchObject({ lineage: "reused", agent: { id: fix.id, resume_ref: "fix-conversation-2", diff_base: "base-3", fix_origin: "supervisor" } });
  expect(listPrFixAgents(pr.id)).toHaveLength(1);
  expect(listPrFixRuns(fix.id).map(r => r.origin)).toEqual(["auto", "auto", "supervisor"]);
  expect(listPrFixRuns(fix.id).map(r => r.lineage)).toEqual(["continued", "reused", "reused"]);
});

for (const outcome of ["failed", "push_rejected", "stopped"] as const) {
  test(`a fix record whose last run ended ${outcome} is requeued (same id, new run) and continues the author's conversation`, async () => {
    const { session, project, config, fix, a, pr } = await firstFix(outcome);
    const result = await spawnPrFixAgent(session, pr, project, config, fixOpts);
    expect(result).toMatchObject({ requeued: true, lineage: "continued", continued: a.id, reuseFallbackReason: `previous fix ${outcome}` });
    expect(result.agent).toMatchObject({
      id: fix.id, status: "pending", continues_agent_id: a.id, resume_ref: "conversation", worktree_path: "/tmp",
      branch: "tack/test", diff_base: "base-1", continuation_started_at: null, fix_outcome: null, error: null, cost: 2,
    });
    expect(listPrFixAgents(pr.id).map(r => r.id)).toEqual([fix.id]);
    expect(listPrFixRuns(fix.id).map(r => [r.outcome, r.lineage])).toEqual([[outcome, "continued"], [null, "continued"]]);
    expect(prFixLineageLabel(result)).toBe(`requeued ${fix.id}, continuing ${a.id} (not reused: previous fix ${outcome})`);
  });

  test(`a fix record whose last run ended ${outcome} with no usable lineage head is requeued with a fresh conversation`, async () => {
    const { session, project, config, fix, a, pr, reset } = await firstFix(outcome);
    setAgentStatus(a.id, "failed");
    const result = await spawnPrFixAgent(session, pr, project, config, fixOpts);
    expect(result).toMatchObject({ requeued: true, lineage: "fresh", continued: null, fallbackReason: "head is not done" });
    expect(reset).toHaveBeenCalledWith(project.path, session.id, fix.id, "pr-branch", listPrFixRuns(fix.id)[1]!.id);
    expect(result.agent).toMatchObject({
      id: fix.id, resume_ref: null, continues_agent_id: null, continuation_started_at: null,
      worktree_path: `/worktrees/${fix.id}`, branch: `tack/${session.id}/${fix.id}`, diff_base: "fresh-base",
    });
    expect(listPrFixAgents(pr.id)).toHaveLength(1);
    expect(listPrFixRuns(fix.id).at(-1)).toMatchObject({ lineage: "fresh", runtime: "codex", model: "test" });
  });
}

for (const reason of ["idle window exceeded", "fresh requested", "reuse disabled"] as const) {
  test(`a usable fix record that can't resume its conversation (${reason}) is requeued fresh, not as a new record`, async () => {
    const { session, project, config, fix, pr } = await firstFix();
    if (reason === "idle window exceeded") getDb().run("UPDATE agents SET finished_at = '2000-01-01T00:00:00Z' WHERE id = ?", [fix.id]);
    if (reason === "reuse disabled") config.agentReuse.enabled = false;
    const result = await spawnPrFixAgent(session, pr, project, config, { ...fixOpts, forceFresh: reason === "fresh requested" });
    expect(result).toMatchObject({ requeued: true, lineage: "fresh", continued: null, fallbackReason: reason, reuseFallbackReason: reason });
    expect(result.agent.id).toBe(fix.id);
    expect(listPrFixAgents(pr.id).map(r => r.id)).toEqual([fix.id]);
    expect(listPrFixRuns(fix.id)).toHaveLength(2);
    expect(prFixLineageLabel(result)).toBe(`requeued ${fix.id}, fresh conversation: ${reason} (not reused: ${reason})`);
  });
}

test("switching a requeued fix record from codex to claude updates its runtime/model and starts a brand-new conversation", async () => {
  const { session, project, config, fix, pr, reset } = await firstFix();
  reset.mockResolvedValue({ path: "/tmp", branch: "tack/fresh", base: "fresh-base" });
  const result = await spawnPrFixAgent(session, pr, project, config, { ...fixOpts, model: other });
  expect(result).toMatchObject({ lineage: "fresh", reuseFallbackReason: "runtime mismatch", fallbackReason: "runtime mismatch" });
  expect(getAgent(fix.id)).toMatchObject({ runtime: "claude", model: "other", resume_ref: null, continues_agent_id: null });
  expect(listPrFixRuns(fix.id).at(-1)).toMatchObject({ runtime: "claude", model: "other", lineage: "fresh" });

  const seen: RunOptions[] = [];
  mocks.push(spyOn(resolution, "resolveRuntime").mockReturnValue({ kind: "claude", bin: "claude", version: "test", policy: "off", satisfied: true }));
  mocks.push(spyOn(worktrees, "existingWorktree").mockReturnValue({ repo: "/tmp", path: "/tmp", branch: "b", base: "x" }));
  mocks.push(spyOn(worktrees, "worktreeDiff").mockReturnValue(""));
  mocks.push(spyOn(ClaudeRuntime.prototype, "run").mockImplementation(async function* (opts: RunOptions) {
    seen.push(opts);
    yield { type: "session", ref: "brand-new" } as AgentEvent;
    yield { type: "done", ok: true } as AgentEvent;
  }));
  for await (const _ of runAgent(fix.id, config, { triggerPrWatch: async () => ({ kind: "disabled" }) })) {}
  expect(seen[0]).toMatchObject({ resume: false, fork: false });
  expect(seen[0]!.sessionRef).not.toBe("fix-conversation");
  expect(seen[0]!.prompt).toContain("PR");
  expect(getAgent(fix.id)!.resume_ref).toBe("brand-new");
});

test("a reuse whose fast-forward fails starts fresh on the same record without refetching that head", async () => {
  const { session, project, config, fix, ff, pr } = await firstFix();
  const earlier = insertPrFeedback({ sessionPrId: pr.id, sourceId: "IC_1", sourceKind: "issue_comment" });
  assignPrFeedback([earlier.id], fix.id); markPrFeedbackHandled(earlier.id, { replyUrl: "https://example.com/r" });
  let release!: (v: { reason: string }) => void;
  ff.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  mocks.push(spyOn(prs, "fetchPrBody").mockResolvedValue("body"));
  const pending = spawnPrFixAgent(session, pr, project, config, { ...fixOpts, fresh: [feedback("IC_2")] });
  // The claim happens before the worktree fetch: the record is busy, and a racer is refused.
  await Promise.resolve();
  expect(getAgent(fix.id)).toMatchObject({ status: "pending", pid: process.pid });
  await expect(spawnPrFixAgent(session, pr, project, config, fixOpts)).rejects.toThrow("already running");
  release({ reason: "non-fast-forwardable head" });
  const result = await pending;
  expect(ff).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({
    requeued: true, lineage: "fresh", continued: null, fallbackReason: "non-fast-forwardable head",
    reuseFallbackReason: "non-fast-forwardable head", items: 1, agent: { id: fix.id, diff_base: "fresh-base" },
  });
  expect(listPrFixAgents(pr.id)).toHaveLength(1);
  expect(listAgentPrFeedback(fix.id).map(f => f.source_id)).toEqual(["IC_1", "IC_2"]);
  expect(readPrDescription(session.id, fix.id, "base")).toBe("body");
});

test("a fresh run whose worktree reset fails restores the record exactly, deletes the run and throws", async () => {
  const { session, project, config, fix, a, pr, reset, launch } = await firstFix("failed");
  setAgentStatus(a.id, "failed");
  const before = getAgent(fix.id)!;
  reset.mockResolvedValue({ reason: "remote head fetch failed" });
  await expect(spawnPrFixAgent(session, pr, project, config, { ...fixOpts, fresh: [feedback("IC_2")] }))
    .rejects.toThrow("remote head fetch failed");
  expect(getAgent(fix.id)).toEqual(before);
  expect(listPrFixRuns(fix.id)).toHaveLength(1);
  expect(listPrFixAgents(pr.id)).toHaveLength(1);
  expect(listUnassignedPrFeedback(pr.id).map(f => f.source_id)).toEqual(["IC_2"]);
  expect(launch).toHaveBeenCalledTimes(1);
});

test("a continued run that fails to launch restores the record's conversation columns exactly", async () => {
  const { session, project, config, fix, pr, launch } = await firstFix("push_rejected");
  getDb().run("UPDATE agents SET continuation_started_at = '2026-01-01T00:00:00Z' WHERE id = ?", [fix.id]);
  const before = getAgent(fix.id)!;
  launch.mockImplementation(() => { throw new Error("spawn failed"); });
  await expect(spawnPrFixAgent(session, pr, project, config, { ...fixOpts, model: { ...model, key: "alternate" } }))
    .rejects.toThrow("spawn failed");
  expect(getAgent(fix.id)).toEqual(before);
  expect(listPrFixRuns(fix.id)).toHaveLength(1);
});

test("post-fix copies the agent's error into the run it finishes", async () => {
  const { session, project, config, fix, pr } = await firstFix();
  expect(listPrFixRuns(fix.id)[0]).toMatchObject({ runtime: "codex", model: "test", lineage: "continued", error: null });
  await spawnPrFixAgent(session, pr, project, config, fixOpts);
  setAgentStatus(fix.id, "failed");
  setAgentError(fix.id, "runtime crashed");
  markAgentPostFixed(fix.id, "failed");
  expect(listPrFixRuns(fix.id).map(r => [r.lineage, r.outcome, r.error])).toEqual([
    ["continued", "pushed", null], ["reused", "failed", "runtime crashed"],
  ]);
});

test("a reused row that fails to launch is restored too", async () => {
  const { session, project, config, fix, launch, pr } = await firstFix();
  const before = getAgent(fix.id)!;
  launch.mockImplementation(() => { throw new Error("spawn failed"); });
  await expect(spawnPrFixAgent(session, pr, project, config, { ...fixOpts, fresh: [feedback("IC_2")] })).rejects.toThrow("spawn failed");
  expect(getAgent(fix.id)).toEqual(before);
  expect(listPrFixRuns(fix.id)).toHaveLength(1);
  expect(listUnassignedPrFeedback(pr.id).map(f => f.source_id)).toEqual(["IC_2"]);
});

test("failed reuse launch rebaselines referenced reopened feedback", async () => {
  const { session, project, config, fix, launch, pr } = await firstFix();
  insertBaselinePrFeedback({ sessionPrId: pr.id, sourceId: "123", sourceKind: "issue_comment", author: "alice", url: "https://example.com/123" });
  launch.mockImplementation(() => { throw new Error("spawn failed"); });
  await expect(spawnPrFixAgent(session, pr, project, config, { ...fixOpts, reopen: ["123"] })).rejects.toThrow("spawn failed");
  const row = listPrFeedback(pr.id).find(f => f.source_id === "123")!;
  expect(row.decision).toBe("not_applicable");
  expect(row.handled_at).toBe(row.baselined_at);
  expect(row.fix_agent_id).toBeNull();
  expect(listAgentPrFeedback(fix.id).map(f => f.source_id)).not.toContain("123");
});

for (const path of ["new", "requeued"] as const) {
  test(`a failed ${path} launch restores reopened handled feedback exactly`, async () => {
    const f = path === "requeued" ? await firstFix() : (() => {
      const base = fixture();
      setSessionPrStatus(base.pr.id, { state: "open" });
      mocks.push(spyOn(prs, "fetchPrBody").mockResolvedValue(""));
      mocks.push(spyOn(worktrees, "fastForwardPrWorktree").mockResolvedValue({ base: "head" }));
      return { ...base, pr: listSessionPrs(base.session.id)[0]!, launch: spyOn(detached, "spawnAgentRunner") };
    })();
    if (path === "new") mocks.push(f.launch);
    const decisions = ["fixed", "declined", "not_applicable", "failed", "blocked"] as const;
    for (const decision of decisions) {
      const row = insertPrFeedback({ sessionPrId: f.pr.id, sourceId: `handled-${decision}`, sourceKind: "review_thread" });
      recordPrFeedbackDecision(row.id, "declined", writePrFeedbackArtifact(f.session.id, f.pr.id, row.source_id, "reply", "earlier"));
      markPrFeedbackHandled(row.id, { decision, replyUrl: `https://example.com/reply-${decision}` });
    }
    const before = listPrFeedback(f.pr.id).filter(r => r.source_id.startsWith("handled-"));
    f.launch.mockImplementation(() => { throw new Error("spawn failed"); });
    await expect(spawnPrFixAgent(f.session, f.pr, f.project, f.config,
      { ...fixOpts, origin: "supervisor", reopen: before.map(r => r.source_id) })).rejects.toThrow("spawn failed");
    expect(listPrFeedback(f.pr.id).filter(r => r.source_id.startsWith("handled-"))).toEqual(before);
  });
}

test("automatic runs never reopen handled feedback", async () => {
  const { session, project, config, pr } = await firstFix();
  const row = insertPrFeedback({ sessionPrId: pr.id, sourceId: "done", sourceKind: "review_thread" });
  markPrFeedbackHandled(row.id, { decision: "fixed" });
  const result = await spawnPrFixAgent(session, pr, project, config, { ...fixOpts, reopen: ["done"] });
  expect(result.reopenedExisting).toBe(0);
  expect(listPrFeedback(pr.id).find(f => f.id === row.id)).toMatchObject({ decision: "fixed", handled_at: expect.any(String) });
});

test("check_prs lists each fix agent's run history", async () => {
  const { session, project, config, fix, pr } = await firstFix();
  await spawnPrFixAgent(session, pr, project, config, fixOpts);
  const blocked = insertPrFeedback({ sessionPrId: pr.id, sourceId: "blocked-review", sourceKind: "review_thread", url: "https://example.com/comment", bodyRef: "body" });
  recordPrFeedbackDecision(blocked.id, "blocked", writePrFeedbackArtifact(session.id, pr.id, blocked.source_id, "reply", "install failed"));
  markPrFeedbackHandled(blocked.id);
  mocks.push(spyOn(configLoad, "loadConfig").mockResolvedValue(config));
  mocks.push(spyOn(McpServer.prototype, "connect").mockResolvedValue());
  const register = spyOn(McpServer.prototype, "registerTool"); mocks.push(register);
  await runSupervisorServer(session.id);
  const handler = register.mock.calls.find(c => c[0] === "check_prs")![2] as unknown as
    (args: { refresh: boolean }) => Promise<{ content: Array<{ text: string }> }>;
  const out = JSON.parse((await handler({ refresh: false })).content[0]!.text);
  expect(out.prs[0].blocked).toEqual([{ sourceId: "blocked-review", kind: "review_thread", url: "https://example.com/comment", reason: "install failed" }]);
  expect(out.prs[0].handledFeedback.some((f: { sourceId: string }) => f.sourceId === "blocked-review")).toBe(true);
  expect(out.prs[0].fixAgents).toHaveLength(1);
  expect(out.prs[0].fixAgents[0]).toMatchObject({
    id: fix.id, status: "pending",
    runs: { count: 2, recent: [
      { origin: "auto", outcome: "pushed", pushedSha: "sha-1", runtime: "codex", model: "test", lineage: "continued", error: null },
      { origin: "auto", outcome: null, finishedAt: null, runtime: "codex", model: "test", lineage: "reused", error: null },
    ] },
  });
});

test("real Git: a fresh run resets only the record's own worktree to the PR head, backing up HEAD and dirty work first", async () => {
  const { session, project, config, a, pr } = fixture();
  const root = mkdtempSync(join(tmpdir(), "tack-fresh-git-")); dirs.push(root);
  const repo = join(root, "repo");
  const remote = join(root, "origin.git");
  const peer = join(root, "peer");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const identity = (dir: string) => {
    git(dir, "config", "user.name", "Test"); git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "commit.gpgsign", "false");
  };
  git(root, "init", "--bare", remote);
  git(root, "init", "-b", "main", repo);
  identity(repo);
  git(repo, "commit", "--allow-empty", "-m", "Base");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "origin", "HEAD:pr-branch");
  git(root, "clone", "--branch", "pr-branch", remote, peer);
  identity(peer);
  const pushRemote = (name: string) => {
    writeFileSync(join(peer, name), name); git(peer, "add", "."); git(peer, "commit", "-m", name); git(peer, "push");
    return git(peer, "rev-parse", "HEAD");
  };
  mocks.push(spyOn(detached, "spawnAgentRunner").mockReturnValue(123));
  setSessionPrStatus(pr.id, { state: "open" });
  const proj = { ...project, path: repo };
  const opts = { origin: "supervisor", conflict: false, baseBranch: "main", title: "PR" } as const;
  const finishFailed = (id: string) => { setAgentStatus(id, "failed"); markAgentPostFixed(id, "failed"); };

  // The author's worktree is the lineage head's; its first fix continues it there.
  setAgentWorktree(a.id, repo, "main");
  const first = await spawnPrFixAgent(session, pr, proj, config, opts);
  expect(first).toMatchObject({ lineage: "continued", agent: { worktree_path: repo } });
  finishFailed(first.agent.id);
  getDb().run("UPDATE agents SET finished_at = '2000-01-01T00:00:00Z' WHERE id = ?", [a.id]);
  writeFileSync(join(repo, "author-wip"), "the author's uncommitted work");
  const authorHead = git(repo, "rev-parse", "HEAD");

  // Fresh, with no directory yet: the record gets its own worktree; the head's is untouched.
  const head1 = pushRemote("one");
  const second = await spawnPrFixAgent(session, pr, proj, config, opts);
  const own = join(worktrees.sessionWorktreesRoot(session.id), first.agent.id);
  expect(second).toMatchObject({ lineage: "fresh", fallbackReason: "idle window exceeded",
    agent: { id: first.agent.id, worktree_path: own, branch: `tack/${session.id}/${first.agent.id}`, diff_base: head1, resume_ref: null } });
  expect(git(repo, "rev-parse", "HEAD")).toBe(authorHead);
  expect(git(repo, "status", "--porcelain")).toContain("author-wip");
  expect(git(own, "rev-parse", "HEAD")).toBe(head1);
  expect(git(repo, "rev-parse", worktrees.baseRef(`tack/${session.id}/${first.agent.id}`))).toBe(head1);

  // Fresh over an existing, dirty worktree: HEAD and the dirty tree are saved first.
  writeFileSync(join(own, "committed"), "c"); git(own, "add", "."); git(own, "commit", "-m", "Private commit");
  const privateHead = git(own, "rev-parse", "HEAD");
  writeFileSync(join(own, "one"), "edited"); writeFileSync(join(own, "untracked"), "u");
  finishFailed(first.agent.id);
  const head2 = pushRemote("two");
  const third = await spawnPrFixAgent(session, pr, proj, config, opts);
  const runId = listPrFixRuns(first.agent.id).at(-1)!.id;
  const backup = worktrees.prFixBackupRef(first.agent.id, runId);
  expect(third).toMatchObject({ lineage: "fresh", agent: { worktree_path: own, diff_base: head2 } });
  expect(git(repo, "rev-parse", backup)).toBe(privateHead);
  expect(git(repo, "show", `${backup}-wip:untracked`)).toBe("u");
  expect(git(repo, "show", `${backup}-wip:one`)).toBe("edited");
  expect(git(own, "rev-parse", "HEAD")).toBe(head2);
  expect(git(own, "status", "--porcelain")).toBe("");

  // Branch left behind without its directory: recreated at the PR head, old tip backed up.
  finishFailed(first.agent.id);
  rmSync(own, { recursive: true, force: true });
  const fourth = await spawnPrFixAgent(session, pr, proj, config, opts);
  expect(fourth).toMatchObject({ lineage: "fresh", agent: { worktree_path: own, diff_base: head2 } });
  expect(git(own, "rev-parse", "HEAD")).toBe(head2);
  expect(git(repo, "rev-parse", worktrees.prFixBackupRef(first.agent.id, listPrFixRuns(first.agent.id).at(-1)!.id))).toBe(head2);
  expect(listPrFixAgents(pr.id).map(r => r.id)).toEqual([first.agent.id]);
  expect(git(repo, "rev-parse", "HEAD")).toBe(authorHead);
}, 30_000);

test("continue_agent accepts a delegated flag but refuses a pending flag", () => {
  const { session, config, a } = fixture();
  setAgentStatus(a.id, "flagged");
  const flag = createRunFlag({ sessionId: session.id, agentId: a.id, reason: "Fix it", severity: "high" });
  expect(() => prepareContinuation(session.id, a.id, "Correct it", config)).toThrow("human sends the flag");
  resolveRunFlag(flag.id, "delegated");
  expect(prepareContinuation(session.id, a.id, "Correct it", config).status).toBe("pending");
});
