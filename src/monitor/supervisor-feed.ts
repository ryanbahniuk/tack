import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { getSession, getSessionFeedCursor, setSessionFeedCursor } from "../db";
import { supervisorCwd } from "../paths";
import { claudeTranscriptPath } from "../runtimes/claude-paths";
import { recordSessionEvent } from "../session/events";

const MAX_READ_BYTES = 4 * 1024 * 1024;

function blockEvents(line: string): Array<{ summary: string; body: unknown }> {
  let entry: any;
  try { entry = JSON.parse(line); } catch { return []; }
  if (entry?.type !== "assistant" || !Array.isArray(entry?.message?.content)) return [];
  const out: Array<{ summary: string; body: unknown }> = [];
  for (const block of entry.message.content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim())
      out.push({ summary: block.text, body: block.text });
    else if (block?.type === "tool_use" && typeof block.name === "string")
      out.push({ summary: `tool_use ${block.name} ${JSON.stringify(block.input ?? {})}`, body: { tool: block.name, input: block.input ?? null } });
  }
  return out;
}

/** Tails a Claude supervisor's transcript JSONL into the feed, resuming from the
 * saved byte offset. Codex and Grok supervisors are not tailed (no stable
 * transcript location); their tool calls still reach the feed through the
 * supervisor MCP server. `startAtEnd` skips the backlog of a transcript seen for
 * the first time, for a monitor attached to an already-running session. Returns
 * how many events were recorded. */
export function ingestSupervisorTranscript(sessionId: string, opts: { home?: string; startAtEnd?: boolean } = {}): number {
  const session = getSession(sessionId);
  if (!session || session.runtime !== "claude" || !session.resume_ref) return 0;
  const path = claudeTranscriptPath(supervisorCwd(sessionId), session.resume_ref, opts.home ?? homedir());
  if (!existsSync(path)) return 0;
  const cursorName = `supervisor_transcript:${session.resume_ref}`;
  const saved = getSessionFeedCursor(sessionId, cursorName);
  const offset = Number(saved ?? 0) || 0;
  const fd = openSync(path, "r");
  let chunk: Buffer;
  try {
    const size = fstatSync(fd).size;
    if (saved === null && opts.startAtEnd) {
      setSessionFeedCursor(sessionId, cursorName, String(size));
      return 0;
    }
    if (size <= offset) return 0;
    chunk = Buffer.alloc(Math.min(size - offset, MAX_READ_BYTES));
    readSync(fd, chunk, 0, chunk.length, offset);
  } finally { closeSync(fd); }
  const end = chunk.lastIndexOf(0x0a);
  if (end < 0) {
    if (chunk.length === MAX_READ_BYTES) setSessionFeedCursor(sessionId, cursorName, String(offset + chunk.length));
    return 0;
  }
  let recorded = 0;
  for (const line of chunk.subarray(0, end).toString("utf8").split("\n")) {
    for (const event of blockEvents(line)) {
      if (recordSessionEvent({ sessionId, source: "supervisor", type: "message", ...event })) recorded++;
    }
  }
  setSessionFeedCursor(sessionId, cursorName, String(offset + end + 1));
  return recorded;
}
