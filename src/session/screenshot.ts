import { prepareAgent } from "../agent/execute";
import type { TackConfig } from "../config/schema";
import { getDb, getSession, listAgents, listSessionPrs, setAgentError, setAgentStatus, setAgentWorktree } from "../db";
import { checkModelOffered } from "../runtimes/availability";
import { ensurePrWorktree } from "../worktree/worktree";
import { carryOverScreenshots, readScreenshotPublish } from "../screenshot/attach";
import { bringClientsToScreenshot, screenshotAttachCommand, screenshotModel, screenshotSessionNote, startScreenshotTmux } from "../screenshot/session";
import { resolveSessionPr } from "./pr-ref";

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
  { pr: ref, prompt, model, switchClients }: { pr: number | string; prompt: string; model?: string; switchClients?: boolean },
  deps: { checkModel?: typeof checkModelOffered; worktree?: typeof ensurePrWorktree; launch?: typeof startScreenshotTmux; bringClients?: typeof bringClientsToScreenshot } = {},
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
  const shots = listAgents(sessionId).filter((a) => a.kind === "screenshot" && a.session_pr_id === pr.id);
  const busy = shots.find((a) => a.status === "pending" || a.status === "running");
  if (busy) throw new Error(`Screenshot session ${busy.id} is already ${busy.status} for ${tag}; the human attaches with \`${screenshotAttachCommand(sessionId, busy.id)}\`.`);
  const m = screenshotModel(config, model);
  const offered = (deps.checkModel ?? checkModelOffered)(config, m);
  if (!offered.ok) throw new Error(`Refusing to screenshot: ${offered.message}`);
  const agent = prepareAgent({ session, project, model: m, kind: "screenshot", sessionPrId: pr.id, prompt: prompt.trim() });
  let worktreePath: string;
  try {
    const worktree = (deps.worktree ?? ensurePrWorktree)(project.path, session.id, agent.id, pr.head_branch);
    setAgentWorktree(agent.id, worktree.path, worktree.branch);
    getDb().prepare("UPDATE agents SET diff_base = COALESCE(diff_base, ?) WHERE id = ?").run(worktree.base, agent.id);
    worktreePath = worktree.path;
  } catch (error) {
    setAgentError(agent.id, `Could not check out ${tag}: ${(error as Error).message}`);
    setAgentStatus(agent.id, "failed");
    throw error;
  }
  const unpublished = [...shots].reverse().find((a) => ["not_published", "failed"].includes(readScreenshotPublish(sessionId, a.id)?.status ?? ""));
  const carried = unpublished ? carryOverScreenshots(sessionId, unpublished.id, agent.id).length : 0;
  const launched = (deps.launch ?? startScreenshotTmux)(sessionId, { id: agent.id, worktree_path: worktreePath });
  const switchedClients = launched && switchClients ? (deps.bringClients ?? bringClientsToScreenshot)(sessionId, agent.id) : 0;
  return {
    switchedClients,
    agentId: agent.id,
    pr: pr.number,
    model: m.key,
    attach: screenshotAttachCommand(sessionId, agent.id),
    launched,
    ...(carried ? { carriedOver: carried } : {}),
    note: switchedClients > 0
      ? "Tack switched the human’s terminal to the screenshot session and will return them to this supervisor session when it ends. They need Chrome open with the Claude in Chrome extension connected."
      : screenshotSessionNote(launched),
  };
}
