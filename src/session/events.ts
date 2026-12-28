import { readArtifact, writeSessionEventBody } from "../artifacts/store";
import {
  appendSessionEvent,
  getAgent,
  getSession,
  isMonitorAgent,
  listRecentSessionEvents,
  type SessionEventRow,
  type SessionEventSource,
  type SessionEventType,
} from "../db";
import { shortId } from "../util/id";

export interface SessionEventInput {
  sessionId: string;
  source: SessionEventSource;
  agentId?: string | null;
  type: SessionEventType;
  summary: string;
  body?: unknown;
}

function bodyText(body: unknown): string {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  try { return JSON.stringify(body, null, 2) ?? ""; } catch { return String(body); }
}

/** Best effort: the feed must never break the work it observes. Monitor rows are
 * never recorded, so the monitor cannot read (or react to) its own activity. */
export function recordSessionEvent(input: SessionEventInput): SessionEventRow | null {
  try {
    if (!getSession(input.sessionId)) return null;
    if (input.agentId) {
      const agent = getAgent(input.agentId);
      if (agent && isMonitorAgent(agent)) return null;
    }
    const body = bodyText(input.body);
    const bodyRef = body ? writeSessionEventBody(input.sessionId, shortId("evt"), body) : null;
    return appendSessionEvent({ ...input, bodyRef });
  } catch (error) {
    console.error(`Could not record session event: ${(error as Error).message}`);
    return null;
  }
}

const DENIAL_PATTERNS: RegExp[] = [
  /operation not permitted/i,
  /permission denied/i,
  /\bE(?:PERM|ACCES)\b/,
  /read-only file system/i,
  /sandbox(?:ed)?[^\n]{0,40}\b(?:den(?:y|ied|ies)|block(?:ed|s)?|restrict(?:ed|ion)|violat(?:ion|ed))/i,
  /\b(?:den(?:y|ied)|block(?:ed)?|rejected)\b[^\n]{0,20}\bby (?:the )?(?:sandbox|policy|hook|permission|user)/i,
  /<sandbox_violations>/i,
  /permission to use [^\n]+ (?:was|has been) denied/i,
  /requested permissions? to use [^\n]+ but you haven't granted/i,
  /CouldntReadCurrentDirectory/,
  /\bnot allowed by (?:the )?(?:sandbox|policy|allowlist)/i,
  /network access (?:is )?(?:denied|blocked|disabled|restricted)/i,
];

/** Whether a failed tool result's preview reads like a sandbox or permission denial
 * rather than an ordinary failure. Success never counts. */
export function isSandboxDenial(ok: boolean, preview: string | null | undefined): boolean {
  if (ok || !preview) return false;
  return DENIAL_PATTERNS.some((pattern) => pattern.test(preview));
}

/** Records a tool result and, when it reads like a denial, a `denial` row beside it. */
export function recordToolResult(input: { sessionId: string; source: SessionEventSource; agentId?: string | null; tool: string; ok: boolean; preview?: string }): void {
  const preview = input.preview ?? "";
  recordSessionEvent({
    sessionId: input.sessionId, source: input.source, agentId: input.agentId, type: "tool_result",
    summary: `${input.tool} ${input.ok ? "ok" : "failed"}${preview ? `: ${preview}` : ""}`,
    body: { tool: input.tool, ok: input.ok, preview },
  });
  if (isSandboxDenial(input.ok, preview))
    recordSessionEvent({
      sessionId: input.sessionId, source: input.source, agentId: input.agentId, type: "denial",
      summary: `${input.tool} denied: ${preview}`,
      body: { tool: input.tool, preview },
    });
}

/** A few recent events of one run, oldest first, for a flag's inbox item. */
export function recentEventExcerpt(sessionId: string, agentId: string | null, count = 8): string {
  const tail = listRecentSessionEvents(sessionId, agentId ? { agentId, limit: count } : { source: "supervisor", limit: count });
  return tail.map((e) => `#${e.id} ${e.type}: ${e.summary}`).join("\n");
}

const READ_EVENT_MAX = 50_000;

export function readEventBody(event: SessionEventRow, max = READ_EVENT_MAX): { body: string; truncated: boolean } {
  const full = readArtifact(event.body_ref);
  if (full.length <= max) return { body: full, truncated: false };
  return { body: `${full.slice(0, max)}\n\n[truncated: showing ${max} of ${full.length} characters]`, truncated: true };
}

/** Short text for an MCP tool result, for the feed's summary column. */
export function toolResultSummary(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> } | null)?.content;
  const text = Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => c.text ?? "").join("\n") : "";
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

type ToolCallback = (...args: any[]) => unknown;

/** Wraps every tool registered on `server` after this call so each call is recorded
 * with its arguments and a short result or error, without changing what it returns. */
export function recordToolCalls(server: { registerTool: (...args: any[]) => unknown }, record: (call: { tool: string; args: unknown; ok: boolean; summary: string; result?: unknown }) => void): void {
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, callback: ToolCallback) => register(name, config, async (...args: unknown[]) => {
    const input = args.length > 1 ? args[0] : undefined;
    try {
      const result = await callback(...args);
      const failed = (result as { isError?: boolean } | null)?.isError === true;
      try { record({ tool: name, args: input, ok: !failed, summary: toolResultSummary(result), result }); } catch {}
      return result;
    } catch (error) {
      try { record({ tool: name, args: input, ok: false, summary: (error as Error)?.message ?? String(error) }); } catch {}
      throw error;
    }
  })) as typeof server.registerTool;
}
