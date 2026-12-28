import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { TackConfig } from "../src/config/schema";
import { createSession, deleteSession, getAgent, getDb, listAgents, setAgentPid, setSessionStatus } from "../src/db";
import { ensureSessionMonitor, ensureSessionMonitorQuietly, monitorPassDue, monitorProcess, monitorReadPosition, runMonitor, type MonitorDeps } from "../src/monitor/runner";
import { CONTEXT_DIR, WORKTREES_DIR } from "../src/paths";
import type { AgentEvent, RunOptions } from "../src/runtimes/types";
import { recordSessionEvent } from "../src/session/events";
import { archiveSession, deleteSession as deleteSessionFully, stopSession, unarchiveSession } from "../src/session/lifecycle";
import { prepareSessionMonitor } from "../src/session/monitor";

const sessions: string[] = [];
const children: Array<{ kill(): void }> = [];
afterEach(() => {
  for (const child of children.splice(0)) { try { child.kill(); } catch {} }
  for (const id of sessions.splice(0)) deleteSession(id);
});

const permissions = { access: "read", canOpenPr: false, network: "none" } as const;
const config = {
  projects: [{ name: "app", path: "/tmp", description: "App" }],
  models: [{ key: "sonnet", id: "claude-sonnet", name: "Sonnet", runtime: "claude", provider: "anthropic", version: "5" }],
  roles: { agent: ["sonnet"], supervisor: ["sonnet"], summary: ["sonnet"] },
  personas: [
    { name: "builder", description: "Build", runtime: "claude", model: ["sonnet"], permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
    { name: "monitor", description: "Look for security issues.", runtime: "claude", model: ["sonnet"], permissions },
  ],
} as unknown as TackConfig;

function newSession() {
  const session = createSession({});
  sessions.push(session.id);
  return session;
}
const event = (sessionId: string, summary: string) => recordSessionEvent({ sessionId, source: "supervisor", type: "message", summary })!;
const sleeper = () => { const child = Bun.spawn(["sleep", "30"]); children.push(child); return child.pid; };

test("passes wait for a quiet window, are capped so a busy feed is still reviewed, and are spaced a minute apart", () => {
  expect(monitorPassDue({ now: 5_000, firstPendingAt: 0, lastChangeAt: 0, lastPassAt: null })).toBe(false);
  expect(monitorPassDue({ now: 10_000, firstPendingAt: 0, lastChangeAt: 0, lastPassAt: null })).toBe(true);
  expect(monitorPassDue({ now: 59_000, firstPendingAt: 0, lastChangeAt: 58_000, lastPassAt: null })).toBe(false);
  expect(monitorPassDue({ now: 60_000, firstPendingAt: 0, lastChangeAt: 59_000, lastPassAt: null })).toBe(true);
  expect(monitorPassDue({ now: 100_000, firstPendingAt: 50_000, lastChangeAt: 50_000, lastPassAt: 70_000 })).toBe(false);
  expect(monitorPassDue({ now: 130_000, firstPendingAt: 50_000, lastChangeAt: 50_000, lastPassAt: 70_000 })).toBe(true);
});

test("ensureSessionMonitor keeps exactly one monitor per session and respawns it only when its process is gone", () => {
  const session = newSession();
  const spawned: string[] = [];
  let pid = 0;
  const spawn = (id: string) => { spawned.push(id); pid = sleeper(); return pid; };
  const first = ensureSessionMonitor(session.id, config, { spawn })!;
  const second = ensureSessionMonitor(session.id, config, { spawn })!;
  expect(first).toMatchObject({ spawned: true, pid });
  expect(second).toMatchObject({ agentId: first.agentId, spawned: false, pid });
  expect(spawned).toEqual([session.id]);
  expect(listAgents(session.id).filter(a => a.persona === "monitor")).toHaveLength(1);
  setAgentPid(first.agentId, 999_999_99);
  expect(ensureSessionMonitor(session.id, config, { spawn, alive: () => false })!.spawned).toBe(true);
  expect(spawned).toHaveLength(2);
  setSessionStatus(session.id, "archived");
  expect(ensureSessionMonitor(session.id, config, { spawn })).toBeNull();
});

test("lifecycle hooks start the monitor once, and are skipped while the test guard is set", () => {
  const session = newSession();
  const original = monitorProcess.spawn;
  const spawned: string[] = [];
  monitorProcess.spawn = (id) => { spawned.push(id); return sleeper(); };
  try {
    ensureSessionMonitorQuietly(session.id, config);
    expect(spawned).toEqual([]);
    process.env.TACK_MONITOR_DISABLED = "0";
    ensureSessionMonitorQuietly(session.id, config);
    ensureSessionMonitorQuietly(session.id, config);
    expect(spawned).toEqual([session.id]);
  } finally {
    process.env.TACK_MONITOR_DISABLED = "1";
    monitorProcess.spawn = original;
  }
});

test("stop, archive and delete kill the monitor process; unarchive starts it again", async () => {
  const original = monitorProcess.spawn;
  monitorProcess.spawn = () => sleeper();
  process.env.TACK_MONITOR_DISABLED = "0";
  try {
    const exits = async (pid: number | null) => {
      for (let i = 0; i < 50 && pid; i++) { try { process.kill(pid, 0); } catch { return true; } await Bun.sleep(20); }
      return false;
    };
    const stopped = newSession();
    const a = ensureSessionMonitor(stopped.id, config)!;
    stopSession(stopped.id);
    expect(await exits(a.pid)).toBe(true);

    const archived = newSession();
    const b = ensureSessionMonitor(archived.id, config)!;
    archiveSession(archived.id);
    expect(await exits(b.pid)).toBe(true);
    unarchiveSession(archived.id, config);
    const revived = getAgent(b.agentId)!;
    expect(revived.pid).not.toBe(b.pid);
    expect(await exits(revived.pid)).toBe(false);

    const deleted = createSession({});
    const c = ensureSessionMonitor(deleted.id, config)!;
    deleteSessionFully(deleted.id);
    expect(await exits(c.pid)).toBe(true);
  } finally {
    process.env.TACK_MONITOR_DISABLED = "1";
    monitorProcess.spawn = original;
  }
});

function harness(sessionId: string, script: (clock: number) => void, outcome: (pass: number) => boolean = () => true) {
  const runs: RunOptions[] = [];
  const passTimes: number[] = [];
  const controller = new AbortController();
  let clock = 0;
  const deps: Partial<MonitorDeps> = {
    now: () => clock,
    sleep: async (ms) => { clock += ms; script(clock); },
    bin: () => "claude",
    ingest: () => {},
    signal: controller.signal,
    run: async function* (options: RunOptions): AsyncGenerator<AgentEvent> {
      runs.push(options);
      passTimes.push(clock);
      yield { type: "session", ref: "monitor-conv" };
      yield { type: "usage", input: 10, output: 5, cacheRead: 1, cacheWrite: 0 };
      yield { type: "cost", usd: 0.25, source: "pricing" };
      const ok = outcome(runs.length);
      if (!ok) yield { type: "error", message: "rate limited" };
      yield { type: "done", ok };
    },
  };
  return { runs, passTimes, controller, deps, at: () => clock };
}

test("the runner batches new events, advances its read position after a successful pass, and records cost on the monitor row", async () => {
  const session = newSession();
  const monitor = prepareSessionMonitor(session.id, config);
  const first = event(session.id, "one more");
  event(session.id, "two");
  let third = 0;
  const h = harness(session.id, (clock) => {
    if (clock === 4_000) third = event(session.id, "three").id;
    if (clock >= 200_000) h.controller.abort();
  });
  await runMonitor(session.id, config, h.deps);
  expect(h.passTimes).toEqual([14_000]);
  expect(h.runs[0]!.prompt).toContain(`Review session events #${first.id} through #${third}`);
  expect(monitorReadPosition(session.id)).toBe(third);
  const row = getAgent(monitor.id)!;
  expect(row).toMatchObject({ resume_ref: "monitor-conv", tokens_input: 10, tokens_output: 5, cost: 0.25, status: "stopped", pid: null });
  const opts = h.runs[0]!;
  expect(opts.cwd.startsWith(CONTEXT_DIR)).toBe(true);
  expect(opts.cwd.startsWith(WORKTREES_DIR)).toBe(false);
  expect(opts).toMatchObject({ readOnly: true, disallowShell: true, agentSandbox: true, resume: false });
  expect(opts.mcpServers!.map(s => s.name)).toEqual(["tack"]);
  expect(opts.mcpServers![0]!.args.slice(-3)).toEqual(["__mcp", session.id, monitor.id]);
  expect(readFileSync(opts.contextFile!, "utf8")).toContain("Look for security issues.");
  expect(getDb().query("SELECT COUNT(*) AS n FROM primary_worktree_locks WHERE session_id = ?").get(session.id)).toEqual({ n: 0 });
});

test("a steady stream of events gets at most one pass per minute, and later passes resume the monitor's conversation", async () => {
  const session = newSession();
  prepareSessionMonitor(session.id, config);
  event(session.id, "start");
  const h = harness(session.id, (clock) => {
    if (clock <= 150_000 && clock % 4_000 === 0) event(session.id, `tick ${clock}`);
    if (clock >= 190_000) h.controller.abort();
  });
  await runMonitor(session.id, config, h.deps);
  expect(h.passTimes).toEqual([60_000, 124_000, 184_000]);
  expect(h.runs.map(r => r.resume)).toEqual([false, true, true]);
  expect(h.runs.slice(1).every(r => r.sessionRef === "monitor-conv")).toBe(true);
});

test("a failed pass keeps the read position so the next pass reviews the same events again", async () => {
  const session = newSession();
  const monitor = prepareSessionMonitor(session.id, config);
  const only = event(session.id, "one");
  const h = harness(session.id, (clock) => { if (clock >= 100_000) h.controller.abort(); }, (pass) => pass > 1);
  await runMonitor(session.id, config, h.deps);
  expect(h.passTimes).toEqual([10_000, 70_000]);
  expect(h.runs.map(r => r.prompt.match(/#\d+ through #\d+/)![0])).toEqual([`#${only.id} through #${only.id}`, `#${only.id} through #${only.id}`]);
  expect(monitorReadPosition(session.id)).toBe(only.id);
  expect(getAgent(monitor.id)?.error).toBeNull();
});

test("the runner exits when the session is archived or another process takes over the monitor row", async () => {
  const archived = newSession();
  const m1 = prepareSessionMonitor(archived.id, config);
  const h1 = harness(archived.id, (clock) => { if (clock === 6_000) setSessionStatus(archived.id, "archived"); if (clock > 60_000) h1.controller.abort(); });
  await runMonitor(archived.id, config, h1.deps);
  expect(h1.at()).toBe(6_000);
  expect(getAgent(m1.id)).toMatchObject({ status: "stopped", pid: null });

  const replaced = newSession();
  const m2 = prepareSessionMonitor(replaced.id, config);
  const h2 = harness(replaced.id, (clock) => { if (clock === 4_000) setAgentPid(m2.id, 424242); if (clock > 60_000) h2.controller.abort(); });
  await runMonitor(replaced.id, config, h2.deps);
  expect(h2.at()).toBe(4_000);
  expect(getAgent(m2.id)?.pid).toBe(424242);
});

test("a second runner for the same session exits at once while the first is alive", async () => {
  const session = newSession();
  const monitor = prepareSessionMonitor(session.id, config);
  const other = sleeper();
  setAgentPid(monitor.id, other);
  const h = harness(session.id, () => h.controller.abort());
  await runMonitor(session.id, config, h.deps);
  expect(h.at()).toBe(0);
  expect(getAgent(monitor.id)?.pid).toBe(other);
});
