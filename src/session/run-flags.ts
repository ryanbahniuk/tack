import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readArtifact, writeRunFlagExcerpt } from "../artifacts/store";
import { queueContinuation } from "../agent/continue";
import { spawnAgentRunner } from "../agent/detached";
import {
  createRunFlag,
  getAgent,
  getRunFlag,
  getSession,
  isMonitorAgent,
  isPrFixAgent,
  resolveRunFlag,
  setAgentError,
  setAgentStatus,
  setRunFlagExcerpt,
  SUPERVISOR_FLAG_TARGET,
  type RunFlagRow,
} from "../db";
import { recentEventExcerpt } from "./events";
import { tmuxHasSession, tmuxSendKeys, tmuxSessionName } from "./tmux";
import { stopAgent } from "./lifecycle";

export const FLAG_APPROVED_INSTRUCTION = "A human reviewed the monitor's flag and approved; continue your task.";

/** Stops the flagged agent and opens an inbox item. Flagging the supervisor only
 * opens the item; nothing is stopped. */
export function flagRun(input: { sessionId: string; agentId: string; reason: string; severity: string }): RunFlagRow {
  const supervisor = input.agentId === SUPERVISOR_FLAG_TARGET;
  if (!supervisor) {
    const agent = getAgent(input.agentId);
    if (!agent || agent.session_id !== input.sessionId) throw new Error("Agent not found in this session.");
    if (isMonitorAgent(agent)) throw new Error("The monitor cannot flag itself or another monitor.");
    stopAgent(agent.id);
    setAgentStatus(agent.id, "flagged");
  }
  const excerpt = recentEventExcerpt(input.sessionId, supervisor ? null : input.agentId);
  const flag = createRunFlag(input);
  if (excerpt) setRunFlagExcerpt(flag.id, writeRunFlagExcerpt(input.sessionId, flag.id, excerpt));
  return getRunFlag(flag.id)!;
}

export function runFlagExcerpt(flag: RunFlagRow): string {
  return readArtifact(flag.excerpt_ref);
}

function pendingFlag(flagId: string): RunFlagRow {
  const flag = getRunFlag(flagId);
  if (!flag || flag.status !== "pending") throw new Error("Pending run flag not found.");
  return flag;
}

export type ApproveOutcome = "continued" | "restarted" | "stopped" | "not_flagged";

/** Resumes the flagged run on its own conversation through the continuation path
 * `continue_agent` uses. A PR-fix run is left stopped for the PR watcher, which owns
 * its push and recovery; a run with no conversation yet starts again. */
export function approveRunFlag(flagId: string, deps: { spawn?: typeof spawnAgentRunner } = {}): { agentId: string; outcome: ApproveOutcome } {
  const flag = pendingFlag(flagId);
  if (flag.agent_id === SUPERVISOR_FLAG_TARGET) throw new Error("A supervisor flag can only be dismissed.");
  if (!resolveRunFlag(flagId, "approved")) throw new Error("Pending run flag not found.");
  const spawn = deps.spawn ?? spawnAgentRunner;
  const agent = getAgent(flag.agent_id);
  if (!agent || agent.status !== "flagged") return { agentId: flag.agent_id, outcome: "not_flagged" };
  if (isPrFixAgent(agent)) {
    setAgentStatus(agent.id, "stopped");
    return { agentId: agent.id, outcome: "stopped" };
  }
  const conversation = Boolean(agent.resume_ref && agent.model && (agent.placement === "remote" ? agent.remote_worktree_path : agent.worktree_path && existsSync(agent.worktree_path)));
  if (conversation && queueContinuation(agent.session_id, agent.id, FLAG_APPROVED_INSTRUCTION, agent.model!, ["flagged"])) {
    spawn(agent.session_id, agent.id);
    return { agentId: agent.id, outcome: "continued" };
  }
  setAgentStatus(agent.id, "pending");
  spawn(agent.session_id, agent.id, { resume: true });
  return { agentId: agent.id, outcome: "restarted" };
}

export function rejectRunFlag(flagId: string): void {
  const flag = pendingFlag(flagId);
  if (flag.agent_id === SUPERVISOR_FLAG_TARGET) throw new Error("A supervisor flag can only be dismissed.");
  if (!resolveRunFlag(flagId, "rejected")) throw new Error("Pending run flag not found.");
  setAgentError(flag.agent_id, "Rejected by human flag review");
  setAgentStatus(flag.agent_id, "failed");
}

export function dismissRunFlag(flagId: string): void {
  pendingFlag(flagId);
  if (!resolveRunFlag(flagId, "dismissed")) throw new Error("Pending run flag not found.");
}

export function supervisorFlagMessage(flag: RunFlagRow, note?: string): string {
  const message = flag.agent_id === SUPERVISOR_FLAG_TARGET
    ? `The monitor flagged your own actions (${flag.severity}): ${flag.reason}. The human reviewed the monitor's flag and sent it to you to fix and correct. Please correct course.`
    : `The human reviewed the monitor's flag for agent ${flag.agent_id} (${flag.severity}): ${flag.reason}, and sent it to you to fix and correct. The agent is stopped; continue_agent with corrective instructions that address the reason, or stop or replace it if the work is unsalvageable.`;
  return `${message}${note ? ` Human note: ${note}` : ""}`.replace(/[\r\n]+/g, " ");
}

export function delegateRunFlag(flagId: string, note?: string, deps: { spawn?: typeof spawnSync } = {}): { agentId: string } {
  const flag = pendingFlag(flagId);
  const session = getSession(flag.session_id);
  const spawn = deps.spawn ?? spawnSync;
  if (!session || !tmuxHasSession(tmuxSessionName(flag.session_id), spawn)) throw new Error("supervisor is not live · o to open");
  if (session.awaiting_input_at) throw new Error("supervisor is waiting on you; answer it first");
  if (!tmuxSendKeys(session.id, [supervisorFlagMessage(flag, note)], { literal: true, spawn }) || !tmuxSendKeys(session.id, ["Enter"], { spawn }))
    throw new Error("could not send to supervisor");
  if (!resolveRunFlag(flagId, "delegated")) throw new Error("Pending run flag not found.");
  return { agentId: flag.agent_id };
}
