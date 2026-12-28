import { createAgent, getAgent, getDb, type AgentRole, type AgentRow } from "../src/db";

export type TestRole = AgentRole | null;

/** Row fields that make `agentRole` report `role`, for hand-built AgentRow literals. */
export function roleFields(role: TestRole, prId = "pr_test"): Pick<AgentRow, "workspace_type" | "fix_target_pr_id"> & Partial<AgentRow> {
  if (role === "pr_fix") return { workspace_type: null, fix_target_pr_id: prId, session_pr_id: prId };
  if (role === "review") return { workspace_type: null, fix_target_pr_id: null, reviews_agent_id: "agt_reviewed" };
  if (role === "manual" || role === "screenshot") return { workspace_type: role, fix_target_pr_id: null };
  return { workspace_type: null, fix_target_pr_id: null, reviews_agent_id: null, session_pr_id: null };
}

/** `createAgent` for any role, including manual workspaces that production creates via `createManualAgent`. */
export function createRoleAgent(input: Omit<Parameters<typeof createAgent>[0], "prFix" | "workspaceType">, role: TestRole): AgentRow {
  const agent = createAgent({
    ...input,
    ...(role === "pr_fix" ? { prFix: true, sessionPrId: input.sessionPrId ?? "pr_test" } : {}),
    ...(role === "review" && !input.sessionPrId && !input.reviewsAgentId ? { reviewsAgentId: "agt_reviewed" } : {}),
    ...(role === "screenshot" ? { workspaceType: "screenshot" as const } : {}),
  });
  if (role === "manual") getDb().prepare("UPDATE agents SET workspace_type = 'manual', persona = NULL WHERE id = ?").run(agent.id);
  return getAgent(agent.id)!;
}
