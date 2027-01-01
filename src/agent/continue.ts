import { existsSync } from "node:fs";
import type { TackConfig } from "../config/schema";
import { resolveModel } from "../config/load";
import { getAgent, latestRunFlagForAgent, isMonitorAgent, isPrFixAgent, getDb, getSession, listSessionPrs, type AgentStatus } from "../db";
import { writeContinuationPrompt } from "../artifacts/store";
import { checkModelOffered } from "../runtimes/availability";
import { uuid } from "../util/id";

/** Validate before changing the row: failed follow-ups must leave its prior result
 * reviewable. Queue synchronously so two tool calls cannot resume it together. */
export function prepareContinuation(sessionId: string, agentId: string, prompt: string, config: TackConfig, modelKey?: string) {
  const session = getSession(sessionId);
  if (!session?.plan_approved_at)
    throw new Error("Plan not approved. Use request_plan_approval before continue_agent.");
  const agent = getAgent(agentId);
  if (!agent || agent.session_id !== sessionId)
    throw new Error("Agent is not in this session; use spawn_agent for a new unit.");
  if (agent.workspace_type === "manual")
    throw new Error("Manual workspaces are the human's own edits with no agent conversation, so they can't be continued. " +
      "Open its PR with open_pr when the human asks, or spawn_agent for new agent work.");
  if (isMonitorAgent(agent)) throw new Error("The session monitor is managed by Tack and cannot be continued.");
  // Review agents may answer follow-up questions in the same conversation.
  if (isPrFixAgent(agent)) throw new Error("fixer agents cannot be continued directly; use fix_pr.");
  if (agent.workspace_type === "screenshot") throw new Error("Screenshot agents cannot be continued; run screenshot_pr again.");
  const delegated = agent.status === "flagged" && latestRunFlagForAgent(agent.id)?.status === "delegated";
  if (agent.status !== "done" && agent.status !== "failed" && !delegated)
    throw new Error(`Agent is ${agent.status}; use wait_for_agents before continue_agent (done/failed agents qualify, as do flagged agents once the human sends the flag to the supervisor).`);
  if (listSessionPrs(sessionId).some(p => p.agent_id === agentId && ["open", "draft"].includes(p.state ?? "")))
    throw new Error("Agent already has an open PR; use fix_pr.");
  if (!agent.resume_ref) throw new Error("Agent has no resume_ref; use spawn_agent.");
  if (!agent.branch || !(agent.placement === "remote" ? agent.remote_worktree_path : agent.worktree_path && existsSync(agent.worktree_path)))
    throw new Error("Agent worktree is missing; use spawn_agent.");
  const model = resolveModel(config, modelKey ?? agent.model ?? "");
  if (model.runtime !== agent.runtime)
    throw new Error("Conversations cannot cross runtimes; use spawn_agent.");
  const offered = agent.placement === "remote" ? { ok: true as const } : checkModelOffered(config, model);
  if (!offered.ok) throw new Error(`Refusing to continue: ${offered.message}`);
  if (!queueContinuation(sessionId, agentId, prompt, model.key, delegated ? ["flagged"] : ["done", "failed"]))
    throw new Error("Agent is already queued; use wait_for_agents before continue_agent.");
  return getAgent(agentId)!;
}

/** Writes an immutable follow-up prompt and requeues the row on its own
 * conversation, but only from one of `from`, so concurrent callers cannot both win. */
export function queueContinuation(sessionId: string, agentId: string, prompt: string, modelKey: string, from: readonly AgentStatus[]): boolean {
  const ref = writeContinuationPrompt(sessionId, agentId, uuid(), prompt);
  return getDb().prepare(`
    UPDATE agents SET continuation_prompt_ref = ?, continuation_started_at = NULL,
      model = ?, error = NULL, status = 'pending', finished_at = NULL, updated_at = ?
    WHERE id = ? AND status IN (${from.map(() => "?").join(", ")})
  `).run(ref, modelKey, new Date().toISOString(), agentId, ...from).changes > 0;
}
