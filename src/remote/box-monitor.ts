import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isSandboxDenial } from "../session/events";
import { JournalTail } from "./journal-tail";
import { RunJournal, runJournalDir } from "./journal";
import { createBoxFlag, listBoxFlags } from "./flag-store";
import { MonitorSpecSchema, type FeedEvent, type MonitorSpec } from "./monitor-spec";
import { runState } from "./agent-exec-runtime";
import type { AgentExecInput, RunState } from "./frames";

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function sessionDir(home: string, sessionId: string): string {
  if (!identifier.test(sessionId)) throw new Error("Invalid run identifier");
  return join(home, "runs", sessionId);
}

export const SUPERVISOR_TARGET = "supervisor";
export const LAPTOP_KEY_PREFIX = "l:";

export interface BoxFeedEvent extends FeedEvent { id: number }

/** Starts the session's detached `__monitor --spec` on the box. Re-dispatching while one is alive does nothing. */
export function startBoxMonitor(frame: Extract<AgentExecInput, { type: "monitor_start" }>, options: { home: string; alive: (pid: number | null | undefined) => boolean; start: (specPath: string, dir: string) => number | undefined }): RunState {
  const spec = MonitorSpecSchema.parse(frame.spec);
  if (spec.sessionId !== frame.sessionId) throw new Error("monitor spec does not match its session");
  const dir = runJournalDir(spec.sessionId, spec.monitorId, options.home);
  const state = runState(dir, options.alive);
  if (state === "running") return state;
  rmSync(join(dir, "spec.json"), { force: true });
  const journal = new RunJournal(dir);
  const specPath = journal.writeSpec(spec);
  options.start(specPath, dir);
  return "running";
}

/** The laptop's forwarded events land in an inbox the monitor process drains, so the feed file has a single writer. */
export function applyFeed(frame: Extract<AgentExecInput, { type: "feed" }>, home: string): void {
  const inbox = join(sessionDir(home, frame.sessionId), "feed-inbox");
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  const name = `${String(Date.now()).padStart(15, "0")}-${randomUUID().slice(0, 8)}`;
  const temporary = join(inbox, `${name}.tmp`);
  writeFileSync(temporary, JSON.stringify(frame.events), { mode: 0o600 });
  renameSync(temporary, join(inbox, `${name}.json`));
}

function summarize(agentId: string, frame: { type: string; [key: string]: unknown }): Omit<FeedEvent, "key" | "createdAt"> | null {
  if (frame.type === "phase") return { source: "agent", agentId, type: "status", summary: String(frame.label) };
  if (frame.type !== "event") return null;
  const event = frame.event as { type: string; [key: string]: unknown };
  switch (event.type) {
    case "text": return { source: "agent", agentId, type: "text", summary: String(event.text ?? "").slice(0, 300), body: event.text };
    case "tool_call": return { source: "agent", agentId, type: "tool_call", summary: String(event.tool), body: event.input };
    case "tool_result": {
      const preview = typeof event.preview === "string" ? event.preview : "";
      const type = isSandboxDenial(Boolean(event.ok), preview) ? "denial" : "tool_result";
      return { source: "agent", agentId, type, summary: `${String(event.tool)}${event.ok ? "" : " failed"}: ${preview.slice(0, 200)}`, body: preview };
    }
    case "done": return { source: "agent", agentId, type: "output", summary: String(event.summary ?? "").slice(0, 300), body: event.summary };
    default: return null;
  }
}

/** The monitor's per-session feed: laptop-forwarded events plus the box agents' journals, each stored once with a stable id. */
export class BoxFeed {
  private readonly file: string;
  private readonly keys = new Set<string>();
  private readonly tails = new Map<string, JournalTail>();
  private events: BoxFeedEvent[] = [];
  constructor(private readonly home: string, private readonly sessionId: string, private readonly monitorId: string) {
    this.file = join(sessionDir(home, sessionId), "feed.ndjson");
    this.load();
  }
  private load(): void {
    this.events = [];
    if (!existsSync(this.file)) return;
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (!line) continue;
      try { const event = JSON.parse(line) as BoxFeedEvent; this.events.push(event); this.keys.add(event.key); } catch {}
    }
  }
  private add(event: FeedEvent): void {
    if (this.keys.has(event.key)) return;
    const stored: BoxFeedEvent = { ...event, id: (this.events.at(-1)?.id ?? 0) + 1 };
    appendFileSync(this.file, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
    this.events.push(stored);
    this.keys.add(event.key);
  }
  /** Moves new laptop events and journal frames into the feed. Only the monitor process calls this. */
  ingest(): void {
    const dir = sessionDir(this.home, this.sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const inbox = join(dir, "feed-inbox");
    if (existsSync(inbox)) {
      for (const name of readdirSync(inbox).filter(file => file.endsWith(".json")).sort()) {
        const path = join(inbox, name);
        try { for (const event of JSON.parse(readFileSync(path, "utf8")) as FeedEvent[]) if (event.agentId !== this.monitorId) this.add(event); } catch {}
        rmSync(path, { force: true });
      }
    }
    for (const agentId of readdirSync(dir)) {
      if (agentId === this.monitorId || !identifier.test(agentId) || !existsSync(join(dir, agentId, "spec.json"))) continue;
      const agentDir = join(dir, agentId);
      let tail = this.tails.get(agentId);
      if (!tail) { tail = new JournalTail(agentDir); this.tails.set(agentId, tail); }
      let frames;
      try { frames = tail.read(); } catch { continue; }
      for (const frame of frames) {
        const event = summarize(agentId, frame);
        if (event) this.add({ ...event, key: `j:${agentId}:${frame.seq}`, createdAt: new Date().toISOString() });
      }
    }
  }
  newest(): number { return this.events.at(-1)?.id ?? 0; }
  list(options: { afterId?: number; agentId?: string; types?: readonly string[]; limit?: number } = {}): BoxFeedEvent[] {
    const after = options.afterId ?? 0;
    return this.events.filter(e => e.id > after && (!options.agentId || e.agentId === options.agentId) && (!options.types?.length || options.types.includes(e.type))).slice(0, options.limit ?? 100);
  }
  get(id: number): BoxFeedEvent | null { return this.events.find(e => e.id === id) ?? null; }
  /** The highest laptop event id among forwarded events up to a feed id; what the laptop's own cursor can take over. */
  laptopCursor(throughId: number): number {
    let highest = 0;
    for (const event of this.events) if (event.id <= throughId && event.key.startsWith(LAPTOP_KEY_PREFIX)) highest = Math.max(highest, Number(event.key.slice(LAPTOP_KEY_PREFIX.length)) || 0);
    return highest;
  }
  /** Re-reads the feed file; the tool server uses this because the monitor process appends to it. */
  reload(): void { this.keys.clear(); this.load(); }
}

/** Creates a box flag for a reviewed agent. The supervisor target only notifies the human, so it gets a flag no gate reads. */
export function flagOnBox(home: string, sessionId: string, monitorId: string, input: { agentId: string; reason: string; severity: string }, feed: BoxFeed) {
  if (input.agentId === monitorId) throw new Error("The monitor cannot flag itself or another monitor.");
  const recent = feed.list({ agentId: input.agentId === SUPERVISOR_TARGET ? undefined : input.agentId, limit: 1000 }).slice(-20);
  const excerpt = recent.map(e => `[${e.type}] ${e.summary}`).join("\n");
  return createBoxFlag({ sessionId, agentId: input.agentId, reason: input.reason, severity: input.severity, excerpt }, home);
}

export function journaledFlagIds(journalDir: string): Set<string> {
  const ids = new Set<string>();
  try {
    for (const line of readFileSync(join(journalDir, "frames.ndjson"), "utf8").split("\n")) {
      if (!line) continue;
      const frame = JSON.parse(line) as { type: string; flag?: { id: string } };
      if (frame.type === "flag" && frame.flag) ids.add(frame.flag.id);
    }
  } catch {}
  return ids;
}

/** Journals flags the monitor tool server wrote to the flag store, once each. */
export function journalNewFlags(journal: RunJournal, home: string, sessionId: string, known: Set<string>): void {
  for (const flag of listBoxFlags(sessionId, home)) {
    if (known.has(flag.id)) continue;
    known.add(flag.id);
    journal.append({ type: "flag", flag: { id: flag.id, agentId: flag.agentId, reason: flag.reason, severity: flag.severity, excerpt: flag.excerpt } });
  }
}

export function readMonitorSpec(path: string): MonitorSpec {
  return MonitorSpecSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}
