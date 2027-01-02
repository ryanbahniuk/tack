import { getDb } from "../db";
import { resolveModel, resolvePersona } from "../config/load";
import type { HostConfig, TackConfig } from "../config/schema";
import { decidePlacement, type PlacementDecision } from "../agent/placement";
import { sshAgentTransport, type RemoteTransport } from "../agent/remote-backend";
import { writeRunFlagExcerpt } from "../artifacts/store";
import {
  createRunFlag, getAgent, getRunFlag, getSessionFeedCursor, listRemoteHosts, listSessionEvents, setAgentActivity, setAgentCost, setAgentError,
  setAgentPlacement, setAgentResumeRef, setAgentStatus, setAgentUsage, setRunFlagExcerpt, setSessionFeedCursor,
  SUPERVISOR_FLAG_TARGET, type AgentRow, type RunFlagRow,
} from "../db";
import { billingSource } from "../runtimes";
import type { AgentExecOutput } from "../remote/frames";
import { incompatibility, REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../remote/protocol";
import type { FeedEvent } from "../remote/monitor-spec";
import { stopAgent } from "../session/lifecycle";
import { readEventBody } from "../session/events";
import { isAlive } from "../process/self";
import { MONITOR_CURSOR } from "./runner";


export const BOX_FLAG_PREFIX = "bflag_";
const SEQ_CURSOR = "monitor-seq";
export const BOX_UNREACHABLE_REASON = "box unreachable; monitor runs locally";

export function monitorPlacement(config: TackConfig, monitor: AgentRow): PlacementDecision {
  const persona = resolvePersona(config, monitor.persona ?? "monitor");
  const project = config.projects.find(p => p.name === monitor.project_name) ?? config.projects[0];
  if (!project) return { want: "local", reason: "no project" };
  return decidePlacement(config, monitor, persona, project);
}

export interface BoxMonitorDeps {
  transport: (host: HostConfig) => RemoteTransport;
  sleep: (ms: number) => Promise<void>;
  ingest: (sessionId: string) => void;
  pollMs: number;
  signal: AbortSignal;
  /** Called after each tick; returning false ends the viewer (session archived, pid claim lost). */
  keepGoing: () => boolean;
}

export const defaultBoxMonitorDeps = (signal: AbortSignal, ingest: (sessionId: string) => void, keepGoing: () => boolean): BoxMonitorDeps => ({
  transport: host => sshAgentTransport(host, { onStderr: () => {} }),
  sleep: ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); }),
  ingest, pollMs: 2000, signal, keepGoing,
});

function feedEvent(row: ReturnType<typeof listSessionEvents>[number]): FeedEvent {
  const { body } = row.body_ref ? readEventBody(row) : { body: "" };
  return { key: `l:${row.id}`, source: row.source, agentId: row.agent_id, type: row.type, summary: row.summary, body, createdAt: row.created_at };
}

/** Laptop events the box cannot see itself: everything except box agents' events, which the box reads from their journals. */
export function eventsToForward(sessionId: string, afterId: number, monitorId: string): { events: FeedEvent[]; lastId: number } {
  const rows = listSessionEvents(sessionId, { afterId, excludeAgentIds: [monitorId], limit: 200 });
  const events = rows.filter(row => !row.agent_id || getAgent(row.agent_id)?.placement !== "remote").map(feedEvent);
  return { events, lastId: rows.at(-1)?.id ?? afterId };
}

/** Applies one journaled monitor frame to the laptop database. */
export function applyMonitorFrame(sessionId: string, monitorId: string, frame: Extract<AgentExecOutput, { type: "flag" | "monitor" }>): void {
  if (frame.type === "flag") {
    if (getRunFlag(frame.flag.id)) return;
    applyBoxFlag(sessionId, frame.flag);
    return;
  }
  const update = frame.update, monitor = getAgent(monitorId);
  if (!monitor) return;
  if (update.usage) setAgentUsage(monitorId, { input: monitor.tokens_input + update.usage.input, output: monitor.tokens_output + update.usage.output, cacheRead: monitor.cache_read + update.usage.cacheRead, cacheWrite: monitor.cache_write + update.usage.cacheWrite });
  if (update.cost !== undefined) setAgentCost(monitorId, monitor.cost + update.cost, (update.costSource ?? "reported") as Parameters<typeof setAgentCost>[2]);
  if (update.resumeRef) setAgentResumeRef(monitorId, update.resumeRef);
  if (update.laptopCursor !== undefined) setSessionFeedCursor(sessionId, MONITOR_CURSOR, String(Math.max(Number(getSessionFeedCursor(sessionId, MONITOR_CURSOR) ?? 0) || 0, update.laptopCursor)));
  if (update.error !== undefined) setAgentError(monitorId, update.error);
  if (update.activity) setAgentActivity(monitorId, update.activity);
}

function applyBoxFlag(sessionId: string, flag: { id: string; agentId: string; reason: string; severity: string; excerpt: string }): void {
  const supervisor = flag.agentId === SUPERVISOR_FLAG_TARGET;
  const target = supervisor ? null : getAgent(flag.agentId);
  if (target && target.placement !== "remote") {
    stopAgent(target.id);
    setAgentStatus(target.id, "flagged");
  }
  const row = createRunFlag({ id: flag.id, sessionId, agentId: flag.agentId, reason: flag.reason, severity: flag.severity });
  if (flag.excerpt) setRunFlagExcerpt(row.id, writeRunFlagExcerpt(sessionId, row.id, flag.excerpt));
}

/** Box-made flags whose human decision the box has not been told about. Approve lets the box gate pass; Stop also cancels the run. */
export function pendingFlagDecisions(sessionId: string, sent: Set<string>): Array<{ flag: RunFlagRow; decision: "approve" | "stop" }> {
  const rows = getDb().prepare(`SELECT * FROM run_flags WHERE session_id = ? AND id LIKE ? AND status != 'pending'`).all(sessionId, `${BOX_FLAG_PREFIX}%`) as RunFlagRow[];
  return rows.filter(flag => !sent.has(flag.id)).map(flag => ({ flag, decision: flag.status === "rejected" ? "stop" as const : "approve" as const }));
}

function reachable(host: HostConfig): boolean {
  return listRemoteHosts().find(row => row.name === host.name)?.status === "ok";
}

export type ViewerOutcome = "unreachable" | "ended";

/** The laptop half of a box monitor: starts it, forwards feed events and flag decisions, and applies what it journals. Returns "unreachable" only when the box never accepted the monitor. */
export async function runBoxMonitorViewer(sessionId: string, monitor: AgentRow, config: TackConfig, host: HostConfig, deps: BoxMonitorDeps): Promise<ViewerOutcome> {
  const model = resolveModel(config, monitor.model!);
  const persona = resolvePersona(config, monitor.persona ?? "monitor");
  const spec = () => ({
    sessionId, monitorId: monitor.id, model, persona: { name: persona.name, description: persona.description },
    pricing: Object.fromEntries(config.models.filter(m => m.pricing && billingSource(m) === billingSource(model)).map(m => [m.id, m.pricing!])),
    resumeRef: getAgent(monitor.id)?.resume_ref ?? null, cursor: Number(getSessionFeedCursor(sessionId, MONITOR_CURSOR) ?? 0) || 0,
  });
  let started = false, backoff = 1000;
  let forwarded = Number(getSessionFeedCursor(sessionId, MONITOR_CURSOR) ?? 0) || 0;
  const sent = new Set<string>();
  while (!deps.signal.aborted && deps.keepGoing()) {
    let channel: RemoteTransport | null = null;
    try {
      channel = deps.transport(host);
      channel.send({ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION });
      const hello = await channel.next();
      if (hello?.type !== "hello") throw new Error("agent host did not answer hello");
      const mismatch = incompatibility(hello);
      if (mismatch) throw new Error(mismatch);
      channel.send({ type: "monitor_start", sessionId, spec: spec() });
      const dispatched = await channel.next();
      if (dispatched?.type === "error") throw new Error(dispatched.message);
      if (dispatched?.type !== "dispatched") throw new Error(`expected dispatched, received ${dispatched?.type ?? "end of channel"}`);
      started = true; backoff = 1000;
      let lastSeq = Number(getSessionFeedCursor(sessionId, SEQ_CURSOR) ?? 0) || 0;
      channel.send({ type: "attach", sessionId, agentId: monitor.id, afterSeq: lastSeq });
      const live = channel;
      const reader = (async () => {
        for (;;) {
          const frame = await live.next();
          if (!frame) return;
          if (frame.type === "error") throw new Error(frame.message);
          if (frame.type === "attach_end") throw new Error("the box monitor stopped");
          if (!("seq" in frame) || frame.seq <= lastSeq) continue;
          if (frame.type === "flag" || frame.type === "monitor") applyMonitorFrame(sessionId, monitor.id, frame);
          lastSeq = frame.seq;
          setSessionFeedCursor(sessionId, SEQ_CURSOR, String(lastSeq));
        }
      })();
      let readerDone = false, readerError: unknown = null;
      reader.then(() => { readerDone = true; }, error => { readerDone = true; readerError = error; });
      while (!readerDone && !deps.signal.aborted && deps.keepGoing()) {
        try { deps.ingest(sessionId); } catch (error) { console.error(`Supervisor transcript ingest failed: ${(error as Error).message}`); }
        const batch = eventsToForward(sessionId, forwarded, monitor.id);
        if (batch.lastId > forwarded) {
          if (batch.events.length) live.send({ type: "feed", sessionId, events: batch.events });
          forwarded = batch.lastId;
        }
        for (const { flag, decision } of pendingFlagDecisions(sessionId, sent)) {
          live.send({ type: "flag_decision", sessionId, agentId: flag.agent_id, flagId: flag.id, decision });
          if (decision === "stop") { const target = getAgent(flag.agent_id); if (target?.placement === "remote") stopAgent(target.id); }
          sent.add(flag.id);
        }
        await deps.sleep(deps.pollMs);
      }
      if (readerError) throw readerError;
      if (deps.signal.aborted || !deps.keepGoing()) return "ended";
      throw new Error("remote channel closed");
    } catch (error) {
      if (!started) {
        setAgentError(monitor.id, null);
        return "unreachable";
      }
      setAgentActivity(monitor.id, `reconnecting to ${host.name}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200));
      await deps.sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    } finally { channel?.close(); }
  }
  return "ended";
}

/** Records why the monitor runs on the laptop, so duties can move it back once the box answers. */
export function markMonitorLocal(monitor: AgentRow, reason: string): void {
  setAgentPlacement(monitor.id, "local", null, reason);
}

/** A monitor that fell back to the laptop goes back to the box when it is reachable: stopping its process lets the next duties tick respawn it, and the new process tries the box first. */
export function returnMonitorToBox(config: TackConfig, monitor: AgentRow | null, deps: { kill?: (pid: number) => void; alive?: (pid: number | null | undefined) => boolean } = {}): boolean {
  if (!monitor || monitor.placement !== "local" || monitor.placement_reason !== BOX_UNREACHABLE_REASON) return false;
  const host = config.hosts?.[0];
  if (!host || !reachable(host)) return false;
  if (!(deps.alive ?? isAlive)(monitor.pid)) return false;
  (deps.kill ?? (pid => process.kill(pid, "SIGTERM")))(monitor.pid!);
  return true;
}
