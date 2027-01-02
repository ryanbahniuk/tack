import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { TackConfig } from "../src/config/schema";
import {
  createAgent, createSession, getAgent, getDb, getSession, getSessionPr, listInterruptedAgents, listSessionPrs, markAgentInterrupted, saveRemoteHost,
  setAgentStatus, setWatchHandoff, upsertSessionJiraTicket, upsertSessionPr,
} from "../src/db";
import { ensureJiraWatchers, ensurePrWatchers, stopLocalWatchersForBoxSessions } from "../src/duties";
import { configureGithubExec } from "../src/projects/github-exec";
import { refreshSessionJiraTickets } from "../src/projects/jira";
import { refreshSessionPrs } from "../src/projects/prs";
import { spawnPrFixAgent, triggerPrWatch } from "../src/prwatch/watch";
import { selectAgentsToRevive } from "../src/session/restart";
import { stopAgent, unarchiveSession } from "../src/session/lifecycle";
import { agentLive, boxWatchStatus } from "../src/cli/liveness";
import { isReferencePr } from "../src/watch/handoff";

const config = {
  prWatch: { enabled: true, allowAuthors: { bots: [], humans: [] }, maxFixRunsPerDay: 5 },
  projects: [{ name: "app", path: "/laptop/app", repo: "https://github.com/acme/app", description: "App" }],
  hosts: [],
} as unknown as TackConfig;

let ghCalls: string[][] = [];
beforeEach(() => {
  ghCalls = [];
  getDb().prepare("DELETE FROM remote_hosts").run();
  configureGithubExec({
    config: async () => config,
    localGhVersion: () => true,
    localGh: async (_cwd, args) => { ghCalls.push(args); return { code: 0, stdout: "[]", stderr: "" }; },
  });
});
afterEach(() => configureGithubExec());

function watchedSession(url = `https://github.com/acme/app/pull/${Math.floor(Math.random() * 1e6)}`) {
  const session = createSession({ title: "Watched" });
  upsertSessionPr({ sessionId: session.id, url, projectName: "app", number: 3, title: "Original", state: "open", headBranch: "feat" });
  const pr = listSessionPrs(session.id)[0]!;
  getDb().prepare("UPDATE session_prs SET watch_host = 'box' WHERE id = ?").run(pr.id);
  upsertSessionJiraTicket({ sessionId: session.id, key: "OWN-1", title: "Old title", status: "To Do", statusCategory: "new" });
  getDb().prepare("UPDATE session_jira_tickets SET watch_host = 'box' WHERE session_id = ?").run(session.id);
  setWatchHandoff({ sessionId: session.id, host: "box", epoch: 1, state: "watched" });
  return { session, pr: getSessionPr(pr.id)! };
}

function localSession() {
  const session = createSession({ title: "Local" });
  upsertSessionPr({ sessionId: session.id, url: `https://github.com/acme/app/pull/${Math.floor(Math.random() * 1e6)}`, projectName: "app", number: 4, title: "Local PR", state: "open", headBranch: "local-feat" });
  return { session, pr: listSessionPrs(session.id)[0]! };
}

const originAgent = (sessionId: string, status: "running" | "done" = "running") => {
  const agent = createAgent({ sessionId, projectName: "app" });
  getDb().prepare("UPDATE agents SET origin_host = 'box', placement = 'remote', placement_host = 'box', pid = 999999 WHERE id = ?").run(agent.id);
  setAgentStatus(agent.id, status);
  return getAgent(agent.id)!;
};

describe("reference copies", () => {
  test("review-only, merged and closed PRs are reference copies; open and draft are not", () => {
    expect(isReferencePr({ review_only: 1, state: "open" })).toBe(true);
    expect(isReferencePr({ review_only: 0, state: "merged" })).toBe(true);
    expect(isReferencePr({ review_only: 0, state: "closed" })).toBe(true);
    expect(isReferencePr({ review_only: 0, state: "open" })).toBe(false);
    expect(isReferencePr({ review_only: 0, state: "draft" })).toBe(false);
  });
});

describe("laptop duties", () => {
  test("a lingering local watcher for a box-watched session is stopped and its pids cleared; unwatched sessions keep theirs", () => {
    const { session } = watchedSession();
    const local = localSession().session;
    for (const id of [session.id, local.id]) getDb().prepare("UPDATE sessions SET pr_watch_pid = ?, jira_watch_pid = ? WHERE id = ?").run(process.ppid, process.ppid, id);
    const killed: number[] = [];
    const owned = stopLocalWatchersForBoxSessions([session.id, local.id], pid => { killed.push(pid); });
    expect([...owned]).toEqual([session.id]);
    expect(killed).toEqual([process.ppid, process.ppid]);
    expect(getSession(session.id)).toMatchObject({ pr_watch_pid: null, jira_watch_pid: null });
    expect(getSession(local.id)).toMatchObject({ pr_watch_pid: process.ppid, jira_watch_pid: process.ppid });
  });

  test("no local PR or Jira watcher is spawned for a box-watched session", () => {
    const { session } = watchedSession();
    ensurePrWatchers(config, [session.id]);
    ensureJiraWatchers({ ...config, jira: { connection: "j", siteUrl: "https://x", watch: { mode: "update", intervalSeconds: 300, comment: true, start: true } } } as TackConfig, [session.id]);
    expect(getSession(session.id)).toMatchObject({ pr_watch_pid: null, jira_watch_pid: null });
  });
});

describe("refresh leaves box-owned rows alone", () => {
  test("refreshSessionPrs runs no gh for a box-watched session and keeps its rows; an unwatched one is still refreshed", async () => {
    const { session, pr } = watchedSession();
    originAgent(session.id, "done");
    const result = await refreshSessionPrs(config, [session.id]);
    expect(ghCalls).toEqual([]);
    expect(result.ghMissing).toBe(false);
    expect(getSessionPr(pr.id)).toMatchObject({ title: "Original", state: "open" });

    const local = localSession();
    createAgent({ sessionId: local.session.id, projectName: "app" });
    await refreshSessionPrs(config, [session.id, local.session.id]);
    expect(ghCalls.length).toBe(1);
  });

  test("upsertSessionPr does not write a box-owned row from the laptop", () => {
    const { session, pr } = watchedSession();
    upsertSessionPr({ sessionId: session.id, url: pr.url, projectName: "app", number: 3, title: "Overwritten", state: "merged", headBranch: "feat" });
    expect(getSessionPr(pr.id)).toMatchObject({ title: "Original", state: "open" });
  });

  test("refreshSessionJiraTickets skips box-owned tickets", async () => {
    const { session } = watchedSession();
    const result = await refreshSessionJiraTickets(config, [session.id]);
    expect(result.unavailable).toBe(false);
    expect(getDb().prepare("SELECT title, status FROM session_jira_tickets WHERE session_id = ?").get(session.id)).toEqual({ title: "Old title", status: "To Do" });
  });
});

describe("PR watch triggers and fixes", () => {
  test("triggerPrWatch reports the box without polling or spawning locally", async () => {
    const { session } = watchedSession();
    const calls: string[] = [];
    const result = await triggerPrWatch(session.id, config, {
      isAlive: () => false, signal: () => calls.push("signal"), spawn: () => { calls.push("spawn"); return 1; }, poll: async () => { calls.push("poll"); },
    });
    expect(result).toEqual({ kind: "box", host: "box" });
    expect(calls).toEqual([]);
  });

  test("an unwatched session triggers exactly as before", async () => {
    const { session } = localSession();
    getDb().prepare("UPDATE session_prs SET state = 'merged' WHERE session_id = ?").run(session.id);
    const result = await triggerPrWatch(session.id, config, { isAlive: () => false, signal: () => {}, spawn: () => 1, poll: async () => {} });
    expect(result).toEqual({ kind: "no-open-prs" });
  });

  test("starting a fix on a box-watched PR is refused locally and names the host", async () => {
    const { session, pr } = watchedSession();
    await expect(spawnPrFixAgent(getSession(session.id)!, pr, config.projects[0]!, config, { origin: "supervisor", conflict: false, baseBranch: null, title: null }))
      .rejects.toThrow("watched on box");
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM agents WHERE session_id = ?").get(session.id)).toEqual({ n: 0 });
  });
});

describe("restart, refresh and unarchive skip box agents", () => {
  test("selectAgentsToRevive never revives an origin_host agent", () => {
    const { session } = watchedSession();
    const box = originAgent(session.id);
    const local = createAgent({ sessionId: session.id, projectName: "app" });
    setAgentStatus(local.id, "running");
    getDb().prepare("UPDATE agents SET pid = 999999 WHERE id = ?").run(local.id);
    const picked = selectAgentsToRevive([getAgent(box.id)!, getAgent(local.id)!], { alive: () => false });
    expect(picked.map(a => a.id)).toEqual([local.id]);
  });

  test("stopping and interrupting leave a box agent untouched and unarchive never resumes it", () => {
    const { session } = watchedSession();
    const box = originAgent(session.id);
    stopAgent(box.id);
    markAgentInterrupted(box.id);
    expect(getAgent(box.id)).toMatchObject({ status: "running", interrupted_at: null });
    getDb().prepare("UPDATE agents SET interrupted_at = ? WHERE id = ?").run(new Date().toISOString(), box.id);
    expect(listInterruptedAgents(session.id)).toEqual([]);
    expect(unarchiveSession(session.id, null)).toEqual({ resumedAgents: [] });
    expect(getAgent(box.id)).toMatchObject({ status: "running" });
  });
});

describe("liveness follows remote_hosts for box rows", () => {
  const host = (status: "ok" | "unreachable") => saveRemoteHost({ name: "box", status, error: null, info: null, seenAt: new Date().toISOString() });

  test("a running box agent is live only while its host is ok and the row is fresh", () => {
    const { session } = watchedSession();
    const box = originAgent(session.id);
    host("ok");
    expect(agentLive(getAgent(box.id)!)).toBe(true);
    expect(agentLive(getAgent(box.id)!, Date.now() + 11 * 60_000)).toBe(false);
    host("unreachable");
    expect(agentLive(getAgent(box.id)!)).toBe(false);
  });

  test("a local agent's liveness still comes from its pid", () => {
    const { session } = localSession();
    const agent = createAgent({ sessionId: session.id, projectName: "app" });
    setAgentStatus(agent.id, "running");
    getDb().prepare("UPDATE agents SET pid = ? WHERE id = ?").run(process.pid, agent.id);
    host("unreachable");
    expect(agentLive(getAgent(agent.id)!)).toBe(true);
    getDb().prepare("UPDATE agents SET pid = 999999 WHERE id = ?").run(agent.id);
    expect(agentLive(getAgent(agent.id)!)).toBe(false);
  });

  test("the watcher badge state comes from the handoff and host reachability", () => {
    const { session } = watchedSession();
    expect(boxWatchStatus(localSession().session.id)).toBeNull();
    host("ok");
    expect(boxWatchStatus(session.id)).toEqual({ host: "box", reachable: true });
    host("unreachable");
    expect(boxWatchStatus(session.id)).toEqual({ host: "box", reachable: false });
  });
});
