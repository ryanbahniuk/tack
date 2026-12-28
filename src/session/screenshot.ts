import { bootDependencies } from "../boot/dependencies";
import { isScreenshotAgent } from "../db";
import { prepareAgent } from "../agent/execute";
import { VERIFIER_PERSONA, type TackConfig } from "../config/schema";
import { getAgent, getDb, getSession, listAgents, listSessionPrs, releasePrimaryLock, setAgentError, setAgentStatus, setAgentWorktree } from "../db";
import { checkModelOffered } from "../runtimes/availability";
import { acquirePrimaryWorktree, ensurePrWorktree } from "../worktree/worktree";
import { carryOverScreenshots, readScreenshotManifest, readScreenshotPublish, readChecks, writeChecks, writeFrontend } from "../screenshot/attach";
import { bringClientsToScreenshot, returnClientsToSupervisor, screenshotAttachCommand, screenshotModel, screenshotSessionNote, startScreenshotTmux } from "../screenshot/session";
import { isTerminalAgentStatus } from "../cli/follow";
import { stopAgent } from "./lifecycle";
import { resolveSessionPr } from "./pr-ref";
import { isAlive } from "../process/self";

/**
 * Starts an attended screenshot session for one open session PR (supervisor
 * `screenshot_pr`, CLI `tack session screenshot`). Refuses up front — before any
 * row exists — when the PR can't be booted, is already being captured, or the
 * model isn't claude, so a refusal never leaves a stray row behind. Creates the
 * `screenshot` row and its PR-head worktree, then parks the session in tmux for the
 * human to attach (`launched: false` without tmux; the attach command then runs it).
 */
export function startScreenshot(
  config: TackConfig,
  sessionId: string,
  { pr: ref, prompt, frontend, model, switchClients, replace }: { pr: number | string; prompt: string; frontend?: string; model?: string; switchClients?: boolean; replace?: boolean },
  deps: { checkModel?: typeof checkModelOffered; worktree?: typeof ensurePrWorktree; launch?: typeof startScreenshotTmux; bringClients?: typeof bringClientsToScreenshot; stop?: typeof stopScreenshot } = {},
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
  let selected = frontend ? config.projects.find(p => p.name === frontend) : undefined;
  if (frontend && (!selected?.frontend || !selected.boot)) throw new Error(`Frontend ${frontend} must be a configured frontend project with boot.`);
  if (!frontend && project.frontend) selected = project;
  if (!selected) {
    const matches = config.projects.filter(p => p.frontend && p.boot && bootDependencies(config, p.name).includes(project.name));
    if (matches.length > 1) throw new Error(`Several frontend projects match: ${matches.map(p => p.name).join(", ")}; pass frontend.`);
    selected = matches[0];
  }
  let fallbackNote = "";
  if (!selected) {
    const url = project.boot.url ?? (project.boot.recipe ? config.bootRecipes[project.boot.recipe]?.url : undefined);
    if (!url) throw new Error(`No frontend found and project ${project.name} has no boot URL. Pass frontend, or mark a project frontend: true with boot.dependsOn naming ${project.name}.`);
    selected = project;
    fallbackNote = `No frontend: true project was found; using the PR's own app (${project.name}). `;
  }
  const shots = listAgents(sessionId).filter((a) => isScreenshotAgent(a) && a.session_pr_id === pr.id);
  const busy = shots.find((a) => a.status === "pending" || a.status === "running");
  if (busy && !replace)
    throw new Error(`Screenshot session ${busy.id} is already ${busy.status} for ${tag}; the human attaches with \`${screenshotAttachCommand(sessionId, busy.id)}\`. To start over, call screenshot_pr again with \`replace: true\`, or end it with \`stop_screenshot\`.`);
  const m = screenshotModel(config, model);
  const offered = (deps.checkModel ?? checkModelOffered)(config, m, { persona: !model && config.personas.some(p => p.name === VERIFIER_PERSONA) ? VERIFIER_PERSONA : undefined });
  if (!offered.ok) throw new Error(`Refusing to screenshot: ${offered.message}`);
  if (busy) (deps.stop ?? stopScreenshot)(sessionId, busy.id);
  const agent = prepareAgent({ session, project, model: m, workspaceType: "screenshot", sessionPrId: pr.id, prompt: prompt.trim() });
  writeFrontend(sessionId, agent.id, selected.name);
  let worktreePath: string;
  try {
    const worktree = deps.worktree ? deps.worktree(project.path, session.id, agent.id, pr.head_branch)
      : acquirePrimaryWorktree(project.path, session.id, project.name, pr.head_branch, agent.id, process.pid);
    setAgentWorktree(agent.id, worktree.path, worktree.branch);
    getDb().prepare("UPDATE agents SET diff_base = ? WHERE id = ?").run(worktree.base, agent.id);
    worktreePath = worktree.path;
  } catch (error) {
    releasePrimaryLock(session.id, project.name, agent.id);
    setAgentError(agent.id, `Could not check out ${tag}: ${(error as Error).message}`);
    setAgentStatus(agent.id, "failed");
    throw error;
  }
  let carried = 0;
  let launched: boolean;
  try {
    const unpublished = [...shots].reverse().find((a) => ["not_published", "failed"].includes(readScreenshotPublish(sessionId, a.id)?.status ?? ""));
    carried = unpublished ? carryOverScreenshots(sessionId, unpublished.id, agent.id).length : 0;
    if (unpublished) writeChecks(sessionId, agent.id, readChecks(sessionId, unpublished.id));
    launched = (deps.launch ?? startScreenshotTmux)(sessionId, { id: agent.id, worktree_path: worktreePath });
  }
  catch (error) {
    releasePrimaryLock(session.id, project.name, agent.id);
    setAgentError(agent.id, (error as Error).message);
    setAgentStatus(agent.id, "failed");
    throw error;
  }
  let switchedClients = 0;
  try { if (launched && switchClients) switchedClients = (deps.bringClients ?? bringClientsToScreenshot)(sessionId, agent.id); } catch {}
  return {
    switchedClients,
    frontend: selected.name,
    agentId: agent.id,
    pr: pr.number,
    model: m.key,
    attach: screenshotAttachCommand(sessionId, agent.id),
    launched,
    ...(busy ? { replaced: busy.id } : {}),
    ...(carried ? { carriedOver: carried } : {}),
    note: fallbackNote + (switchedClients > 0
      ? "Tack switched the human’s terminal to the screenshot session and will return them to this supervisor session when it ends. They need Chrome open with the Claude in Chrome extension connected."
      : screenshotSessionNote(launched)),
  };
}

/**
 * Supervisor `stop_screenshot`, CLI `--stop` and the dashboard's `x`: ends one
 * attended screenshot session. Clients are returned to the supervisor before the
 * tmux session dies so a switched-in terminal isn't dropped. Attachments stay on
 * disk and carry over to the next screenshot_pr for that PR.
 */
export function stopScreenshot(
  sessionId: string,
  agentId: string,
  deps: { returnClients?: typeof returnClientsToSupervisor; stop?: typeof stopAgent } = {},
) {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent ${agentId}`);
  if (agent.session_id !== sessionId) throw new Error(`Agent ${agentId} belongs to a different session.`);
  if (!isScreenshotAgent(agent)) throw new Error(`Agent ${agentId} is not a screenshot session.`);
  if (isTerminalAgentStatus(agent.status)) return { agentId, status: agent.status, alreadyStopped: true as const };
  let returnedClients = 0;
  try { returnedClients = (deps.returnClients ?? returnClientsToSupervisor)(sessionId, agentId); } catch {}
  (deps.stop ?? stopAgent)(agentId);
  if (!isAlive(agent.pid)) releasePrimaryLock(sessionId, agent.project_name, agentId);
  const attachedScreenshots = readScreenshotManifest(sessionId, agentId).length;
  const pr = agent.session_pr_id ? listSessionPrs(sessionId).find((p) => p.id === agent.session_pr_id)?.number ?? null : null;
  return {
    agentId,
    pr,
    status: "stopped" as const,
    returnedClients,
    attachedScreenshots,
    note: attachedScreenshots
      ? `Stopped. ${attachedScreenshots} attached screenshot(s) were not published; the next screenshot_pr for this PR carries them over.`
      : "Stopped. Start a new one with screenshot_pr when the human wants screenshots.",
  };
}
