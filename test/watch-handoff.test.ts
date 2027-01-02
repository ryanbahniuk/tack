import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "../src/config/load";
import type { HostConfig, TackConfig } from "../src/config/schema";
import { createAgent, createSession, getDb, getSession, getSessionPr, getWatchHandoff, insertPrDependency, insertPrFeedback, addSharedContext, listSessionPrs, setAgentStatus, upsertSessionJiraTicket, upsertSessionPr, watchHandoffInFlight } from "../src/db";
import { sshFrameTransport } from "../src/agent/remote-backend";
import { decodeDutyOutput } from "../src/remote/frames";
import { configureGithubExec, sendWatchSession } from "../src/projects/github-exec";
import { spawnPrFixAgent } from "../src/prwatch/watch";
import { writePrFeedbackArtifact, writeSharedContext } from "../src/artifacts/store";
import { ARTIFACTS_DIR } from "../src/paths";
import { buildEvidenceBundle, buildWatchSession, buildWatchSnapshot, handOffEligibleSessions, handOffSession } from "../src/watch/handoff";
import { loadConfigForSession, overlayConfig, type StoredWatchSnapshot } from "../src/watch/overlay";
import { snapshotHash } from "../src/watch/snapshot";

const TACK_BIN = resolve(import.meta.dir, "../bin/tack.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "tack-watch-")));
const boxHome = join(root, "box-tack");
const boxRepo = join(root, "box-repo");

const boxConfig = `export default ({
  projects: [{ name: "boxapp", path: ${JSON.stringify(boxRepo)}, repo: "https://github.com/acme/app", description: "App on the box", agentSandbox: { readPaths: ["/box/read"], writePaths: ["/box/write"] } }],
  models: [{ key: "box-model", provider: "anthropic", name: "Box", version: "1", runtime: "claude", id: "box-model" }],
  roles: { supervisor: "box-model", summary: "box-model" },
  personas: [
    { name: "builder", description: "Build.", model: "box-model", permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
    { name: "fixer", description: "Fix.", model: "box-model", permissions: { access: "write", canOpenPr: false, network: "sandbox" } },
    { name: "monitor", description: "Monitor.", model: "box-model", permissions: {}, background: true },
  ],
  runtimes: { claude: { bin: "/box/bin/claude" } },
  baseCache: { enabled: false, intervalSeconds: 120, maxAgeSeconds: 600 },
});
`;

const host: HostConfig = { name: "box", ssh: "box", duties: { github: false, monitor: false, watch: true } } as HostConfig;

const laptopConfig = {
  hosts: [host],
  projects: [{
    name: "app", path: "/laptop/secret-path/app", repo: "https://github.com/acme/app", description: "App",
    prWatch: { allowAuthors: { bots: ["cursor"], humans: ["alice"] } },
    agentSandbox: { allowedDomains: ["registry.npmjs.org"], unsandboxedCommands: ["bun install"], readPaths: ["/laptop/read"], writePaths: ["/laptop/write"] },
  }],
  models: [
    { key: "sonnet", provider: "anthropic", name: "Sonnet", version: "5", runtime: "claude", id: "claude-sonnet", pricing: { inputPer1M: 3, outputPer1M: 15 }, launcher: { bin: "/laptop/ori", args: [] } },
    { key: "unrelated", provider: "x", name: "X", version: "1", runtime: "codex", id: "x" },
  ],
  personas: [
    { name: "builder", description: "Build.", model: ["unrelated"], runtimes: ["codex"], permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
    { name: "fixer", description: "Fix.", model: ["sonnet"], runtimes: ["claude"], placement: "remote", permissions: { access: "write", canOpenPr: false, network: "sandbox" } },
    { name: "monitor", description: "Monitor.", model: ["sonnet"], runtimes: ["claude"], permissions: { access: "read", canOpenPr: false, network: "none" }, background: true },
  ],
  prWatch: { enabled: true, intervalSeconds: 300, autoReady: true, autoPush: true, reply: true, fixCi: true, allowAuthors: { bots: ["cursor"], humans: [] }, maxFixRunsPerDay: 5 },
  agentReuse: { enabled: true, maxIdleHours: 6 },
  jira: { connection: "jira", siteUrl: "https://acme.atlassian.net", cloudId: "cloud-1", watch: { mode: "update", intervalSeconds: 300, comment: true, start: true, model: "sonnet" } },
  connections: [{ name: "jira", kind: "mcp", mcpServers: [{ name: "Atlassian", command: "uvx", args: [], env: { API_TOKEN: "super-secret-token" } }] }],
  runtimes: { claude: { bin: "/laptop/bin/claude" } },
  baseCache: { enabled: true, intervalSeconds: 120, maxAgeSeconds: 600 },
} as unknown as TackConfig;

function boxSpawn(home: string): typeof spawn {
  return ((_cmd: string, _args: string[], options: object) => spawn(process.execPath, [TACK_BIN, "__duty-exec"], { ...options, env: { ...process.env, TACK_HOME: home } })) as unknown as typeof spawn;
}
const useBox = (home = boxHome) => configureGithubExec({ transport: h => sshFrameTransport(h, "__duty-exec", decodeDutyOutput, { spawn: boxSpawn(home), onStderr: () => {} }) });
const boxDb = () => new Database(join(boxHome, "state.db"), { readonly: true });

beforeAll(() => {
  mkdirSync(boxRepo, { recursive: true });
  mkdirSync(boxHome, { recursive: true });
  writeFileSync(join(boxHome, "config.ts"), boxConfig);
});
afterAll(() => configureGithubExec());
beforeEach(() => { getDb().prepare("DELETE FROM remote_hosts").run(); useBox(); });

function makeSession(opts: { review?: boolean; merged?: boolean; jira?: string } = {}) {
  const session = createSession({ title: "Watch me" });
  upsertSessionPr({ sessionId: session.id, url: `https://github.com/acme/app/pull/${Math.floor(Math.random() * 1e6)}`, projectName: "app", number: 7, title: "Fix", state: "open", headBranch: "feat" });
  const pr = listSessionPrs(session.id)[0]!;
  const body = writePrFeedbackArtifact(session.id, pr.id, "c1", "body", "please rename this");
  insertPrFeedback({ sessionPrId: pr.id, sourceId: "c1", sourceKind: "issue_comment", author: "alice", bodyRef: body });
  addSharedContext({ sessionId: session.id, bodyRef: writeSharedContext(session.id, 1, "# Contract v1"), authoredBy: "supervisor" });
  addSharedContext({ sessionId: session.id, bodyRef: writeSharedContext(session.id, 2, "# Contract v2"), authoredBy: "supervisor" });
  if (opts.review) getDb().prepare("UPDATE session_prs SET review_only = 1 WHERE id = ?").run(pr.id);
  if (opts.merged) getDb().prepare("UPDATE session_prs SET state = 'merged' WHERE id = ?").run(pr.id);
  if (opts.jira) upsertSessionJiraTicket({ sessionId: session.id, key: opts.jira, title: "Ticket", status: "In Progress", statusCategory: "indeterminate" });
  return { session, pr };
}

describe("watch snapshot and evidence", () => {
  test("snapshot carries the contract's config fields and no secrets or absolute paths", () => {
    const { session } = makeSession();
    const snapshot = buildWatchSnapshot(laptopConfig, session.id);
    expect(Object.keys(snapshot).sort()).toEqual(["agentReuse", "hosts", "jira", "models", "personas", "prWatch", "projects"]);
    expect(snapshot.hosts).toEqual([]);
    expect(snapshot.jira).toEqual({ connection: "jira", siteUrl: "https://acme.atlassian.net", cloudId: "cloud-1", watch: laptopConfig.jira!.watch });
    expect(snapshot.personas.map(p => p.name)).toEqual(["fixer", "monitor"]);
    expect(snapshot.models.map(m => m.key)).toEqual(["sonnet"]);
    expect(snapshot.models[0]!.pricing).toEqual({ inputPer1M: 3, outputPer1M: 15 });
    expect(snapshot.projects).toEqual([{
      name: "app", repo: "https://github.com/acme/app", description: "App",
      prWatch: { allowAuthors: { bots: ["cursor"], humans: ["alice"] } },
      agentSandbox: { allowedDomains: ["registry.npmjs.org"], unsandboxedCommands: ["bun install"] },
    }]);
    const text = JSON.stringify(snapshot);
    for (const leak of ["super-secret-token", "/laptop", "launcher", "/box", "readPaths", "connections"]) expect(text).not.toContain(leak);
  });

  test("the whole frame carries refs relative to the artifacts dir and all contract versions", () => {
    const { session, pr } = makeSession({ jira: "ABC-1" });
    const frame = buildWatchSession(laptopConfig, session.id, 1, "x");
    expect(frame.contract.map(v => v.version)).toEqual([1, 2]);
    expect(frame.contract.every(v => v.bodyRef && !v.bodyRef.startsWith("/"))).toBe(true);
    expect(frame.feedback[0]!.body_ref).toBe(`${session.id}/pr-feedback/${pr.id}/c1.body.md`);
    expect(frame.artifacts.map(a => a.rel).sort()).toContain(`${session.id}/shared-context/v1.md`);
    expect(frame.artifacts.find(a => a.rel.endsWith("c1.body.md"))!.content).toBe("please rename this");
    expect(frame.prs[0]!.watch_host).toBe("box");
    expect(frame.jiraTickets.map(t => t.key)).toEqual(["ABC-1"]);
    expect(JSON.stringify(frame)).not.toContain(ARTIFACTS_DIR);
  });

  test("review-only and merged PRs are sent as reference copies", () => {
    const review = buildWatchSession(laptopConfig, makeSession({ review: true }).session.id, 1, "x");
    const merged = buildWatchSession(laptopConfig, makeSession({ merged: true }).session.id, 1, "x");
    expect(review.prs[0]!.watch_host).toBeNull();
    expect(merged.prs[0]!.watch_host).toBeNull();
  });

  test("closed PRs are reference copies, and a session with only reference PRs is not handed off", async () => {
    const closed = makeSession();
    getDb().prepare("UPDATE session_prs SET state = 'closed' WHERE id = ?").run(closed.pr.id);
    expect(buildWatchSession(laptopConfig, closed.session.id, 1, "x").prs[0]!.watch_host).toBeNull();
    const send = async () => { throw new Error("must not send"); };
    expect(await handOffSession(laptopConfig, closed.session.id, { send })).toEqual({ ok: false, reason: "no watchable PRs" });
    const review = makeSession({ review: true });
    expect(await handOffSession(laptopConfig, review.session.id, { send })).toEqual({ ok: false, reason: "no watchable PRs" });
  });

  test("evidence has laptop agents' diffstats and output summaries plus other sessions on the same ticket", () => {
    const { session } = makeSession({ jira: "EVD-9" });
    const agent = createAgent({ sessionId: session.id, projectName: "app" });
    const dir = join(ARTIFACTS_DIR, session.id, agent.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "diff.patch"), "diff --git a/x.ts b/x.ts\n@@ -1 +1 @@\n-a\n+b\n+c\n");
    writeFileSync(join(dir, "output.md"), "Implemented the thing");
    getDb().prepare("UPDATE agents SET diff_ref = ?, output_ref = ?, status = 'done' WHERE id = ?").run(join(dir, "diff.patch"), join(dir, "output.md"), agent.id);
    const other = makeSession({ jira: "EVD-9" }).session;
    const evidence = buildEvidenceBundle(session.id);
    expect(evidence.agents).toEqual([{ id: agent.id, project: "app", persona: "builder", status: "done", diffstat: "x.ts +2 -1", outputSummary: "Implemented the thing" }]);
    expect(evidence.linkedTickets).toHaveLength(1);
    expect(evidence.linkedTickets[0]!.key).toBe("EVD-9");
    expect(evidence.linkedTickets[0]!.sessions.map(s => s.sessionId)).toEqual([other.id]);
    expect(evidence.linkedTickets[0]!.sessions[0]!.contract).toBe("# Contract v2");
    expect(evidence.linkedTickets[0]!.sessions[0]!.prs).toHaveLength(1);
  });
});

describe("handoff to a box running `tack __duty-exec` with its own TACK_HOME", () => {
  test("a handoff flips the session's PR and Jira rows after the box acks and builds the shadow session", async () => {
    const { session, pr } = makeSession({ jira: "HND-1" });
    const result = await handOffSession(laptopConfig, session.id);
    expect(result).toEqual({ ok: true, epoch: 1 });
    expect(getSessionPr(pr.id)!.watch_host).toBe("box");
    expect(getWatchHandoff(session.id)).toMatchObject({ state: "watched", epoch: 1, host: "box" });
    expect(getDb().prepare("SELECT watch_host FROM session_jira_tickets WHERE session_id = ?").get(session.id)).toEqual({ watch_host: "box" });
    expect(watchHandoffInFlight(session.id)).toBe(false);

    const box = boxDb();
    try {
      expect(box.query("SELECT id, title, status FROM sessions WHERE id = ?").get(session.id)).toEqual({ id: session.id, title: "Watch me", status: "active" });
      expect(box.query("SELECT id, watch_host FROM session_prs WHERE session_id = ?").all(session.id)).toEqual([{ id: pr.id, watch_host: "box" }]);
      const feedback = box.query("SELECT body_ref FROM pr_feedback WHERE session_pr_id = ?").get(pr.id) as { body_ref: string };
      expect(feedback.body_ref.startsWith(join(boxHome, "artifacts"))).toBe(true);
      expect(readFileSync(feedback.body_ref, "utf8")).toBe("please rename this");
      expect(box.query("SELECT version FROM shared_context WHERE session_id = ? ORDER BY version").all(session.id)).toEqual([{ version: 1 }, { version: 2 }]);
      expect(box.query("SELECT watch_host FROM session_jira_tickets WHERE session_id = ?").get(session.id)).toEqual({ watch_host: "box" });
      const snapshot = box.query("SELECT watch_epoch, snapshot_ref FROM watch_snapshots WHERE session_id = ?").get(session.id) as { watch_epoch: number; snapshot_ref: string };
      expect(snapshot.watch_epoch).toBe(1);
      const stored = JSON.parse(readFileSync(snapshot.snapshot_ref, "utf8")) as StoredWatchSnapshot;
      expect(stored.projectPaths).toEqual({ app: boxRepo });
    } finally { box.close(); }
  });

  test("review-only PRs are reference copies on the box and the laptop leaves them unflipped", async () => {
    const { session: s1 } = makeSession();
    const refPr = makeSession({ review: true });
    getDb().prepare("UPDATE session_prs SET session_id = ?, url = url || 'r' WHERE id = ?").run(s1.id, refPr.pr.id);
    expect(await handOffSession(laptopConfig, s1.id)).toMatchObject({ ok: true });
    expect(getSessionPr(refPr.pr.id)!.watch_host).toBeNull();
    const box = boxDb();
    try { expect(box.query("SELECT watch_host FROM session_prs WHERE id = ?").get(refPr.pr.id)).toEqual({ watch_host: null }); } finally { box.close(); }
  });

  test("an equal-epoch replay is idempotent and keeps what the box changed since", async () => {
    const { session, pr } = makeSession();
    const frame = buildWatchSession(laptopConfig, session.id, 5, "1");
    const first = await sendWatchSession(host, id => ({ ...frame, id }));
    expect(first).toMatchObject({ watchEpoch: 5, snapshotHash: snapshotHash(frame), projectPaths: { app: boxRepo } });
    expect(first.refused).toBeUndefined();
    const write = new Database(join(boxHome, "state.db"));
    try { write.exec(`UPDATE pr_feedback SET decision = 'fixed' WHERE session_pr_id = '${pr.id}'`); } finally { write.close(); }
    const again = await sendWatchSession(host, id => ({ ...frame, id }));
    expect(again).toMatchObject({ watchEpoch: 5, snapshotHash: first.snapshotHash });
    const changed = { ...frame, session: { ...frame.session, title: "Renamed" } };
    const replay = await sendWatchSession(host, id => ({ ...changed, id }));
    expect(replay.refused).toBeUndefined();
    const box = boxDb();
    try {
      expect(box.query("SELECT decision FROM pr_feedback WHERE session_pr_id = ?").get(pr.id)).toEqual({ decision: "fixed" });
      expect(box.query("SELECT title FROM sessions WHERE id = ?").get(session.id)).toEqual({ title: "Renamed" });
    } finally { box.close(); }
  });

  test("a lower epoch is refused and changes nothing", async () => {
    const { session } = makeSession();
    const high = buildWatchSession(laptopConfig, session.id, 9, "1");
    await sendWatchSession(host, id => ({ ...high, id }));
    const low = { ...buildWatchSession(laptopConfig, session.id, 3, "2"), session: { ...high.session, title: "stale" } };
    const ack = await sendWatchSession(host, id => ({ ...low, id }));
    expect(ack.refused).toContain("stale epoch 3");
    expect(ack.watchEpoch).toBe(9);
    const box = boxDb();
    try { expect(box.query("SELECT title FROM sessions WHERE id = ?").get(session.id)).toEqual({ title: "Watch me" }); } finally { box.close(); }
  });

  test("a box that refuses leaves the laptop watching and the session fixable", async () => {
    const { session, pr } = makeSession();
    const refusal = await handOffSession(laptopConfig, session.id, { send: async (_h, frame) => { const f = frame("1"); return { type: "watch_ack", id: "1", sessionId: f.sessionId, watchEpoch: f.watchEpoch, snapshotHash: "", projectPaths: {}, refused: "stale epoch" }; } });
    expect(refusal).toEqual({ ok: false, reason: "devbox box refused the handoff: stale epoch" });
    expect(getSessionPr(pr.id)!.watch_host).toBeNull();
    expect(getWatchHandoff(session.id)!.state).toBe("failed");
    expect(watchHandoffInFlight(session.id)).toBe(false);
  });

  test("an unreachable box leaves the laptop watching and retries with the same epoch", async () => {
    configureGithubExec({ transport: () => ({ send: () => { throw new Error("ssh: no route"); }, next: async () => null, close: () => {} }) });
    const { session, pr } = makeSession();
    const failed = await handOffSession(laptopConfig, session.id);
    expect(failed.ok).toBe(false);
    expect(getSessionPr(pr.id)!.watch_host).toBeNull();
    expect(getWatchHandoff(session.id)).toMatchObject({ state: "failed", epoch: 0 });
    useBox();
    getDb().prepare("DELETE FROM remote_hosts").run();
    expect(await handOffSession(laptopConfig, session.id)).toEqual({ ok: true, epoch: 1 });
  });

  test("an ack for a different snapshot is a failed handoff", async () => {
    const { session, pr } = makeSession();
    const result = await handOffSession(laptopConfig, session.id, { send: async (_h, frame) => { const f = frame("1"); return { type: "watch_ack", id: "1", sessionId: f.sessionId, watchEpoch: f.watchEpoch, snapshotHash: "other", projectPaths: {} }; } });
    expect(result.ok).toBe(false);
    expect(getSessionPr(pr.id)!.watch_host).toBeNull();
  });

  test("the flip is one transaction: a failure while flipping leaves no row flipped", async () => {
    const { session, pr } = makeSession({ jira: "TXN-1" });
    getDb().exec("CREATE TRIGGER zz_block_jira_flip BEFORE UPDATE OF watch_host ON session_jira_tickets BEGIN SELECT RAISE(ABORT, 'no flip'); END");
    try {
      expect(await handOffSession(laptopConfig, session.id)).toEqual({ ok: false, reason: "could not record the handoff: no flip" });
    } finally { getDb().exec("DROP TRIGGER zz_block_jira_flip"); }
    expect(getSessionPr(pr.id)!.watch_host).toBeNull();
    expect(getWatchHandoff(session.id)!.state).toBe("failed");
  });

  test("a crash between ack and flip converges on the next attempt with the same epoch", async () => {
    const { session, pr } = makeSession();
    getDb().prepare("INSERT INTO watch_handoffs (session_id, host, epoch, state, updated_at) VALUES (?, 'box', 4, 'handing_off', ?)").run(session.id, new Date(Date.now() - 10 * 60_000).toISOString());
    expect(watchHandoffInFlight(session.id)).toBe(false);
    expect(await handOffSession(laptopConfig, session.id)).toEqual({ ok: true, epoch: 4 });
    expect(getSessionPr(pr.id)!.watch_host).toBe("box");
  });
});

describe("handoff preconditions", () => {
  test("a busy PR fix blocks the handoff and nothing is sent", async () => {
    const { session, pr } = makeSession();
    const agent = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr.id });
    setAgentStatus(agent.id, "running");
    let sent = 0;
    const result = await handOffSession(laptopConfig, session.id, { send: async () => { sent++; throw new Error("unreachable"); } });
    expect(result).toEqual({ ok: false, reason: "a PR fix is running or awaiting its post-fix" });
    expect(sent).toBe(0);
    expect(getWatchHandoff(session.id)).toBeNull();
  });

  test("fix starts are refused while a handoff is in flight and allowed again once it fails", async () => {
    const { session, pr } = makeSession();
    let during: Error | null = null;
    const result = await handOffSession(laptopConfig, session.id, { send: async () => {
      try { await spawnPrFixAgent(session, pr, { name: "app", path: "/x", description: "d" }, laptopConfig, { origin: "supervisor", conflict: false, baseBranch: null, title: null }); }
      catch (error) { during = error as Error; }
      throw new Error("box went away");
    } });
    expect(result.ok).toBe(false);
    expect(during!.message).toContain("being handed off");
    expect(watchHandoffInFlight(session.id)).toBe(false);
  });

  test("duties.watch unset means no handoff and nothing changes", async () => {
    const { session, pr } = makeSession();
    const off = { ...laptopConfig, hosts: [{ ...host, duties: { github: true, monitor: false, watch: false } }] } as unknown as TackConfig;
    const noHosts = { ...laptopConfig, hosts: [] } as unknown as TackConfig;
    for (const config of [off, noHosts]) {
      expect(await handOffSession(config, session.id, { send: async () => { throw new Error("must not send"); } })).toEqual({ ok: false, reason: "duties.watch is not enabled" });
      await handOffEligibleSessions(config, [session.id], { send: async () => { throw new Error("must not send"); } });
    }
    expect(getSessionPr(pr.id)!.watch_host).toBeNull();
    expect(getWatchHandoff(session.id)).toBeNull();
  });

  test("the duties pass hands off open sessions with watchable PRs and skips archived and already-watched ones", async () => {
    const open = makeSession(), archived = makeSession();
    getDb().prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(archived.session.id);
    const sentFor: string[] = [];
    const send = async (_h: HostConfig, frame: (id: string) => { sessionId: string; watchEpoch: number }) => {
      const f = frame("1"); sentFor.push(f.sessionId);
      throw new Error("keep failing");
    };
    await handOffEligibleSessions(laptopConfig, [open.session.id, archived.session.id], { send: send as never });
    expect(sentFor).toEqual([open.session.id]);
    await handOffEligibleSessions(laptopConfig, [open.session.id]);
    expect(getSession(open.session.id) && getSessionPr(open.pr.id)!.watch_host).toBe("box");
    sentFor.length = 0;
    await handOffEligibleSessions(laptopConfig, [open.session.id], { send: send as never });
    expect(sentFor).toEqual([]);
  });

  test("a PR in a project without a GitHub repo is refused with a clear reason", async () => {
    const { session } = makeSession();
    const config = { ...laptopConfig, projects: [{ ...laptopConfig.projects[0]!, repo: undefined }] } as unknown as TackConfig;
    const result = await handOffSession(config, session.id);
    expect(result).toEqual({ ok: false, reason: "project app has no GitHub repo, so the devbox can't clone it" });
  });
});

describe("box config overlay", () => {
  const stored = (): StoredWatchSnapshot => ({ config: buildWatchSnapshot(laptopConfig, makeSession({}).session.id), projectPaths: { app: boxRepo } });

  test("snapshot fields win while runtime bins, sandbox paths, connections and baseCache stay the box's", async () => {
    const path = join(root, "overlay-config.ts");
    writeFileSync(path, boxConfig.replace("baseCache: { enabled: false", "baseCache: { enabled: false").replace("runtimes:", `connections: [{ name: "jira", kind: "mcp", mcpServers: [{ name: "Atlassian", command: "box-mcp", env: { TOKEN: "box-secret" } }] }],\n  runtimes:`));
    const base = await loadConfig(path);
    const merged = overlayConfig(base, stored());
    expect(merged.hosts).toEqual([]);
    expect(merged.runtimes.claude?.bin).toBe("/box/bin/claude");
    expect(merged.baseCache.enabled).toBe(false);
    expect(merged.connections).toEqual(base.connections);
    expect(merged.prWatch.maxFixRunsPerDay).toBe(5);
    expect(merged.jira?.connection).toBe("jira");
    expect(merged.agentReuse).toEqual({ enabled: true, maxIdleHours: 6 });
    expect(merged.models.map(m => m.key).sort()).toEqual(["box-model", "sonnet"]);
    expect(merged.personas.find(p => p.name === "fixer")).toMatchObject({ model: ["sonnet"], placement: "local" });
    expect(merged.personas.find(p => p.name === "builder")!.model).toEqual(["box-model"]);
    const app = merged.projects.find(p => p.name === "app")!;
    expect(app).toMatchObject({ path: boxRepo, description: "App", prWatch: { allowAuthors: { bots: ["cursor"], humans: ["alice"] } } });
    expect(app.agentSandbox).toMatchObject({ allowedDomains: ["registry.npmjs.org"], unsandboxedCommands: ["bun install"], readPaths: ["/box/read"], writePaths: ["/box/write"] });
    expect(merged.projects.find(p => p.name === "boxapp")!.path).toBe(boxRepo);
  });

  test("loadConfigForSession is a no-op without a snapshot and overlays with one", async () => {
    const base = { marker: "base", hosts: [host], models: [], personas: [], projects: [], prWatch: {}, agentReuse: {} } as unknown as TackConfig;
    const { session } = makeSession();
    expect(await loadConfigForSession(session.id, async () => base)).toBe(base);
    expect(await loadConfigForSession(undefined, async () => base)).toBe(base);
    const ref = join(root, "laptop-snapshot.json");
    writeFileSync(ref, JSON.stringify(stored()));
    getDb().prepare("INSERT INTO watch_snapshots (session_id, watch_epoch, snapshot_hash, snapshot_ref, updated_at) VALUES (?, 1, 'h', ?, 'now')").run(session.id, ref);
    try {
      const merged = await loadConfigForSession(session.id, async () => base);
      expect(merged.hosts).toEqual([]);
      expect((merged as unknown as { marker: string }).marker).toBe("base");
      expect(merged.personas.map(p => p.name).sort()).toEqual(["fixer", "monitor"]);
    } finally { getDb().prepare("DELETE FROM watch_snapshots WHERE session_id = ?").run(session.id); }
  });
});

test("the box's artifact paths cannot escape its artifacts dir", async () => {
  const { session } = makeSession();
  const frame = buildWatchSession(laptopConfig, session.id, 2, "x");
  const evil = { ...frame, artifacts: [{ rel: "../../escape.txt", content: "x" }] };
  await expect(sendWatchSession(host, id => ({ ...evil, id }))).rejects.toThrow("escapes the artifacts directory");
  expect(existsSync(join(boxHome, "escape.txt"))).toBe(false);
});
