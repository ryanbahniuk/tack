import { Database } from "bun:sqlite";
import { DB_PATH } from "../paths";

const RISKY = new Set(["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"]);
const READ_ONLY_MCP = new Set([
  "mcp__tack__read_shared_context", "mcp__tack__list_agents",
  "mcp__tack__list_session_events", "mcp__tack__read_event", "mcp__tack__list_sandbox_denials",
]);

/** Classifies a tool call and pauses risky ones while the run has a pending flag; `flagged` is where the flag store is read. */
export function gateVerdict(raw: string, flagged: () => boolean): { code: 0 | 2; message?: string } {
  try {
    const input = JSON.parse(raw);
    if (!input || typeof input.tool_name !== "string" || !input.tool_name) throw new Error("invalid gate input");
    const risky = RISKY.has(input.tool_name) || (input.tool_name.includes("mcp__") && !READ_ONLY_MCP.has(input.tool_name));
    if (!risky) return { code: 0 };
    return flagged() ? { code: 2, message: "run paused for human review" } : { code: 0 };
  } catch {
    return { code: 2, message: "gate error: action needs human approval" };
  }
}

export function gateCheck(raw: string, sessionId: string | undefined, agentId: string | undefined): { code: 0 | 2; message?: string } {
  if (!sessionId || !agentId) return { code: 2, message: "gate error: action needs human approval" };
  return gateVerdict(raw, () => {
    const db = new Database(DB_PATH, { readonly: true });
    try { return Boolean(db.query("SELECT 1 FROM run_flags WHERE session_id = ? AND agent_id = ? AND status = 'pending' LIMIT 1").get(sessionId, agentId)); }
    finally { db.close(); }
  });
}
