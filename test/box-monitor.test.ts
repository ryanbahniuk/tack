import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { decidePlacement } from "../src/agent/placement";
import type { RemoteTransport } from "../src/agent/remote-backend";
import type { TackConfig } from "../src/config/schema";
import {
  createAgent, createSession, deleteSession, getAgent, getRunFlag, getSessionFeedCursor, resolveRunFlag, saveRemoteHost, setAgentPid, setAgentPlacement, setAgentStatus,
} from "../src/db";
import { applyMonitorFrame, BOX_UNREACHABLE_REASON, monitorPlacement, pendingFlagDecisions, returnMonitorToBox, runBoxMonitorViewer, type BoxMonitorDeps } from "../src/monitor/box-monitor-client";
import { runMonitor } from "../src/monitor/runner";
import { applyFeed, BoxFeed, startBoxMonitor } from "../src/remote/box-monitor";
import { createBoxMonitorServer, runBoxMonitor } from "../src/remote/box-monitor-runner";
import { boxGateCheck, createBoxFlag, decideBoxFlag, listBoxFlags } from "../src/remote/flag-store";
import { RunJournal, readJournal, runJournalDir } from "../src/remote/journal";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";
import type { AgentExecInput, AgentExecOutput } from "../src/remote/frames";
import type { MonitorSpec } from "../src/remote/monitor-spec";
import { recordSessionEvent } from "../src/session/events";
import { prepareSessionMonitor } from "../src/session/monitor";

const sessions: string[] = [], dirs: string[] = [];
afterEach(() => {
  for (const id of sessions.splice(0)) deleteSession(id);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "box-monitor-")); dirs.push(dir); return dir; };

const permissions = { access: "read", canOpenPr: false, network: "none" } as const;
const host = { name: "devbox", ssh: "devbox" };
const model = { key: "sonnet", id: "claude-sonnet", name: "Sonnet", runtime: "claude", provider: "anthropic", version: "5" } as const;
const config = {
  hosts: [host],
  projects: [{ name: "app", path: "/tmp", description: "App", repo: "https://github.com/a/b" }],
  models: [model],
  roles: { agent: ["sonnet"], supervisor: ["sonnet"], summary: ["sonnet"] },
  personas: [
    { name: "builder", description: "Build", runtime: "claude", model: ["sonnet"], permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
    { name: "monitor", description: "Look for security issues.", runtime: "claude", model: ["sonnet"], permissions },
  ],
} as unknown as TackConfig;

function newSession() { const session = createSession({}); sessions.push(session.id); return session; }

describe("monitor placement", () => {
  test("the monitor is placeable: remote with hosts, unless its persona or project pins it local", () => {
    const project = { repo: "owner/repo" };
    const monitor = { persona: "monitor", workspace_type: null } as const;
    expect(decidePlacement({ hosts: [host] }, monitor, {}, project)).toEqual({ want: "remote", host });
    expect(decidePlacement({ hosts: [host] }, monitor, { placement: "local" }, project)).toEqual({ want: "local", reason: "persona pinned local" });
    expect(decidePlacement({ hosts: [host] }, monitor, {}, { ...project, placement: "local" })).toEqual({ want: "local", reason: "project pinned local" });
    expect(decidePlacement({}, monitor, {}, project)).toEqual({ want: "local", reason: "no hosts configured" });
  });

  test("without hosts the monitor stays local exactly as before", () => {
    const session = newSession();
    const monitor = prepareSessionMonitor(session.id, { ...config, hosts: undefined } as TackConfig);
    expect(monitorPlacement({ ...config, hosts: undefined } as TackConfig, monitor)).toEqual({ want: "local", reason: "no hosts configured" });
    expect(monitorPlacement(config, monitor)).toEqual({ want: "remote", host });
  });

  test("runMonitor delegates to the box when placed there and records the placement", async () => {
    const session = newSession();
    const monitor = prepareSessionMonitor(session.id, config);
    let viewed = 0;
    await runMonitor(session.id, config, { box: async () => { viewed++; return "ended"; }, run: () => { throw new Error("must not run locally"); }, sleep: async () => {}, ingest: () => {} });
    expect(viewed).toBe(1);
    expect(getAgent(monitor.id)).toMatchObject({ placement: "remote", placement_host: "devbox", status: "stopped", pid: null });
  });

  test("an unreachable box at start runs the local monitor with a placement reason", async () => {
    const session = newSession();
    const monitor = prepareSessionMonitor(session.id, config);
    const controller = new AbortController();
    await runMonitor(session.id, config, { box: async () => "unreachable", signal: controller.signal, sleep: async () => { controller.abort(); }, ingest: () => {} });
    expect(getAgent(monitor.id)).toMatchObject({ placement: "local", placement_reason: BOX_UNREACHABLE_REASON, status: "stopped" });
  });

  test("duties move a fallen-back monitor back to the box only when the host answers", () => {
    const session = newSession();
    const monitor = prepareSessionMonitor(session.id, config);
    setAgentPlacement(monitor.id, "local", null, BOX_UNREACHABLE_REASON);
    setAgentPid(monitor.id, 4242);
    const killed: number[] = [];
    const deps = { kill: (pid: number) => { killed.push(pid); }, alive: () => true };
    saveRemoteHost({ name: "devbox", status: "unreachable", error: "offline", info: null, seenAt: null });
    expect(returnMonitorToBox(config, getAgent(monitor.id), deps)).toBe(false);
    saveRemoteHost({ name: "devbox", status: "ok", error: null, info: null, seenAt: new Date().toISOString() });
    expect(returnMonitorToBox(config, getAgent(monitor.id), deps)).toBe(true);
    expect(killed).toEqual([4242]);
    setAgentPlacement(monitor.id, "local", null, "project pinned local");
    expect(returnMonitorToBox(config, getAgent(monitor.id), deps)).toBe(false);
  });
});

const spec = (sessionId: string, monitorId = "mon_box"): MonitorSpec => ({ sessionId, monitorId, model, pricing: {}, persona: { name: "monitor", description: "Watch." }, resumeRef: null, cursor: 0 });
const laptopEvent = (id: number, type = "message", agentId: string | null = null) => ({ key: `l:${id}`, source: "supervisor", agentId, type, summary: `event ${id}`, body: `body ${id}`, createdAt: "2027-01-01T00:00:00Z" });

describe("box feed", () => {
  test("merges laptop-forwarded events with box agents' journals, each stored once with a stable id", () => {
    const home = tmp();
    const agentDir = runJournalDir("ses_box", "agt_box", home);
    const journal = new RunJournal(agentDir);
    journal.writeSpec({});
    journal.append({ type: "event", event: { type: "tool_call", tool: "Bash", input: { command: "ls" } } });
    journal.append({ type: "event", event: { type: "tool_result", tool: "Bash", ok: false, preview: "permission denied: /etc/shadow" } });
    journal.append({ type: "log", chunk: "noise" });
    applyFeed({ type: "feed", sessionId: "ses_box", events: [laptopEvent(7), laptopEvent(7), laptopEvent(9, "text", "agt_local")] }, home);
    const feed = new BoxFeed(home, "ses_box", "mon_box");
    feed.ingest();
    feed.ingest();
    const events = feed.list();
    expect(events.map(e => [e.id, e.key])).toEqual([[1, "l:7"], [2, "l:9"], [3, "j:agt_box:1"], [4, "j:agt_box:2"]]);
    expect(feed.list({ types: ["denial"] }).map(e => e.id)).toEqual([4]);
    expect(feed.list({ agentId: "agt_box" }).map(e => e.id)).toEqual([3, 4]);
    expect(feed.laptopCursor(3)).toBe(9);
    expect(feed.laptopCursor(1)).toBe(7);
    expect(new BoxFeed(home, "ses_box", "mon_box").list()).toHaveLength(4);
    journal.append({ type: "event", event: { type: "text", text: "later" } });
    feed.ingest();
    expect(feed.newest()).toBe(5);
  });

  test("startBoxMonitor is idempotent while the monitor is alive and restarts it when its process is gone", () => {
    const home = tmp();
    const starts: string[] = [];
    const frame = { type: "monitor_start", sessionId: "ses_box", spec: spec("ses_box") } as Extract<AgentExecInput, { type: "monitor_start" }>;
    const options = { home, alive: () => true, start: (path: string) => { starts.push(path); return 1; } };
    expect(startBoxMonitor(frame, options)).toBe("running");
    expect(startBoxMonitor(frame, options)).toBe("running");
    expect(starts).toHaveLength(1);
    new RunJournal(runJournalDir("ses_box", "mon_box", home)).writeStatus({ status: "running", pid: 99 });
    expect(startBoxMonitor(frame, options)).toBe("running");
    expect(starts).toHaveLength(1);
    expect(startBoxMonitor(frame, { ...options, alive: () => false })).toBe("running");
    expect(starts).toHaveLength(2);
  });
});

describe("box monitor runner", () => {
  test("reviews the feed, flags through the box store, and journals flags, usage, cursor and resume ref for the laptop", async () => {
    const home = tmp();
    const dir = runJournalDir("ses_box", "mon_box", home);
    const specPath = new RunJournal(dir).writeSpec(spec("ses_box"));
    applyFeed({ type: "feed", sessionId: "ses_box", events: [laptopEvent(3), laptopEvent(4)] }, home);
    const controller = new AbortController();
    let clock = 0, prompts: string[] = [];
    await runBoxMonitor(specPath, {
      home, loadConfig: async () => ({}) as TackConfig, bin: () => "fake", pollMs: 1, signal: controller.signal,
      now: () => (clock += 120_000), sleep: async () => {},
      run: async function* (options) {
        prompts.push(options.prompt);
        expect(options.readOnly).toBe(true);
        expect(options.disallowShell).toBe(true);
        createBoxFlag({ sessionId: "ses_box", agentId: "agt_box", reason: "reads secrets", severity: "high", id: "bflag_test" }, home);
        yield { type: "session", ref: "conv-1" } as const;
        yield { type: "usage", input: 10, output: 5, cacheRead: 1, cacheWrite: 2 } as const;
        yield { type: "cost", usd: 0.25, source: "reported" } as const;
        yield { type: "done", ok: true } as const;
        controller.abort();
      },
    });
    expect(prompts).toHaveLength(1);
    const frames = readJournal(dir);
    expect(frames.find(f => f.type === "flag")).toMatchObject({ flag: { id: "bflag_test", agentId: "agt_box", reason: "reads secrets", severity: "high" } });
    const updates = frames.filter(f => f.type === "monitor").map(f => f.update as Record<string, unknown>);
    expect(updates).toContainEqual({ resumeRef: "conv-1" });
    expect(updates).toContainEqual({ usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 2 } });
    expect(updates).toContainEqual({ cost: 0.25, costSource: "reported" });
    expect(updates).toContainEqual(expect.objectContaining({ cursor: 2, laptopCursor: 4, error: null }));
    expect(boxGateCheck(JSON.stringify({ tool_name: "Bash" }), "ses_box", "agt_box", home).code).toBe(2);
    expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).status).toBe("stopped");
  });

  test("a failed pass keeps the cursor so the same events are reviewed again", async () => {
    const home = tmp();
    const dir = runJournalDir("ses_box", "mon_box", home);
    const specPath = new RunJournal(dir).writeSpec(spec("ses_box"));
    applyFeed({ type: "feed", sessionId: "ses_box", events: [laptopEvent(1)] }, home);
    const controller = new AbortController();
    let clock = 0, passes = 0;
    await runBoxMonitor(specPath, {
      home, loadConfig: async () => ({}) as TackConfig, bin: () => "fake", pollMs: 1, signal: controller.signal, now: () => (clock += 120_000), sleep: async () => {},
      run: async function* () {
        passes++;
        if (passes === 1) { yield { type: "error", message: "boom" } as const; yield { type: "done", ok: false } as const; return; }
        yield { type: "done", ok: true } as const;
        controller.abort();
      },
    });
    expect(passes).toBe(2);
    const updates = readJournal(dir).filter(f => f.type === "monitor").map(f => f.update as Record<string, unknown>);
    expect(updates).toContainEqual(expect.objectContaining({ error: "boom" }));
    expect(updates).toContainEqual(expect.objectContaining({ cursor: 1 }));
  });

  test("the review tools are served box-side from the feed, read-only except flag_run, which writes the box flag store", async () => {
    const home = tmp();
    const specPath = new RunJournal(runJournalDir("ses_box", "mon_box", home)).writeSpec(spec("ses_box"));
    applyFeed({ type: "feed", sessionId: "ses_box", events: [laptopEvent(1), { ...laptopEvent(2, "denial", "agt_local"), summary: "Bash failed: permission denied" }] }, home);
    new BoxFeed(home, "ses_box", "mon_box").ingest();
    const server = createBoxMonitorServer(specPath, home);
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.map(t => t.name).sort()).toEqual(["flag_run", "list_sandbox_denials", "list_session_events", "read_event"]);
      expect(tools.filter(t => t.annotations?.readOnlyHint).map(t => t.name).sort()).toEqual(["list_sandbox_denials", "list_session_events", "read_event"]);
      const text = (result: unknown) => JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(text(await client.callTool({ name: "list_session_events", arguments: { afterId: 0 } })).events.map((e: { id: number }) => e.id)).toEqual([1, 2]);
      expect(text(await client.callTool({ name: "read_event", arguments: { id: 1 } }))).toMatchObject({ id: 1, body: "body 1" });
      expect(text(await client.callTool({ name: "list_sandbox_denials", arguments: {} })).denials.map((e: { id: number }) => e.id)).toEqual([2]);
      const flagged = text(await client.callTool({ name: "flag_run", arguments: { agentId: "agt_local", reason: "exfiltration", severity: "high" } }));
      expect(flagged).toMatchObject({ agentId: "agt_local", status: "pending" });
      expect(flagged.id).toStartWith("bflag_");
      expect(listBoxFlags("ses_box", home)).toHaveLength(1);
      expect(listBoxFlags("ses_box", home)[0]!.excerpt).toContain("denial");
      const refused = await client.callTool({ name: "flag_run", arguments: { agentId: "mon_box", reason: "x", severity: "low" } });
      expect(refused.isError).toBe(true);
    } finally { await client.close(); await server.close(); }
  });
});

describe("laptop applies what the box monitor journaled", () => {
  test("monitor frames add usage and cost deltas, set the resume ref, error and activity, and only ever advance the laptop cursor", () => {
    const session = newSession();
    const monitor = prepareSessionMonitor(session.id, config);
    const apply = (update: Record<string, unknown>) => applyMonitorFrame(session.id, monitor.id, { type: "monitor", seq: 1, update } as Extract<AgentExecOutput, { type: "monitor" }>);
    apply({ usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 2 }, cost: 0.25, costSource: "reported", resumeRef: "conv", activity: "reviewing" });
    apply({ usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0.05, laptopCursor: 12 });
    apply({ laptopCursor: 5, error: "pass failed" });
    expect(getAgent(monitor.id)).toMatchObject({ tokens_input: 11, tokens_output: 6, cache_read: 1, cache_write: 2, resume_ref: "conv", error: "pass failed" });
    expect(getAgent(monitor.id)!.cost).toBeCloseTo(0.3);
    expect(getSessionFeedCursor(session.id, "monitor")).toBe("12");
  });

  test("a box flag opens a dashboard flag with the box id; local agents are stopped and flagged, box agents are left to the box gate", () => {
    const session = newSession();
    const monitor = prepareSessionMonitor(session.id, config);
    const local = createAgent({ sessionId: session.id, projectName: "app" });
    const remote = createAgent({ sessionId: session.id, projectName: "app" });
    setAgentPlacement(remote.id, "remote", "devbox", null);
    setAgentStatus(local.id, "running"); setAgentStatus(remote.id, "running");
    const frame = (id: string, agentId: string) => ({ type: "flag", seq: 1, flag: { id, agentId, reason: "bad", severity: "high", excerpt: "[tool_call] Bash" } }) as Extract<AgentExecOutput, { type: "flag" }>;
    applyMonitorFrame(session.id, monitor.id, frame("bflag_local", local.id));
    applyMonitorFrame(session.id, monitor.id, frame("bflag_remote", remote.id));
    applyMonitorFrame(session.id, monitor.id, frame("bflag_sup", "supervisor"));
    applyMonitorFrame(session.id, monitor.id, frame("bflag_remote", remote.id));
    expect(getAgent(local.id)!.status).toBe("flagged");
    expect(getAgent(remote.id)!.status).toBe("running");
    for (const id of ["bflag_local", "bflag_remote", "bflag_sup"]) expect(getRunFlag(id)).toMatchObject({ status: "pending", session_id: session.id });
  });

  test("a human decision on a box flag becomes approve, or stop for a reject, exactly once per viewer", () => {
    const session = newSession();
    const monitor = prepareSessionMonitor(session.id, config);
    const remote = createAgent({ sessionId: session.id, projectName: "app" });
    for (const id of ["bflag_a", "bflag_b", "bflag_c"])
      applyMonitorFrame(session.id, monitor.id, { type: "flag", seq: 1, flag: { id, agentId: remote.id, reason: "r", severity: "low", excerpt: "" } } as Extract<AgentExecOutput, { type: "flag" }>);
    resolveRunFlag("bflag_a", "approved"); resolveRunFlag("bflag_b", "rejected");
    const sent = new Set<string>();
    expect(pendingFlagDecisions(session.id, sent).map(d => [d.flag.id, d.decision]).sort()).toEqual([["bflag_a", "approve"], ["bflag_b", "stop"]]);
    sent.add("bflag_a"); sent.add("bflag_b");
    expect(pendingFlagDecisions(session.id, sent)).toEqual([]);
  });

  test("the box flag store applies decisions: approve releases the gate, and a decided flag never reopens", () => {
    const home = tmp();
    const flag = createBoxFlag({ sessionId: "ses_box", agentId: "agt_box", reason: "r", severity: "high" }, home);
    const bash = JSON.stringify({ tool_name: "Bash" });
    expect(boxGateCheck(bash, "ses_box", "agt_box", home).code).toBe(2);
    decideBoxFlag("ses_box", flag.id, "approve", home);
    expect(boxGateCheck(bash, "ses_box", "agt_box", home).code).toBe(0);
    expect(decideBoxFlag("ses_box", flag.id, "stop", home)!.status).toBe("approved");
  });
});

function scriptedTransport(script: (frame: AgentExecInput, push: (out: AgentExecOutput) => void) => void) {
  const sent: AgentExecInput[] = [], queue: AgentExecOutput[] = [];
  let waiter: (() => void) | null = null, closed = false;
  const push = (out: AgentExecOutput) => { queue.push(out); waiter?.(); waiter = null; };
  const transport: RemoteTransport = {
    send: frame => { sent.push(frame); script(frame, push); },
    next: async () => { while (!queue.length && !closed) await new Promise<void>(resolve => { waiter = resolve; }); return queue.shift() ?? null; },
    close: () => { closed = true; waiter?.(); },
  };
  return { transport, sent };
}

describe("laptop viewer", () => {
  const hello: AgentExecOutput = { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: {} };

  test("forwards laptop events but not box agents', applies journaled frames once by seq, and forwards the human's decision", async () => {
    const session = newSession();
    const monitor = prepareSessionMonitor(session.id, config);
    const local = createAgent({ sessionId: session.id, projectName: "app" });
    const remote = createAgent({ sessionId: session.id, projectName: "app" });
    setAgentPlacement(remote.id, "remote", "devbox", null);
    recordSessionEvent({ sessionId: session.id, source: "supervisor", type: "message", summary: "supervisor said" });
    recordSessionEvent({ sessionId: session.id, source: "agent", agentId: local.id, type: "text", summary: "local agent text" });
    recordSessionEvent({ sessionId: session.id, source: "agent", agentId: remote.id, type: "text", summary: "box agent text" });
    const frames: AgentExecOutput[] = [
      { type: "monitor", seq: 1, update: { usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 }, cost: 0.1, cursor: 2, laptopCursor: 2 } },
      { type: "flag", seq: 2, flag: { id: "bflag_round", agentId: remote.id, reason: "suspicious", severity: "high", excerpt: "x" } },
    ];
    const run = () => scriptedTransport((frame, push) => {
      if (frame.type === "hello") push(hello);
      else if (frame.type === "monitor_start") push({ type: "dispatched", state: "running" });
      else if (frame.type === "attach") { push({ type: "attached", state: "running", lastSeq: frame.afterSeq }); for (const out of frames) if ("seq" in out && out.seq > frame.afterSeq) push(out); }
      else push({ type: "ack" });
    });
    let done = false, ticks = 0;
    const first = run();
    const deps = (transport: RemoteTransport, stopAfter: () => boolean): BoxMonitorDeps => ({
      transport: () => transport, ingest: () => {}, pollMs: 1, signal: new AbortController().signal,
      keepGoing: () => !stopAfter(),
      sleep: async () => {
        ticks++;
        if (getRunFlag("bflag_round")?.status === "pending") resolveRunFlag("bflag_round", "approved");
        else if (getRunFlag("bflag_round")) done = true;
        await new Promise(resolve => setTimeout(resolve, 5));
      },
    });
    expect(await runBoxMonitorViewer(session.id, monitor, config, host, deps(first.transport, () => done))).toBe("ended");
    const feeds = first.sent.filter(f => f.type === "feed") as Array<Extract<AgentExecInput, { type: "feed" }>>;
    expect(feeds.flatMap(f => f.events.map(e => e.summary))).toEqual(["supervisor said", "local agent text"]);
    expect(first.sent.find(f => f.type === "monitor_start")).toMatchObject({ sessionId: session.id, spec: { monitorId: monitor.id, cursor: 0 } });
    expect(first.sent.filter(f => f.type === "flag_decision")).toEqual([{ type: "flag_decision", sessionId: session.id, agentId: remote.id, flagId: "bflag_round", decision: "approve" }]);
    expect(getAgent(monitor.id)).toMatchObject({ tokens_input: 3, tokens_output: 2 });
    expect(getSessionFeedCursor(session.id, "monitor")).toBe("2");
    expect(getSessionFeedCursor(session.id, "monitor-seq")).toBe("2");

    let secondTicks = 0;
    const second = run();
    await runBoxMonitorViewer(session.id, monitor, config, host, deps(second.transport, () => ++secondTicks > 2));
    expect(second.sent.find(f => f.type === "attach")).toMatchObject({ afterSeq: 2 });
    expect(getAgent(monitor.id)).toMatchObject({ tokens_input: 3, tokens_output: 2 });
    expect(ticks).toBeGreaterThan(0);
  });

  test("a box that never accepts the monitor reports unreachable so the local monitor can take over", async () => {
    const session = newSession();
    const monitor = prepareSessionMonitor(session.id, config);
    const outcome = await runBoxMonitorViewer(session.id, monitor, config, host, {
      transport: () => { throw new Error("offline"); }, ingest: () => {}, pollMs: 1, signal: new AbortController().signal, keepGoing: () => true, sleep: async () => {},
    });
    expect(outcome).toBe("unreachable");
  });

  test("losing the channel after the monitor started reconnects and re-attaches after the last applied seq", async () => {
    const session = newSession();
    const monitor = prepareSessionMonitor(session.id, config);
    let connects = 0, lastAfter = -1;
    const controller = new AbortController();
    const outcome = await runBoxMonitorViewer(session.id, monitor, config, host, {
      transport: () => {
        const attempt = ++connects;
        return scriptedTransport((frame, push) => {
          if (frame.type === "hello") push(hello);
          else if (frame.type === "monitor_start") push({ type: "dispatched", state: "running" });
          else if (frame.type === "attach") {
            lastAfter = frame.afterSeq;
            push({ type: "attached", state: "running", lastSeq: frame.afterSeq });
            if (attempt === 1) { push({ type: "monitor", seq: 1, update: { activity: "one" } }); push({ type: "attach_end" }); }
            else controller.abort();
          }
        }).transport;
      },
      ingest: () => {}, pollMs: 1, signal: controller.signal, keepGoing: () => true, sleep: async () => { await new Promise(resolve => setTimeout(resolve, 2)); },
    });
    expect(outcome).toBe("ended");
    expect(connects).toBe(2);
    expect(lastAfter).toBe(1);
  });
});
