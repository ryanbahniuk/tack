import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema, type Model, type TackConfig } from "../src/config/schema";
import {
  approveSessionPlan, createAgent, createSession, deleteSession, getAgent, getSession, listAgents, listInterruptedAgents,
  listSessionPrs, listSessions, listPrFixAgents, markAgentInterrupted, releasePrimaryLock, setAgentWorktree, setSessionStatus, upsertSessionPr, type AgentRow, type SessionPrRow,
} from "../src/db";
import {
  createManualWorkspace, discardManualWorkspace, manualProjectCandidates, manualWorkspaceDiff, manualWorkspaceRisk, openManualPrimary, resolveManualProject,
} from "../src/session/manual";
import { resolveShellTarget, shellBanner, shellEnv, shellExitNotice, shellPickerOptions } from "../src/session/shell";
import { resolveEditTarget, worktreeEditSummary } from "../src/session/edit";
import { sessionFileCollisions } from "../src/supervisor/conflicts";
import { prepareContinuation } from "../src/agent/continue";
import { runAgent } from "../src/agent/execute";
import { runAgentToCompletion, spawnAgentRunner } from "../src/agent/detached";
import { sessionUnread } from "../src/cli/liveness";
import { prContinuationDecision, prLineageHead } from "../src/prwatch/watch";
import { changedFiles, createWorktree, syncSnapshot } from "../src/worktree/worktree";
import { formatPruneReport, pruneProject } from "../src/worktree/prune";
import { deleteSession as deleteSessionFully } from "../src/session/lifecycle";
import * as tmux from "../src/session/tmux";
import * as worktrees from "../src/worktree/worktree";
import * as tmux from "../src/session/tmux";
import * as configLoad from "../src/config/load";
import * as prs from "../src/projects/prs";
import * as watch from "../src/prwatch/watch";
import * as detached from "../src/agent/detached";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runSupervisorServer } from "../src/mcp/supervisor-server";
import { editorCommand } from "../src/util/editor";

const projects = (...names: string[]) => names;
const onProject = (project_name: string) => ({ project_name });

describe("manual project resolution", () => {
  test("candidates list the session's projects first, then the rest of the config", () => {
    expect(manualProjectCandidates(projects("a", "b", "c"), [onProject("c"), onProject("c"), onProject("gone")]))
      .toEqual(["c", "a", "b"]);
  });
  test("an explicit project must be configured", () => {
    expect(resolveManualProject(projects("a", "b"), [], "b")).toEqual({ ok: true, project: "b" });
    expect(resolveManualProject(projects("a", "b"), [], "zzz"))
      .toMatchObject({ ok: false, message: 'Unknown project "zzz".', candidates: ["a", "b"] });
  });
  test("omitted resolves to the only configured project", () => {
    expect(resolveManualProject(projects("solo"), [onProject("other")], undefined)).toEqual({ ok: true, project: "solo" });
  });
  test("omitted resolves to the session's only project", () => {
    expect(resolveManualProject(projects("a", "b"), [onProject("b"), onProject("b")], undefined))
      .toEqual({ ok: true, project: "b" });
  });
  test("ambiguous or empty configs list candidates", () => {
    expect(resolveManualProject(projects("a", "b"), [], undefined))
      .toMatchObject({ ok: false, candidates: ["a", "b"] });
    expect(resolveManualProject(projects("a", "b", "c"), [onProject("a"), onProject("c")], undefined))
      .toMatchObject({ ok: false, candidates: ["a", "c", "b"] });
    expect(resolveManualProject([], [], undefined)).toMatchObject({ ok: false, message: "No projects are configured." });
  });
});

// --- git fixtures: a real repo with an origin, so createWorktree behaves as in use.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "tack-manual-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
function git(args: string[], cwd: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}
let n = 0;
function repoFixture(): string {
  const dir = join(scratch, `case-${++n}`);
  mkdirSync(dir);
  const origin = join(dir, "origin.git");
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], dir);
  const repo = join(dir, "project");
  git(["clone", "--quiet", origin, repo], dir);
  for (const [k, v] of [["user.name", "Tack Test"], ["user.email", "tack@example.invalid"], ["commit.gpgsign", "false"], ["core.hooksPath", "/dev/null"]])
    git(["config", k!, v!], repo);
  writeFileSync(join(repo, "shared.txt"), "initial\n");
  git(["add", "."], repo);
  git(["commit", "--quiet", "-m", "initial"], repo);
  git(["push", "--quiet", "origin", "main"], repo);
  git(["remote", "set-head", "origin", "main"], repo);
  return repo;
}

const model: Model = { key: "test", id: "test", name: "Test", runtime: "codex", provider: "test", version: "1" };
const sessions: string[] = [];
afterEach(() => { for (const id of sessions.splice(0)) deleteSession(id); });
function sessionFixture() {
  const repo = repoFixture();
  const session = createSession({});
  sessions.push(session.id);
  approveSessionPlan(session.id);
  const config = ConfigSchema.parse({
    models: [model], projects: [{ name: "app", path: repo, description: "Test" }],
    roles: { agent: "test", supervisor: "test", summary: "test" },
    personas: [{ name: "strict", description: "Find bugs", model: ["test"], runtime: "codex", permissions: {} }, { name: "builder", description: "Build", model: ["test"], runtime: "codex", permissions: {} }],
  }) as unknown as TackConfig;
  return { repo, session, config };
}

const mocks: Array<{ mockRestore(): void }> = [];
afterEach(() => { for (const m of mocks.splice(0).reverse()) m.mockRestore(); });

/** Captures the supervisor server's registered tool handlers (same harness as
 * test/personas.test.ts), with the push/gh and watcher side effects stubbed. */
async function supervisorTools(sessionId: string, config: TackConfig) {
  mocks.push(spyOn(configLoad, "loadConfig").mockResolvedValue(config));
  mocks.push(spyOn(McpServer.prototype, "connect").mockResolvedValue());
  mocks.push(spyOn(worktrees, "syncBranchWithBase").mockResolvedValue({ status: "up_to_date", base: "main", fetched: true }));
  mocks.push(spyOn(watch, "spawnPrWatcher").mockReturnValue(null));
  mocks.push(spyOn(detached, "spawnAgentRunner").mockReturnValue(123));
  const open = spyOn(prs, "openSessionPr").mockResolvedValue({ url: `https://github.com/acme/app/pull/${sessionId}`, number: 9, headBranch: "pr" });
  mocks.push(open);
  const register = spyOn(McpServer.prototype, "registerTool"); mocks.push(register);
  await runSupervisorServer(sessionId);
  const handlers = new Map(register.mock.calls.map(c => [c[0], c[2]]));
  const call = async (name: string, args = {}) => {
    const handler = handlers.get(name) as unknown as (args: unknown) => Promise<{ content: { text: string }[] }>;
    return JSON.parse((await handler(args)).content[0]!.text);
  };
  return { call, open };
}

describe("PR-linked manual workspaces", () => {
  function fixture() {
    const f = sessionFixture();
    git(["push", "origin", "main:refs/heads/feature"], f.repo);
    upsertSessionPr({ sessionId: f.session.id, projectName: "app", number: 123, url: "https://example.com/pull/123", state: "open", headBranch: "feature" });
    return { ...f, pr: listSessionPrs(f.session.id)[0]! };
  }
  test("manual primary selects a PR and refuses a second holder or discard", () => {
    const { repo, session, config, pr } = fixture();
    const a = openManualPrimary(config, session.id, "app", pr);
    expect(a.session_pr_id).toBe(pr.id);
    expect(a.worktree_path).toContain(`/primary/app`);
    expect(git(["rev-parse", "HEAD"], a.worktree_path!)).toBe(git(["rev-parse", "origin/feature"], repo));
    expect(() => openManualPrimary(config, session.id, "app")).toThrow(a.id);
    expect(discardManualWorkspace(config, session.id, a.id, { force: true })).toMatchObject({ ok: false, message: expect.stringContaining("primary") });
    releasePrimaryLock(session.id, "app", a.id);
    const b = openManualPrimary(config, session.id, "app");
    expect(b.worktree_path).toBe(a.worktree_path);
    releasePrimaryLock(session.id, "app", b.id);
  });
  test("tracks and pushes to the PR branch, and reuses the workspace", () => {
    const { repo, session, config, pr } = fixture();
    const a = createManualWorkspace(config, session.id, "app", pr);
    expect(createManualWorkspace(config, session.id, "app", pr).id).toBe(a.id);
    expect(git(["branch", "--show-current"], a.worktree_path!)).toBe("feature");
    expect(git(["rev-parse", "--abbrev-ref", "@{upstream}"], a.worktree_path!)).toBe("origin/feature");
    writeFileSync(join(a.worktree_path!, "shared.txt"), "edit\n");
    git(["commit", "-am", "edit"], a.worktree_path!);
    git(["push"], a.worktree_path!);
    expect(git(["rev-parse", "HEAD"], a.worktree_path!)).toBe(git(["rev-parse", "origin/feature"], repo));
    const summary = worktreeEditSummary(a, [pr], a.worktree_path!).join("\n");
    expect(summary).toContain("tracks PR #123");
    expect(summary).toContain("Ahead 0, behind 0");
    expect(summary).toContain("git push");
    expect(summary).not.toContain("open a PR");
    expect(listPrFixAgents(pr.id)).toEqual([]);
    expect(prLineageHead(pr)).toBeNull();
  });
  test("recreates a stale branch with no unpushed commits", () => {
    const { session, config, pr } = fixture();
    const a = createManualWorkspace(config, session.id, "app", pr);
    rmSync(a.worktree_path!, { recursive: true, force: true });
    const replacement = createManualWorkspace(config, session.id, "app", pr);
    expect(replacement.id).not.toBe(a.id);
    expect(git(["rev-parse", "--abbrev-ref", "@{upstream}"], replacement.worktree_path!)).toBe("origin/feature");
  });
  test("refuses a stale branch with unpushed commits", () => {
    const { session, config, pr } = fixture();
    const a = createManualWorkspace(config, session.id, "app", pr);
    writeFileSync(join(a.worktree_path!, "shared.txt"), "private\n");
    git(["commit", "-am", "private"], a.worktree_path!);
    rmSync(a.worktree_path!, { recursive: true, force: true });
    expect(() => createManualWorkspace(config, session.id, "app", pr)).toThrow("unpushed commits");
  });
  test("open_pr refuses the linked row", async () => {
    const { session, config, pr } = fixture();
    const a = createManualWorkspace(config, session.id, "app", pr);
    const { call } = await supervisorTools(session.id, config);
    await expect(call("open_pr", { agentId: a.id, title: "x", body: "x" })).rejects.toThrow("linked to PR #123");
  });
});

describe("supervisor tools on manual workspaces", () => {
  test("open_pr refuses a manual workspace with no changes", async () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    const { call, open } = await supervisorTools(session.id, config);
    await expect(call("open_pr", { agentId: m.id, title: "Nothing", body: "x" })).rejects.toThrow("made no changes");
    expect(open).not.toHaveBeenCalled();
    expect(getAgent(m.id)!.diff_ref).toBeNull();
  });

  test("open_pr commits tracked and untracked edits and saves the diff", async () => {
    const { repo, session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    writeFileSync(join(m.worktree_path!, "shared.txt"), "human edit\n");
    writeFileSync(join(m.worktree_path!, "new.txt"), "brand new\n");
    const { call, open } = await supervisorTools(session.id, config);
    expect(await call("open_pr", { agentId: m.id, title: "Hand edits", body: "x" }))
      .toMatchObject({ ok: true, number: 9 });
    expect(open.mock.calls[0]![0]).toMatchObject({ localBranch: m.branch, repoPath: repo, body: "x" });
    await call("open_pr", { agentId: m.id, title: "Hand edits", body: "x", skipReview: "ignored" });
    expect(open.mock.calls[1]![0].body).toBe("x");
    expect(git(["status", "--porcelain"], m.worktree_path!)).toBe("");
    expect(git(["show", "--name-only", "--format=%s", "HEAD"], m.worktree_path!).split("\n"))
      .toEqual(["Hand edits", "", "new.txt", "shared.txt"]);
    const diff = readFileSync(getAgent(m.id)!.diff_ref!, "utf8");
    expect(diff).toContain("+human edit");
    expect(diff).toContain("+brand new");
    expect(listSessionPrs(session.id)[0]).toMatchObject({ agent_id: m.id, number: 9 });
  });

  test("read_agent_output returns the live diff, untracked files included", async () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    const { call } = await supervisorTools(session.id, config);
    expect(await call("read_agent_output", { agentId: m.id })).toMatchObject({ kind: "manual", diffPreview: "(no diff)" });
    writeFileSync(join(m.worktree_path!, "shared.txt"), "human edit\n");
    writeFileSync(join(m.worktree_path!, "new.txt"), "new\n");
    const out = await call("read_agent_output", { agentId: m.id });
    expect(out.output).toContain("only if the human asks");
    expect(out.diffPreview).toContain("+human edit");
    expect(out.diffPreview).toContain("#   new.txt");
  });

  test("review_agent refuses a manual workspace", async () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    const { call } = await supervisorTools(session.id, config);
    await expect(call("review_agent", { agentId: m.id, persona: "strict" })).rejects.toThrow("manual-workspace rows cannot");
  });
});

test("changedFiles counts untracked files, so a same-named new file collides", () => {
  const { repo, session, config } = sessionFixture();
  const a = createWorktree(repo, session.id, "agt_untracked_a");
  const b = createWorktree(repo, session.id, "agt_untracked_b");
  for (const wt of [a, b]) writeFileSync(join(wt.path, "fresh.txt"), wt.path);
  expect(changedFiles(repo, a.branch, a.path)).toEqual(["fresh.txt"]);
  const row = (id: string, wt: typeof a): AgentRow =>
    ({ ...createAgent({ sessionId: session.id, projectName: "app" }), id, status: "done", worktree_path: wt.path, branch: wt.branch });
  expect(sessionFileCollisions([row("agt_untracked_a", a), row("agt_untracked_b", b)], config))
    .toEqual([{ project: "app", file: "fresh.txt", agents: ["agt_untracked_a", "agt_untracked_b"] }]);
});

describe("createManualWorkspace", () => {
  test("creates a done, runtime-less row on its own tack/<session>/<id> worktree", () => {
    const { repo, session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    expect(m).toMatchObject({
      workspace_type: "manual", persona: null, status: "done", runtime: null, model: null, pid: null, resume_ref: null,
      prompt_ref: null, output_ref: null, cost: 0, finished_at: null, project_name: "app",
      branch: `tack/${session.id}/${m.id}`,
    });
    expect(existsSync(m.worktree_path!)).toBe(true);
    expect(git(["rev-parse", "HEAD"], m.worktree_path!)).toBe(git(["rev-parse", "origin/main"], repo));
    expect(m.diff_base).toBe(git(["rev-parse", "origin/main"], repo));
    expect(() => createManualWorkspace(config, session.id, "nope")).toThrow('Unknown project "nope"');
  });

  test("never reads as unread work and is never marked interrupted", () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    expect(sessionUnread(getSession(session.id)!, [m])).toBe(false);
    markAgentInterrupted(m.id);
    expect(listInterruptedAgents(session.id)).toEqual([]);
  });

  test("diff is read live, including untracked files", () => {
    const { repo, session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    expect(manualWorkspaceDiff(m, repo)).toBe("");
    writeFileSync(join(m.worktree_path!, "shared.txt"), "human edit\n");
    writeFileSync(join(m.worktree_path!, "new.txt"), "new\n");
    const diff = manualWorkspaceDiff(m, repo);
    expect(diff).toContain("+human edit");
    expect(diff).toContain("#   new.txt");
  });

  test("check_conflicts includes manual rows, and sees fresh hand edits", () => {
    const { repo, session, config } = sessionFixture();
    const worker = createAgent({ sessionId: session.id, projectName: "app" });
    const wt = createWorktree(repo, session.id, worker.id);
    const workerRow: AgentRow = { ...worker, status: "done", worktree_path: wt.path, branch: wt.branch };
    writeFileSync(join(wt.path, "shared.txt"), "agent\n");
    const m = createManualWorkspace(config, session.id, "app");
    expect(sessionFileCollisions([workerRow, m], config)).toEqual([]);
    // Same rows (no updated_at change) — the edit alone must surface the collision.
    writeFileSync(join(m.worktree_path!, "shared.txt"), "human\n");
    expect(sessionFileCollisions([workerRow, m], config))
      .toEqual([{ project: "app", file: "shared.txt", agents: [worker.id, m.id].sort() }]);
  });

  test("scratch summary offers an opt-in PR or a discard", () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    expect(worktreeEditSummary(m, [], m.worktree_path!).at(-1)).toBe(
      `Scratch workspace — ask the supervisor to open a PR to keep it, or discard it (dashboard T → D, or tack session discard ${session.id} ${m.id}).`);
  });
});

describe("manual rows are never executed", () => {
  test("continue_agent refuses with a clear error", () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    expect(() => prepareContinuation(session.id, m.id, "keep going", config)).toThrow(/Manual workspaces .* can't be continued/);
    expect(getAgent(m.id)).toMatchObject({ status: "done", continuation_prompt_ref: null });
  });

  test("runners refuse before stamping a pid or touching status", async () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    await expect(runAgentToCompletion(m.id, config)).rejects.toThrow(/manual workspace/);
    await expect(runAgent(m.id, config).next()).rejects.toThrow(/manual workspace/);
    expect(() => spawnAgentRunner(session.id, m.id)).toThrow(/manual workspace/);
    expect(getAgent(m.id)).toMatchObject({ status: "done", pid: null, runtime: null });
  });

  test("fix_pr on a PR opened from a manual workspace falls back to a fresh fix", async () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    upsertSessionPr({ sessionId: session.id, agentId: m.id, projectName: "app", number: 7,
      url: "https://example.com/pull/7", state: "open", headBranch: "tack/pr/x" });
    const pr = listSessionPrs(session.id)[0]!;
    expect(await prContinuationDecision(pr, model, config))
      .toEqual({ head: null, reason: "manual workspace has no conversation" });
  });
});

describe("edit target with manual rows", () => {
  const base = createAgent({ sessionId: createSession({}).id, projectName: "test" });
  const manual = (overrides: Partial<AgentRow> = {}): AgentRow =>
    ({ ...base, id: "agt_manual", workspace_type: "manual", status: "done", worktree_path: "/tree", branch: "b", ...overrides });
  const exists = (p: string) => p === "/tree";
  test("reopens by id and auto-picks a sole manual workspace", () => {
    const m = manual();
    expect(resolveEditTarget([m], m.id, exists)).toEqual({ ok: true, agent: m, path: "/tree" });
    expect(resolveEditTarget([m], undefined, exists)).toEqual({ ok: true, agent: m, path: "/tree" });
  });
  test("never asks for the running override", () => {
    const m = manual({ status: "running" });
    expect(resolveEditTarget([m], m.id, exists)).toMatchObject({ ok: true });
  });
  test("counts toward ambiguity like any worktree", () => {
    expect(resolveEditTarget([manual(), manual({ id: "agt_other", workspace_type: null })], undefined, exists))
      .toMatchObject({ ok: false, reason: "ambiguous" });
  });
});

test("editor fallback prefers vim, else vi, after $VISUAL/$EDITOR", () => {
  if (process.platform === "win32") return;
  expect(editorCommand({ VISUAL: "code --wait", EDITOR: "nano" }, () => true)).toEqual(["code", "--wait"]);
  expect(editorCommand({ EDITOR: "nano" }, () => true)).toEqual(["nano"]);
  expect(editorCommand({}, () => true)).toEqual(["vim"]);
  expect(editorCommand({}, () => false)).toEqual(["vi"]);
});

describe("shell picker options", () => {
  const base = createAgent({ sessionId: createSession({}).id, projectName: "app" });
  const row = (o: Partial<AgentRow>): AgentRow => ({ ...base, workspace_type: "manual", status: "done", branch: "b", ...o });
  const pr = (o: Partial<SessionPrRow>): SessionPrRow =>
    ({ id: "pr_1", session_id: base.session_id, project_name: "app", number: 12, title: "Fix", state: "open", head_branch: "feature", agent_id: null, ...o }) as SessionPrRow;
  const exists = (p: string) => p.startsWith("/live");
  const collapse = (p: string) => p;
  test("orders live PRs (merged with their workspace), other workspaces, then New scratch rows", () => {
    const linked = row({ id: "agt_pr", worktree_path: "/live/pr", session_pr_id: "pr_1" });
    const scratchRow = row({ id: "agt_s", worktree_path: "/live/s" });
    const gone = row({ id: "agt_gone", worktree_path: "/dead" });
    const worker = row({ id: "agt_w", workspace_type: null, project_name: "web", worktree_path: "/live/w" });
    const options = shellPickerOptions({
      projects: ["app", "web"], agents: [linked, scratchRow, gone, worker], exists, collapse,
      prs: [pr({}), pr({ id: "pr_2", number: 13, title: "New", state: "draft" }), pr({ id: "pr_3", number: 14, state: "merged" }),
        pr({ id: "pr_4", number: 15, head_branch: null }), pr({ id: "pr_5", number: 16, project_name: "unconfigured" })],
      markers: { agt_s: "uncommitted" },
    });
    expect(options.map(o => [o.kind, o.label, "detail" in o ? o.detail : undefined])).toEqual([
      ["pr", "PR #12 Fix · app", "workspace b · /live/pr"],
      ["pr", "PR #13 New · app", "feature"],
      ["workspace", "scratch agt_s · app", "b · uncommitted · /live/s"],
      ["agent", "agt_w · worker · web", "b · /live/w"],
      ["new", "New scratch · app", undefined],
      ["new", "New scratch · web", undefined],
    ]);
    expect(options[0]).toMatchObject({ workspace: { id: "agt_pr" } });
    expect(options[1]).not.toHaveProperty("workspace");
  });
  test("excludes primary, manual, and missing agent worktrees", () => {
    const primary = row({ id: "primary", workspace_type: null, worktree_path: "/live/primary" });
    const worker = row({ id: "worker", workspace_type: null, persona: null, worktree_path: "/live/worker" });
    const missing = row({ id: "missing", workspace_type: null, worktree_path: "/missing" });
    const manual = row({ id: "manual", worktree_path: "/live/manual" });
    const options = shellPickerOptions({ projects: ["app"], agents: [primary, worker, missing, manual], prs: [], exists, collapse, primaryPath: () => "/live/primary" });
    expect(options.map(o => o.kind)).toEqual(["workspace", "agent", "new"]);
    expect(options[1]).toMatchObject({ label: "worker · worker · app", detail: "b · /live/worker" });
  });
  test("a PR workspace whose PR closed still shows so it can be discarded", () => {
    const linked = row({ id: "agt_pr", worktree_path: "/live/pr", session_pr_id: "pr_1" });
    const options = shellPickerOptions({ projects: ["app"], agents: [linked], prs: [pr({ state: "merged" })], exists, collapse });
    expect(options.map(o => o.label)).toEqual(["workspace agt_pr · feature · app", "New scratch · app"]);
    expect(options[0]!.label).not.toContain("PR #");
    expect(shellPickerOptions({ projects: ["app"], agents: [linked], prs: [pr({ state: "merged", head_branch: null })], exists, collapse })[0]!.label)
      .toBe("workspace agt_pr · b · app");
  });
  test("an empty session still offers New scratch rows", () => {
    expect(shellPickerOptions({ projects: ["a", "b"], agents: [], prs: [], exists, collapse }).map(o => o.label))
      .toEqual(["New scratch · a", "New scratch · b"]);
  });
});

describe("session shell target resolution", () => {
  const base = createAgent({ sessionId: createSession({}).id, projectName: "app" });
  const row = (o: Partial<AgentRow>): AgentRow => ({ ...base, status: "done", branch: "b", worktree_path: "/tree", ...o });
  const pr = { id: "pr_1", session_id: base.session_id, project_name: "app", number: 12, state: "open", head_branch: "feature" } as SessionPrRow;
  const exists = (p: string) => p === "/tree";
  const resolve = (o: Partial<Parameters<typeof resolveShellTarget>[0]>) =>
    resolveShellTarget({ projects: ["app", "web"], agents: [], prs: [pr], exists, ...o });
  test("--pr alone creates the PR workspace, or reuses a live one", () => {
    expect(resolve({ prNumber: "12" })).toEqual({ ok: true, kind: "create", project: "app", pr });
    const ws = row({ id: "agt_ws", workspace_type: "manual", session_pr_id: "pr_1" });
    expect(resolve({ prNumber: "12", agents: [ws] })).toEqual({ ok: true, kind: "existing", agent: ws, path: "/tree" });
  });
  test("--pr refuses unknown or closed PRs and a stray agent argument", () => {
    expect(resolve({ prNumber: "99" })).toMatchObject({ ok: false, message: "No single open session PR #99." });
    expect(resolve({ prNumber: "12", prs: [{ ...pr, state: "closed" }] })).toMatchObject({ ok: false });
    expect(resolve({ prNumber: "12", agentId: "app" })).toMatchObject({ ok: false });
  });
  test("--new resolves the project like edit --new, listing candidates when ambiguous", () => {
    expect(resolve({ newWorkspace: true, agentId: "web" })).toEqual({ ok: true, kind: "create", project: "web" });
    expect(resolve({ newWorkspace: true })).toMatchObject({ ok: false, projects: ["app", "web"] });
    expect(resolve({ newWorkspace: true, agentId: "zzz" })).toMatchObject({ ok: false, message: 'Unknown project "zzz".' });
  });
  test("an agent id resolves like edit, needing --force for a running agent", () => {
    const running = row({ id: "agt_run", status: "running" });
    expect(resolve({ agents: [running], agentId: "agt_run" })).toMatchObject({ ok: false, message: expect.stringContaining("--force to open a shell in") });
    expect(resolve({ agents: [running], agentId: "agt_run", force: true })).toEqual({ ok: true, kind: "existing", agent: running, path: "/tree" });
    expect(resolve({ agents: [running, row({ id: "agt_2" })] })).toMatchObject({ ok: false, candidates: [running, expect.anything()] });
  });
});

describe("workspace shell banner and exit notice", () => {
  test("a scratch workspace reads clean, then flags uncommitted work", () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    expect(shellEnv(m, [])).toMatchObject({ TACK_SESSION_ID: session.id, TACK_WORKSPACE_ID: m.id });
    const banner = shellBanner(m, [], m.worktree_path!, "dashboard");
    expect(banner[0]).toBe(`tack workspace · scratch ${m.id} · app · ${m.worktree_path}`);
    expect(banner.at(-1)).toBe("exit to return to the dashboard");
    expect(shellExitNotice(m, [])).toBe(`scratch ${m.id} · clean · T → D to discard`);
    writeFileSync(join(m.worktree_path!, "new.txt"), "x\n");
    expect(shellExitNotice(m, [])).toBe(`scratch ${m.id} · uncommitted changes · ask the supervisor to open a PR, or T → D to discard`);
  });
  test("a PR workspace counts commits ahead of its remote branch and exports the PR number", () => {
    const { repo, session, config } = sessionFixture();
    git(["push", "origin", "main:refs/heads/feature"], repo);
    upsertSessionPr({ sessionId: session.id, projectName: "app", number: 12, url: "https://example.com/pull/12", state: "open", headBranch: "feature" });
    const prs = listSessionPrs(session.id);
    const m = createManualWorkspace(config, session.id, "app", prs[0]);
    expect(shellEnv(m, prs).TACK_PR_NUMBER).toBe("12");
    writeFileSync(join(m.worktree_path!, "shared.txt"), "edit\n");
    git(["commit", "-qam", "edit"], m.worktree_path!);
    expect(shellExitNotice(m, prs)).toBe("PR #12 · ahead 1 · git push to update");
  });
});

describe("workspace shell base ref, commit count and rebase recipe", () => {
  const commit = (path: string, file: string) => { writeFileSync(join(path, file), `${file}\n`); git(["add", "."], path); git(["commit", "-qm", file], path); };

  test("a scratch workspace counts its own commits against origin/main and exports the base and fork point", () => {
    const { repo, session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    commit(m.worktree_path!, "a.txt");
    commit(m.worktree_path!, "b.txt");
    const main = git(["rev-parse", "origin/main"], repo);
    expect(shellEnv(m, [])).toEqual({ TACK_SESSION_ID: session.id, TACK_WORKSPACE_ID: m.id, TACK_BASE_REF: "origin/main", TACK_FORK_POINT: main });
    const banner = shellBanner(m, [], m.worktree_path!, "cli");
    expect(banner).toContain("Base: origin/main · 2 commit(s) on this branch — git log --oneline origin/main..HEAD");
    expect(banner).toContain("Rebase only these onto the latest base: git fetch origin main && git rebase -i origin/main");
    expect(banner.join("\n")).not.toContain("--force-with-lease");
  });

  test("a scratch workspace branch never gets an upstream, so a stray git push can't target main", () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    shellBanner(m, [], m.worktree_path!, "cli");
    expect(spawnSync("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], { cwd: m.worktree_path!, env }).status).not.toBe(0);
  });

  test("an agent worktree gets the same base lines as a workspace", () => {
    const { repo, session } = sessionFixture();
    const wt = createWorktree(repo, session.id, "agt_banner");
    commit(wt.path, "agent.txt");
    const row = { ...createAgent({ sessionId: session.id, projectName: "app" }), worktree_path: wt.path, branch: wt.branch, diff_base: wt.base } as AgentRow;
    expect(worktreeEditSummary(row, [], wt.path)).toContain("Base: origin/main · 1 commit(s) on this branch — git log --oneline origin/main..HEAD");
  });

  test("a PR workspace uses the PR's recorded base branch and warns that a rebase needs --force-with-lease", () => {
    const { repo, session, config } = sessionFixture();
    git(["push", "origin", "main:refs/heads/release"], repo);
    git(["push", "origin", "main:refs/heads/feature"], repo);
    git(["fetch", "--quiet", "origin"], repo);
    upsertSessionPr({ sessionId: session.id, projectName: "app", number: 12, url: "https://example.com/pull/12", state: "open", headBranch: "feature" });
    const pr = { ...listSessionPrs(session.id)[0]!, base_branch: "release" };
    const m = createManualWorkspace(config, session.id, "app", pr);
    commit(m.worktree_path!, "fix.txt");
    const banner = shellBanner(m, [pr], m.worktree_path!, "dashboard");
    expect(banner).toContain("Base: origin/release · 1 commit(s) on this branch — git log --oneline origin/release..HEAD");
    expect(banner).toContain("Rebase only these onto the latest base: git fetch origin release && git rebase -i origin/release");
    expect(banner).toContain("After a rebase, update the PR with git push --force-with-lease (a plain push is rejected).");
    expect(shellEnv(m, [pr])).toMatchObject({ TACK_PR_NUMBER: "12", TACK_BASE_REF: "origin/release", TACK_FORK_POINT: git(["rev-parse", "origin/release"], repo) });
  });

  test("a PR workspace without a recorded base branch falls back to the remote default", () => {
    const { repo, session, config } = sessionFixture();
    git(["push", "origin", "main:refs/heads/feature"], repo);
    upsertSessionPr({ sessionId: session.id, projectName: "app", number: 13, url: "https://example.com/pull/13", state: "open", headBranch: "feature" });
    const prs = listSessionPrs(session.id);
    const m = createManualWorkspace(config, session.id, "app", prs[0]);
    expect(shellEnv(m, prs).TACK_BASE_REF).toBe("origin/main");
  });

  test("without an origin the banner falls back to the pinned fork point, labelled as such", () => {
    const { repo, session, config } = sessionFixture();
    git(["remote", "remove", "origin"], repo);
    const m = createManualWorkspace(config, session.id, "app");
    commit(m.worktree_path!, "local.txt");
    const pinned = `refs/tack-base/${session.id}/${m.id}`;
    const banner = shellBanner(m, [], m.worktree_path!, "cli");
    expect(banner).toContain(`Base: fork point ${pinned} · 1 commit(s) on this branch — git log --oneline ${pinned}..HEAD`);
    expect(banner).toContain(`Rewrite only these: git rebase -i ${pinned}`);
    expect(shellEnv(m, [])).toMatchObject({ TACK_BASE_REF: pinned, TACK_FORK_POINT: m.diff_base! });
  });

  test("an unresolvable base drops the base lines and env vars instead of throwing", () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    const notARepo = mkdtempSync(join(scratch, "plain-"));
    expect(shellEnv(m, [], notARepo)).toEqual({ TACK_SESSION_ID: session.id, TACK_WORKSPACE_ID: m.id });
    expect(shellBanner(m, [], notARepo, "cli").some(l => l.startsWith("Base:"))).toBe(false);
  });
});

describe("deleting a session cleans up its git state", () => {
  const tackRefs = (repo: string) => git(["for-each-ref", "--format=%(refname)", "refs/heads/tack/", "refs/tack-base/"], repo).split("\n").filter(Boolean);
  const worktreePaths = (repo: string) => git(["worktree", "list", "--porcelain"], repo).split("\n").filter(l => l.startsWith("worktree ")).map(l => l.slice(9));

  test("removes agent and workspace branches, their tack-base refs, snapshot worktrees and worktree entries", async () => {
    mocks.push(spyOn(tmux, "tmuxKillSession").mockImplementation(() => {}));
    const { repo, session, config } = sessionFixture();
    const scratchWs = createManualWorkspace(config, session.id, "app");
    writeFileSync(join(scratchWs.worktree_path!, "dirty.txt"), "x\n");
    const wt = createWorktree(repo, session.id, "agt_worker");
    const worker = createAgent({ sessionId: session.id, projectName: "app" });
    setAgentWorktree(worker.id, wt.path, wt.branch);
    const snapshot = await syncSnapshot(repo, session.id, "app");
    expect(tackRefs(repo)).toHaveLength(4);
    expect(worktreePaths(repo)).toHaveLength(4);
    deleteSessionFully(session.id, config);
    expect(tackRefs(repo)).toEqual([]);
    expect(worktreePaths(repo)).toEqual([repo]);
    expect(existsSync(snapshot.path)).toBe(false);
    expect(getSession(session.id)).toBeNull();
  });

  test("an unconfigured project never blocks the delete, and its refs are left for tack prune", () => {
    mocks.push(spyOn(tmux, "tmuxKillSession").mockImplementation(() => {}));
    const { repo, session, config } = sessionFixture();
    createManualWorkspace(config, session.id, "app");
    expect(() => deleteSessionFully(session.id, { ...config, projects: [] })).not.toThrow();
    expect(getSession(session.id)).toBeNull();
    expect(tackRefs(repo)).toHaveLength(2);
  });
});

describe("tack prune", () => {
  const exists = (repo: string, ref: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: repo, env }).status === 0;
  const known = () => new Set(listSessions(true).map(s => s.id));
  /** Leaked refs of deleted sessions next to a live and an archived session's refs. */
  function leakedFixture() {
    const f = sessionFixture();
    const { repo, session, config } = f;
    const live = createManualWorkspace(config, session.id, "app");
    const archivedSession = createSession({});
    sessions.push(archivedSession.id);
    setSessionStatus(archivedSession.id, "archived");
    const main = git(["rev-parse", "origin/main"], repo);
    git(["branch", "tack/ses_dead0001/agt_pushed", main], repo);
    git(["update-ref", "refs/tack-base/ses_dead0001/agt_pushed", main], repo);
    git(["branch", "tack/pr/ses_dead0001/fix-thing", main], repo);
    git(["update-ref", "refs/tack-base/pr/ses_dead0001/fix-thing", main], repo);
    const local = git(["commit-tree", "HEAD^{tree}", "-p", main, "-m", "local only"], repo);
    git(["branch", "tack/ses_dead0002/agt_unpushed", local], repo);
    git(["update-ref", "refs/tack-base/ses_dead0002/agt_unpushed", main], repo);
    const checkedOutPath = join(scratch, `checked-out-${++n}`);
    git(["worktree", "add", "--quiet", "-b", "tack/ses_dead0003/agt_open", checkedOutPath, main], repo);
    git(["update-ref", "refs/tack-base/ses_dead0003/agt_open", main], repo);
    git(["branch", `tack/${archivedSession.id}/agt_kept`, main], repo);
    git(["update-ref", `refs/tack-base/${archivedSession.id}/agt_kept`, main], repo);
    return { ...f, live, archivedId: archivedSession.id, checkedOutPath, project: { name: "app", path: repo } };
  }
  const deletable = [
    "refs/heads/tack/pr/ses_dead0001/fix-thing", "refs/heads/tack/ses_dead0001/agt_pushed",
    "refs/tack-base/pr/ses_dead0001/fix-thing", "refs/tack-base/ses_dead0001/agt_pushed",
  ];

  test("a dry run lists what it would delete and why the rest is kept, and deletes nothing", () => {
    const { repo, project, checkedOutPath } = leakedFixture();
    const result = pruneProject(project, known());
    expect([...result.remove].sort()).toEqual(deletable);
    expect(result.kept).toEqual(expect.arrayContaining([
      { ref: "refs/heads/tack/ses_dead0002/agt_unpushed", reason: "unpushed, kept (1 commit(s) not on any remote; --include-unpushed deletes it)" },
      { ref: "refs/heads/tack/ses_dead0003/agt_open", reason: `checked out in ${checkedOutPath}` },
      { ref: "refs/tack-base/ses_dead0003/agt_open", reason: `fork point of a kept branch (checked out in ${checkedOutPath})` },
    ]));
    expect(result.kept.map(k => k.ref)).toContain("refs/tack-base/ses_dead0002/agt_unpushed");
    for (const ref of deletable) expect(exists(repo, ref)).toBe(true);
    const report = formatPruneReport([result], false);
    expect(report).toContain("  would delete refs/heads/tack/ses_dead0001/agt_pushed");
    expect(report.at(-1)).toBe("Dry run: nothing was deleted. Re-run with --apply to delete.");
  });

  test("--apply deletes only leaked, pushed, unchecked-out refs and never refs of sessions still in the DB", () => {
    const { repo, project, session, live, archivedId } = leakedFixture();
    const result = pruneProject(project, known(), { apply: true });
    expect([...result.remove].sort()).toEqual(deletable);
    for (const ref of deletable) expect(exists(repo, ref)).toBe(false);
    for (const ref of [
      `refs/heads/tack/${session.id}/${live.id}`, `refs/tack-base/${session.id}/${live.id}`,
      `refs/heads/tack/${archivedId}/agt_kept`, `refs/tack-base/${archivedId}/agt_kept`,
      "refs/heads/tack/ses_dead0002/agt_unpushed", "refs/heads/tack/ses_dead0003/agt_open", "refs/tack-base/ses_dead0003/agt_open",
    ]) expect(exists(repo, ref)).toBe(true);
    expect(git(["ls-remote", "origin"], repo)).not.toContain("tack/");
  });

  test("--include-unpushed also deletes unpushed branches but still keeps checked-out ones", () => {
    const { repo, project } = leakedFixture();
    pruneProject(project, known(), { apply: true, includeUnpushed: true });
    expect(exists(repo, "refs/heads/tack/ses_dead0002/agt_unpushed")).toBe(false);
    expect(exists(repo, "refs/tack-base/ses_dead0002/agt_unpushed")).toBe(false);
    expect(exists(repo, "refs/heads/tack/ses_dead0003/agt_open")).toBe(true);
  });

  test("a branch whose worktree directory was deleted (the old session-delete leak) is pruned, not treated as checked out", () => {
    const { repo, project, checkedOutPath } = leakedFixture();
    rmSync(checkedOutPath, { recursive: true, force: true });
    pruneProject(project, known(), { apply: true });
    expect(exists(repo, "refs/heads/tack/ses_dead0003/agt_open")).toBe(false);
    expect(git(["worktree", "list", "--porcelain"], repo)).not.toContain(checkedOutPath);
  });

  test("an unreadable project path is reported, not thrown", () => {
    const result = pruneProject({ name: "gone", path: join(scratch, "missing-repo") }, known());
    expect(result.error).toBeTruthy();
    expect(formatPruneReport([result], true)[1]).toStartWith("  skipped:");
  });
});

describe("discardManualWorkspace", () => {
  const branchExists = (repo: string, branch: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo, env }).status === 0;
  test("a clean scratch workspace is removed: worktree, branch and row", async () => {
    const { repo, session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    const kill = spyOn(tmux, "tmuxKillWorkspaceSession").mockImplementation(() => {});
    try {
      expect(discardManualWorkspace(config, session.id, m.id)).toMatchObject({ ok: true, removedWorktree: m.worktree_path, removedBranch: m.branch });
      expect(kill).toHaveBeenCalledWith(m.id);
    } finally { kill.mockRestore(); }
    expect(existsSync(m.worktree_path!)).toBe(false);
    expect(branchExists(repo, m.branch!)).toBe(false);
    expect(getAgent(m.id)).toBeNull();
    expect(listAgents(session.id)).toEqual([]);
    const { call } = await supervisorTools(session.id, config);
    expect(JSON.stringify(await call("check_agents"))).not.toContain(m.id);
    await expect(call("read_agent_output", { agentId: m.id })).rejects.toThrow();
  });
  test("uncommitted or locally committed work is refused without force, then discarded with it", () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    writeFileSync(join(m.worktree_path!, "new.txt"), "x\n");
    expect(discardManualWorkspace(config, session.id, m.id)).toMatchObject({ ok: false, reason: "at_risk", risk: { changes: ["?? new.txt"] } });
    git(["add", "."], m.worktree_path!);
    git(["commit", "-qm", "local"], m.worktree_path!);
    expect(discardManualWorkspace(config, session.id, m.id))
      .toMatchObject({ ok: false, reason: "at_risk", risk: { changes: [], ahead: 1, against: "its fork point" } });
    expect(existsSync(m.worktree_path!)).toBe(true);
    expect(discardManualWorkspace(config, session.id, m.id, { force: true })).toMatchObject({ ok: true });
    expect(getAgent(m.id)).toBeNull();
  });
  test("a deleted worktree's leftover branch still counts its local commits", () => {
    const { repo, session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    git(["commit", "-q", "--allow-empty", "-m", "local"], m.worktree_path!);
    rmSync(m.worktree_path!, { recursive: true, force: true });
    expect(manualWorkspaceRisk(m, [], repo)).toEqual({ changes: [], ahead: 1, against: "its fork point" });
  });
  test("a PR workspace is at risk when ahead of origin, and discarding never touches the remote branch", () => {
    const { repo, session, config } = sessionFixture();
    git(["push", "origin", "main:refs/heads/feature"], repo);
    upsertSessionPr({ sessionId: session.id, projectName: "app", number: 12, url: "https://example.com/pull/12", state: "open", headBranch: "feature" });
    const prs = listSessionPrs(session.id);
    const m = createManualWorkspace(config, session.id, "app", prs[0]);
    const remoteTip = git(["ls-remote", "origin", "refs/heads/feature"], repo);
    git(["commit", "-q", "--allow-empty", "-m", "unpushed"], m.worktree_path!);
    expect(discardManualWorkspace(config, session.id, m.id))
      .toMatchObject({ ok: false, reason: "at_risk", risk: { ahead: 1, against: "origin/feature" } });
    expect(discardManualWorkspace(config, session.id, m.id, { force: true })).toMatchObject({ ok: true, removedBranch: "feature" });
    expect(branchExists(repo, "feature")).toBe(false);
    expect(git(["ls-remote", "origin", "refs/heads/feature"], repo)).toBe(remoteTip);
    expect(listSessionPrs(session.id)).toHaveLength(1);
  });
  test("refuses a workspace an open PR was opened from, even with force", () => {
    const { session, config } = sessionFixture();
    const m = createManualWorkspace(config, session.id, "app");
    upsertSessionPr({ sessionId: session.id, agentId: m.id, projectName: "app", number: 7, url: "https://example.com/pull/7", state: "draft", headBranch: "tack/pr/x" });
    expect(discardManualWorkspace(config, session.id, m.id, { force: true }))
      .toMatchObject({ ok: false, reason: "open_pr", message: expect.stringContaining("PR #7") });
    expect(existsSync(m.worktree_path!)).toBe(true);
  });
  test("refuses non-manual rows and leaves their worktree alone", () => {
    const { repo, session, config } = sessionFixture();
    const worker = createAgent({ sessionId: session.id, projectName: "app" });
    const wt = createWorktree(repo, session.id, worker.id);
    expect(discardManualWorkspace(config, session.id, worker.id, { force: true })).toMatchObject({ ok: false, reason: "not_manual" });
    expect(getAgent(worker.id)).not.toBeNull();
    expect(existsSync(wt.path)).toBe(true);
  });
  test("a discarded workspace drops out of conflict checks", async () => {
    const { repo, session, config } = sessionFixture();
    const worker = createAgent({ sessionId: session.id, projectName: "app" });
    const wt = createWorktree(repo, session.id, worker.id);
    writeFileSync(join(wt.path, "shared.txt"), "agent\n");
    const workerRow: AgentRow = { ...worker, status: "done", worktree_path: wt.path, branch: wt.branch };
    const m = createManualWorkspace(config, session.id, "app");
    writeFileSync(join(m.worktree_path!, "shared.txt"), "human\n");
    expect(sessionFileCollisions([workerRow, ...listAgents(session.id).filter(a => a.workspace_type === "manual")], config)).toHaveLength(1);
    expect(discardManualWorkspace(config, session.id, m.id, { force: true })).toMatchObject({ ok: true });
    expect(sessionFileCollisions([workerRow, ...listAgents(session.id).filter(a => a.workspace_type === "manual")], config)).toEqual([]);
    const { call } = await supervisorTools(session.id, config);
    expect(JSON.stringify(await call("check_conflicts"))).not.toContain(m.id);
  });
});
