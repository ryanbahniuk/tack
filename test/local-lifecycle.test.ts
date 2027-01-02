import { afterEach, expect, spyOn, test } from "bun:test";
import type { Model, TackConfig } from "../src/config/schema";
import { createAgent, createSession, deleteSession, getAgent, getDb, listSessionEvents, listSessionPrs, setAgentPid, setAgentStatus, startRemoteRun } from "../src/db";
import { prepareAgent, runAgent } from "../src/agent/execute";
import { reattachOrphanedRemoteRuns } from "../src/duties";
import * as prs from "../src/projects/prs";
import { ClaudeRuntime } from "../src/runtimes/claude";
import * as availability from "../src/runtimes/availability";
import * as resolution from "../src/runtimes/resolve";
import * as worktrees from "../src/worktree/worktree";
import { setAgentPlacement } from "../src/db";
import type { AgentEvent } from "../src/runtimes/types";

const sessions: string[] = [];
const mocks: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const m of mocks.splice(0).reverse()) m.mockRestore();
  for (const id of sessions.splice(0)) deleteSession(id);
});

const model: Model = { key: "opus", id: "claude-opus", runtime: "claude", provider: "anthropic", name: "Opus", version: "1" };
const baseConfig = (autoOpenPrs: boolean) => ({
  models: [model], projects: [{ name: "app", path: "/tmp", description: "App", repo: "https://github.com/a/b" }], roles: { agent: ["opus"], supervisor: ["opus"], summary: ["opus"] },
  autoOpenPrs, draftPrs: true, prWatch: { enabled: false, autoPush: true, reply: false },
  personas: [
    { name: "builder", description: "Build", model: ["opus"], runtime: "claude", permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
    { name: "fixer", description: "Fix", model: ["opus"], runtime: "claude", permissions: { access: "write", canOpenPr: false, network: "sandbox" } },
  ],
}) as unknown as TackConfig;

function localRun(config: TackConfig) {
  const session = createSession({}); sessions.push(session.id);
  const agent = prepareAgent({ session, project: config.projects[0]!, model, prompt: "Add the feature\n\nMore detail", persona: "builder" });
  mocks.push(spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }));
  mocks.push(spyOn(resolution, "resolveRuntime").mockReturnValue({ kind: "claude", bin: "claude", version: "test", policy: "off", satisfied: true }));
  mocks.push(spyOn(worktrees, "acquirePrimaryForBranch").mockReturnValue({ repo: "/tmp", path: "/tmp", branch: "work", base: "base-sha" }));
  mocks.push(spyOn(worktrees, "worktreeDiff").mockReturnValue("diff"));
  mocks.push(spyOn(worktrees, "commitWorktreeAsync").mockResolvedValue(true));
  mocks.push(spyOn(worktrees, "worktreeHead").mockResolvedValue("new-head"));
  mocks.push(spyOn(worktrees, "rewordParkedCommits").mockResolvedValue(0));
  mocks.push(spyOn(worktrees, "syncBranchWithBase").mockResolvedValue({ status: "up_to_date", base: "main", fetched: true }));
  mocks.push(spyOn(worktrees, "ensureSignedCommits").mockResolvedValue({ status: "ok", resigned: 0 }));
  mocks.push(spyOn(ClaudeRuntime.prototype, "run").mockImplementation(async function* (): AsyncGenerator<AgentEvent> { yield { type: "done", ok: true, summary: "Did it" }; }));
  return { session, agent };
}

test("without hosts the builder's PR lifecycle runs in the local runner: a draft PR opens and is recorded", async () => {
  const config = baseConfig(true);
  const { session, agent } = localRun(config);
  const push = spyOn(prs, "pushBranch").mockResolvedValue({ ok: true }); mocks.push(push);
  const create = spyOn(prs, "createGhPr").mockResolvedValue({ url: "https://github.com/a/b/pull/5", number: 5, headBranch: "tack/pr" }); mocks.push(create);
  for await (const _ of runAgent(agent.id, config)) {}
  expect(getAgent(agent.id)).toMatchObject({ status: "done", placement: "local" });
  expect(push.mock.calls).toHaveLength(1);
  expect(push.mock.calls[0]).toHaveLength(3);
  expect(create.mock.calls[0]![0]).toMatchObject({ draft: true, title: "Add the feature" });
  expect(listSessionPrs(session.id)).toEqual([expect.objectContaining({ url: "https://github.com/a/b/pull/5", number: 5, agent_id: agent.id })]);
});

test("without hosts and with autoOpenPrs off the runner pushes the branch and opens nothing", async () => {
  const config = baseConfig(false);
  const { session, agent } = localRun(config);
  const push = spyOn(prs, "pushBranch").mockResolvedValue({ ok: true }); mocks.push(push);
  const create = spyOn(prs, "createGhPr").mockResolvedValue({ url: "x", number: 1, headBranch: "x" }); mocks.push(create);
  for await (const _ of runAgent(agent.id, config)) {}
  expect(push).toHaveBeenCalledTimes(1);
  expect(create).not.toHaveBeenCalled();
  expect(listSessionPrs(session.id)).toEqual([]);
});

test("a local signing failure pushes nothing and leaves the agent done with the reason in the feed, for open_pr to retry", async () => {
  const config = baseConfig(true);
  const { session, agent } = localRun(config);
  mocks.push(spyOn(worktrees, "ensureSignedCommits").mockResolvedValue({ status: "error", error: "1Password is locked", unsigned: 1 }));
  const push = spyOn(prs, "pushBranch").mockResolvedValue({ ok: true }); mocks.push(push);
  for await (const _ of runAgent(agent.id, config)) {}
  expect(push).not.toHaveBeenCalled();
  expect(getAgent(agent.id)!.status).toBe("done");
  expect(listSessionEvents(session.id, { agentId: agent.id }).some(e => e.summary.includes("awaiting_signature") && e.summary.includes("1Password is locked"))).toBe(true);
});

test("duties re-attach remote agents whose laptop runner died, including a stopped one with a queued cancel, and leave live ones alone", () => {
  const session = createSession({}); sessions.push(session.id);
  const make = (status: "running" | "pending" | "stopped" | "done", pid: number | null, cancel = false, remote = true) => {
    const agent = createAgent({ sessionId: session.id, projectName: "app" });
    setAgentStatus(agent.id, status);
    if (remote) { setAgentPlacement(agent.id, "remote", "devbox", null); startRemoteRun(agent.id, { pushed: "sha" }); }
    if (cancel) getDb().prepare("UPDATE agents SET remote_cancel = 1 WHERE id = ?").run(agent.id);
    if (pid) setAgentPid(agent.id, pid);
    return agent.id;
  };
  const orphan = make("running", null), pending = make("pending", 111), queued = make("stopped", null, true);
  const alive = make("running", 222), finished = make("done", null), stoppedPlain = make("stopped", null), local = make("running", null, false, false);
  const spawned: Array<[string, string, unknown]> = [];
  const started = reattachOrphanedRemoteRuns({ spawn: ((s: string, a: string, o: unknown) => { spawned.push([s, a, o]); return 1; }) as never, alive: pid => pid === 222 });
  expect(started.sort()).toEqual([orphan, pending, queued].sort());
  expect(spawned.every(([, , options]) => (options as { reattach: boolean }).reattach)).toBe(true);
  expect([alive, finished, stoppedPlain, local].some(id => started.includes(id))).toBe(false);
});
