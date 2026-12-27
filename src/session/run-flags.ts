import { createRunFlag, getAgent, getDb, resolveRunFlag, setAgentError, setAgentStatus, type RunFlagRow } from "../db";
import { refreshRunFlagInbox } from "./inbox";
import { stopAgent } from "./lifecycle";

export function flagRun(input: { sessionId: string; agentId: string; reason: string; severity: string }): RunFlagRow {
  const agent = getAgent(input.agentId);
  if (!agent || agent.session_id !== input.sessionId) throw new Error("Agent not found in this session.");
  stopAgent(agent.id);
  const flag = createRunFlag(input);
  setAgentStatus(agent.id, "flagged");
  refreshRunFlagInbox(input.sessionId);
  return flag;
}

export function approveRunFlag(flagId: string): void {
  const flag = getDb().prepare("SELECT * FROM run_flags WHERE id = ? AND status = 'pending'").get(flagId) as RunFlagRow | null;
  if (!flag) throw new Error("Pending run flag not found.");
  setAgentStatus(flag.agent_id, "pending");
  resolveRunFlag(flagId, "approved");
  refreshRunFlagInbox(flag.session_id);
}

export function rejectRunFlag(flagId: string): void {
  const flag = getDb().prepare("SELECT * FROM run_flags WHERE id = ? AND status = 'pending'").get(flagId) as RunFlagRow | null;
  if (!flag) throw new Error("Pending run flag not found.");
  setAgentError(flag.agent_id, "Rejected by human flag review");
  setAgentStatus(flag.agent_id, "failed");
  resolveRunFlag(flagId, "rejected");
  refreshRunFlagInbox(flag.session_id);
}
