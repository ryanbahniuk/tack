import { Database } from "bun:sqlite";
import { DB_PATH } from "../paths";

const RISKY = new Set(["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"]);
const READ_ONLY_MCP = new Set([
  "mcp__tack__read_shared_context", "mcp__tack__list_agents",
  "mcp__tack__list_session_events", "mcp__tack__read_event", "mcp__tack__list_sandbox_denials",
]);

export function gateCheck(raw: string, sessionId: string, agentId: string): { code: 0 | 2; message?: string } {
  try {
    const input = JSON.parse(raw);
    if (!input || typeof input.tool_name !== "string" || !input.tool_name || !sessionId || !agentId) throw new Error("invalid gate input");
    const risky = RISKY.has(input.tool_name) || (input.tool_name.includes("mcp__") && !READ_ONLY_MCP.has(input.tool_name));
    if (!risky) return { code: 0 };
    const db = new Database(DB_PATH, { readonly: true });
    try {
      const flag = db.query("SELECT 1 FROM run_flags WHERE session_id = ? AND agent_id = ? AND status = 'pending' LIMIT 1").get(sessionId, agentId);
      return flag ? { code: 2, message: "This run is paused for human review." } : { code: 0 };
    } finally { db.close(); }
  } catch (error) {
    return { code: 2, message: `Gate check failed; this action needs human approval: ${error instanceof Error ? error.message : String(error)}` };
  }
}
