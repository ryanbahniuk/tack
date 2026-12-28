import { getDb } from "./connection";
import { nowIso } from "../util/id";

export const SESSION_EVENT_SOURCES = ["agent", "supervisor", "amendment", "shared_context", "pr_feedback", "pr_fix_run", "ops"] as const;
export const SESSION_EVENT_TYPES = ["prompt", "tool_call", "tool_result", "text", "output", "diff", "status", "denial", "message"] as const;
export type SessionEventSource = (typeof SESSION_EVENT_SOURCES)[number];
export type SessionEventType = (typeof SESSION_EVENT_TYPES)[number];
export const SESSION_EVENT_SUMMARY_MAX = 300;

export interface SessionEventRow {
  id: number;
  session_id: string;
  source: SessionEventSource;
  agent_id: string | null;
  type: SessionEventType;
  summary: string;
  body_ref: string | null;
  created_at: string;
}

export function appendSessionEvent(input: {
  sessionId: string;
  source: SessionEventSource;
  agentId?: string | null;
  type: SessionEventType;
  summary: string;
  bodyRef?: string | null;
}): SessionEventRow {
  const summary = input.summary.replace(/\s+/g, " ").trim().slice(0, SESSION_EVENT_SUMMARY_MAX);
  return getDb().prepare(
    `INSERT INTO session_events (session_id, source, agent_id, type, summary, body_ref, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  ).get(input.sessionId, input.source, input.agentId ?? null, input.type, summary, input.bodyRef ?? null, nowIso()) as SessionEventRow;
}

/** Oldest first. `excludeAgentIds` keeps the monitor from ever reading its own rows. */
export function listSessionEvents(sessionId: string, opts: {
  afterId?: number;
  agentId?: string;
  types?: readonly SessionEventType[];
  excludeAgentIds?: readonly string[];
  limit?: number;
} = {}): SessionEventRow[] {
  const where = ["session_id = ?", "id > ?"];
  const params: Array<string | number> = [sessionId, opts.afterId ?? 0];
  if (opts.agentId) { where.push("agent_id = ?"); params.push(opts.agentId); }
  if (opts.types?.length) { where.push(`type IN (${opts.types.map(() => "?").join(", ")})`); params.push(...opts.types); }
  if (opts.excludeAgentIds?.length) {
    where.push(`(agent_id IS NULL OR agent_id NOT IN (${opts.excludeAgentIds.map(() => "?").join(", ")}))`);
    params.push(...opts.excludeAgentIds);
  }
  params.push(opts.limit ?? 200);
  return getDb().prepare(`SELECT * FROM session_events WHERE ${where.join(" AND ")} ORDER BY id ASC LIMIT ?`).all(...params) as SessionEventRow[];
}

/** The newest `limit` events of one agent (or one source), returned oldest first. */
export function listRecentSessionEvents(sessionId: string, opts: { agentId?: string; source?: SessionEventSource; limit: number }): SessionEventRow[] {
  const where = ["session_id = ?"];
  const params: Array<string | number> = [sessionId];
  if (opts.agentId) { where.push("agent_id = ?"); params.push(opts.agentId); }
  if (opts.source) { where.push("source = ?"); params.push(opts.source); }
  params.push(opts.limit);
  return (getDb().prepare(`SELECT * FROM session_events WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`).all(...params) as SessionEventRow[]).reverse();
}

export function getSessionEvent(id: number): SessionEventRow | null {
  return (getDb().prepare(`SELECT * FROM session_events WHERE id = ?`).get(id) as SessionEventRow | null) ?? null;
}

export function getSessionFeedCursor(sessionId: string, name: string): string | null {
  return (getDb().prepare(`SELECT value FROM session_feed_cursors WHERE session_id = ? AND name = ?`).get(sessionId, name) as { value: string } | null)?.value ?? null;
}

export function setSessionFeedCursor(sessionId: string, name: string, value: string): void {
  getDb().prepare(
    `INSERT INTO session_feed_cursors (session_id, name, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(session_id, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(sessionId, name, value, nowIso());
}
