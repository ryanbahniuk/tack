import { computePreflight } from "../agent/preflight";
import { prepareAgent } from "../agent/execute";
import { spawnAgentRunner } from "../agent/detached";
import type { TackConfig } from "../config/schema";
import { modelForRole, resolveModel } from "../config/load";
import { getSession, listAgents, listSessionPrs } from "../db";
import { checkModelOffered } from "../runtimes/availability";
import { resolveSessionPr } from "./pr-ref";

/**
 * Starts a screenshot agent for one open session PR (supervisor `screenshot_pr`).
 * Refuses up front — before any row exists — when the PR can't be booted or is
 * already being captured, so a refusal never leaves a stray agent behind.
 */
export function startScreenshot(
  config: TackConfig,
  sessionId: string,
  { pr: ref, prompt, model }: { pr: number | string; prompt: string; model?: string },
  deps: { checkModel?: typeof checkModelOffered; spawn?: typeof spawnAgentRunner } = {},
) {
  const session = getSession(sessionId);
  if (!session) throw new Error(`Unknown session ${sessionId}`);
  const pr = resolveSessionPr(listSessionPrs(sessionId), ref);
  const tag = `PR #${pr.number ?? "?"}`;
  if (pr.merged_at || ["merged", "closed"].includes(pr.state?.toLowerCase() ?? ""))
    throw new Error(`${tag} is ${pr.merged_at ? "merged" : pr.state}; only open session PRs can be screenshotted.`);
  if (!pr.head_branch) throw new Error(`${tag} has no head branch recorded, so it can't be checked out.`);
  const project = config.projects.find((p) => p.name === pr.project_name);
  if (!project) throw new Error(`${tag} belongs to unknown project "${pr.project_name ?? "?"}".`);
  if (!project.boot)
    throw new Error(`Project ${project.name} has no boot configuration, so Tack can't start its app. Ask the human to add \`boot\` to it with \`tack config edit\`.`);
  const busy = listAgents(sessionId).find((a) => a.kind === "screenshot" && a.session_pr_id === pr.id && (a.status === "pending" || a.status === "running"));
  if (busy) throw new Error(`Screenshot agent ${busy.id} is already ${busy.status} for ${tag}; wait for it with wait_for_agents.`);
  const m = model ? resolveModel(config, model) : modelForRole(config, "agent");
  const offered = (deps.checkModel ?? checkModelOffered)(config, m);
  if (!offered.ok) throw new Error(`Refusing to screenshot: ${offered.message}`);
  const agent = prepareAgent({
    session, project, model: m, kind: "screenshot", sessionPrId: pr.id,
    prompt: `Capture screenshots of PR #${pr.number} (${pr.url}) in the running app.\n\nWhat to show:\n${prompt.trim()}`,
  });
  let preflight;
  try { preflight = computePreflight(config, m); } catch { /* runner reports the failure */ }
  (deps.spawn ?? spawnAgentRunner)(session.id, agent.id, { preflight });
  return { agentId: agent.id, pr: pr.number, model: m.key };
}
