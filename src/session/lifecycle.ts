import { spawnDisplacedRestore } from "../screenshot/restore-runner";
import { isScreenshotAgent, setAgentRemoteCancel } from "../db";
import { unbootSession } from "../boot";
import { unbootForAgent } from "../screenshot/boot";
import { recordNotPublished } from "../screenshot/publish";
import { killScreenshotTmux, returnClientsToSupervisor } from "../screenshot/session";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ARTIFACTS_DIR, CONTEXT_DIR, LOGS_DIR, sessionDocumentsDir } from "../paths";
import {
  deleteSession as dbDeleteSession,
  getAgent,
  getSession,
  listAgents,
  listSessionJiraTickets,
  listSessionDocuments,
  listSessionPrs,
  setSessionPrState,
  type SessionRow,
  type SessionPrRow,
  listInterruptedAgents,
  markAgentInterrupted,
  clearAgentInterrupted,
  isMonitorAgent,
  setAgentError,
  setAgentStatus,
  setSessionPrFixEnabled,
  setSessionPrWatchPid,
  setSessionStatus,
} from "../db";
import { spawnAgentRunner } from "../agent/detached";
import { cleanupRemoteAgents } from "../agent/remote-cleanup";
import { ensureSessionMonitorQuietly } from "../monitor/runner";
import { isAlive } from "../process/self";
import { tmuxKillSession, tmuxKillWorkspaceSession } from "./tmux";
import { setPrFix } from "./pr-fix";
import type { TackConfig } from "../config/schema";
import { selectRuntime } from "../runtimes";
import { supervisorPromptPath } from "../supervisor/prompt";
import { buildSessionCloseComment, closePr, ghViewerLogin } from "../projects/prs";
import { dependencyCheckoutPath, pruneWorktrees, purgeSessionWorktrees, primaryWorktreePath, removeDetachedWorktree, removeWorktree, sessionSnapshotsRoot } from "../worktree/worktree";

function kill(pid: number | null | undefined): void {
  if (pid === process.pid || !isAlive(pid)) return;
  try {
    process.kill(pid!, "SIGTERM");
  } catch {
    /* already gone */
  }
}

/** Stops a running agent: signals its process and marks it stopped. */
export function stopAgent(agentId: string): void {
  const a = getAgent(agentId);
  if (!a) return;
  kill(a.pid);
  if (a.placement === "remote" && (a.status === "running" || a.status === "pending")) setAgentRemoteCancel(agentId, true);
  if (a.status === "running" || a.status === "pending") setAgentStatus(agentId, "stopped");
  // The wrapper finalizes on SIGTERM too, but it may never have started (no tmux
  // and nobody attached), so release what the session booted here as well.
  if (isScreenshotAgent(a)) {
    try { returnClientsToSupervisor(a.session_id, a.id); } catch {}
    killScreenshotTmux(a.id);
    try { recordNotPublished(a.session_id, a.id); } catch {}
    unbootForAgent(a.session_id, a.id);
    try { spawnDisplacedRestore(a.session_id, a.id); } catch {}
  }
}

/** Stops a session and every agent under it (best-effort), including its PR
 * watcher. Note the session stays `active`, so `tack dashboard` will restart the
 * watcher on its next PR refresh while the session has open PRs — archive the
 * session to stop watching until restored. This does not mark work for resumption. */
export function stopSession(sessionId: string): void {
  const s = getSession(sessionId);
  if (s) {
    kill(s.pid);
    kill(s.jira_watch_pid);
    if (s.pr_watch_pid) {
      kill(s.pr_watch_pid);
      setSessionPrWatchPid(sessionId, null);
    }
  }
  for (const a of listAgents(sessionId)) stopAgent(a.id);
}

/** Hold is organizational plus an auto-fix pause: running agents, the supervisor
 * and the PR watcher keep going (hold never stops processes), but the watcher stops
 * spawning pr_fix agents because it skips sessions with `pr_fix_enabled` off.
 * Unhold resumes auto-fix unconditionally — even if the human had turned it off
 * before holding — since leaving hold means "pick this back up". The flag only
 * flips at the transition; `F` / `set_pr_fix` still work while held. Archived
 * sessions refuse both before anything is written. */
function setHold(sessionId: string, status: "active" | "on_hold"): void {
  const session = getSession(sessionId);
  if (!session) throw new Error(`Session ${sessionId} not found`);
  if (session.status === "archived") throw new Error(`Session ${sessionId} is archived; unarchive it instead`);
  setSessionStatus(sessionId, status);
}

export function holdSession(sessionId: string): void {
  setHold(sessionId, "on_hold");
  setSessionPrFixEnabled(sessionId, false);
}

/** With a config, enabling goes through `setPrFix` so the watcher is nudged like
 * the dashboard's All PRs auto-fix toggle (trigger failures are swallowed there, so unhold never
 * fails on them); without one, only the DB flag flips and the watcher picks it up
 * on its next tick. */
export async function unholdSession(sessionId: string, config?: TackConfig): Promise<void> {
  setHold(sessionId, "active");
  if (config) await setPrFix(sessionId, true, config);
  else setSessionPrFixEnabled(sessionId, true);
}

/** Stops and hides a session, remembering unfinished work so unarchive can resume it. */
export function archiveSession(sessionId: string): void {
  try { for (const result of unbootSession(null, sessionId)) if (result.error) console.error(result.error); } catch (error) { console.error(error); }
  // Attended screenshot sessions are never resumed headless; they just stop.
  for (const a of listAgents(sessionId)) if (!isScreenshotAgent(a)) markAgentInterrupted(a.id);
  stopSession(sessionId); // SIGTERMs the PR watcher too; an archived session is never re-watched
  tmuxKillSession(sessionId);
  for (const agent of listAgents(sessionId)) tmuxKillWorkspaceSession(agent.id);
  setSessionStatus(sessionId, "archived");
  void cleanupRemoteAgents(sessionId, listAgents(sessionId));
}

/** Restores interrupted agents; the human rejoins the supervisor separately. */
export function unarchiveSession(sessionId: string, config?: TackConfig | null): { resumedAgents: string[] } {
  setSessionStatus(sessionId, "active");
  ensureSessionMonitorQuietly(sessionId, config);
  const resumedAgents: string[] = [];
  const interrupted = listInterruptedAgents(sessionId);
  // Reset the whole cohort before launching: dependency gates must see pending
  // prerequisites, even if a dependent runner starts before its prerequisite.
  for (const a of interrupted) {
    clearAgentInterrupted(a.id);
    setAgentStatus(a.id, "pending");
  }
  for (const a of interrupted) {
    try {
      spawnAgentRunner(sessionId, a.id, { resume: true });
      resumedAgents.push(a.id);
    } catch (error) {
      setAgentError(a.id, error instanceof Error ? error.message : String(error));
      setAgentStatus(a.id, "failed");
    }
  }
  return { resumedAgents };
}

/**
 * Deletes a session and everything it left behind: stops live processes, removes
 * git worktrees and supervisor snapshots, drops the DB rows (agents/context/
 * amendments/prs cascade), and sweeps its on-disk artifacts/context/logs. With a
 * config, it first removes each agent's branch and `refs/tack-base` ref and the git
 * worktree entries in the project repos; without one those are left for `tack prune`.
 */
export function deleteSession(sessionId: string, config?: TackConfig | null): void {
  try { for (const result of unbootSession(null, sessionId)) if (result.error) console.error(result.error); } catch (error) { console.error(error); }
  stopSession(sessionId);
  const agents = listAgents(sessionId);
  tmuxKillSession(sessionId);
  for (const agent of agents) tmuxKillWorkspaceSession(agent.id);
  if (config) removeSessionGitState(sessionId, config);
  purgeSessionWorktrees(sessionId);
  void cleanupRemoteAgents(sessionId, agents, config);
  rmSync(sessionSnapshotsRoot(sessionId), { recursive: true, force: true });
  dbDeleteSession(sessionId);
  for (const dir of [ARTIFACTS_DIR, CONTEXT_DIR, LOGS_DIR]) {
    rmSync(join(dir, sessionId), { recursive: true, force: true });
  }
  rmSync(sessionDocumentsDir(sessionId), { recursive: true, force: true });
}

/** Without the prompt hook `first_prompt_at` is never stamped, so such runtimes are never eligible. */
export function isDiscardableEmptySession(session: SessionRow, runtimeSupportsPromptHook: boolean): boolean {
  return runtimeSupportsPromptHook
    && session.first_prompt_at == null
    && !session.title?.trim()
    && session.status !== "archived"
    && !hasStashedPrompt(session.id)
    && listAgents(session.id).filter((a) => !isMonitorAgent(a)).length === 0
    && listSessionPrs(session.id).length === 0
    && listSessionJiraTickets(session.id).length === 0
    && listSessionDocuments(session.id).length === 0;
}

function hasStashedPrompt(sessionId: string): boolean {
  try { return readFileSync(supervisorPromptPath(sessionId), "utf8").length > 0; }
  catch { return false; }
}

export function discardEmptySessionOnDetach(sessionId: string, config: TackConfig): boolean {
  try {
    const session = getSession(sessionId);
    if (!session?.runtime) return false;
    const supportsHook = selectRuntime(session.runtime)?.supportsUserPromptHook === true;
    if (!isDiscardableEmptySession(session, supportsHook)) return false;
    deleteSession(sessionId, config);
    return true;
  } catch {
    return false;
  }
}

/** Best-effort per step: an unconfigured project or a git failure never blocks the delete. */
function removeSessionGitState(sessionId: string, config: TackConfig): void {
  const repoFor = (project: string) => config.projects.find(p => p.name === project)?.path;
  const repos = new Set<string>();
  const agents = listAgents(sessionId);
  // Every worktree goes before any branch: git won't delete one that is still checked out.
  const worktrees = new Map<string, string>();
  for (const a of agents) {
    const repo = repoFor(a.project_name);
    if (repo && a.worktree_path) worktrees.set(a.worktree_path, repo);
  }
  for (const project of config.projects) worktrees.set(primaryWorktreePath(sessionId, project.name), project.path);
  for (const [path, repo] of worktrees) {
    if (!existsSync(path)) continue;
    try { removeDetachedWorktree(repo, path); repos.add(repo); }
    catch (error) { console.error(error); }
  }
  for (const a of agents) {
    const repo = repoFor(a.project_name);
    if (!a.branch || !repo) continue;
    try { removeWorktree({ repo, path: a.worktree_path ?? "", branch: a.branch, base: a.diff_base ?? "" }); repos.add(repo); }
    catch (error) { console.error(error); }
  }
  const snapshots = sessionSnapshotsRoot(sessionId);
  const snapshotNames = existsSync(snapshots) ? readdirSync(snapshots) : [];
  for (const project of config.projects) {
    const prNames = snapshotNames.filter(name => name.startsWith(`${project.name}@pr-`));
    for (const name of prNames) {
      const number = name.slice(`${project.name}@pr-`.length);
      if (/^\d+$/.test(number)) {
        try { spawnSync("git", ["update-ref", "-d", `refs/tack/pr/${number}`], { cwd: project.path }); } catch {}
      }
    }
    for (const detached of [join(snapshots, project.name), ...prNames.map(name => join(snapshots, name)), dependencyCheckoutPath(sessionId, project.name)]) {
      if (!existsSync(detached)) continue;
      try { removeDetachedWorktree(project.path, detached); repos.add(project.path); }
      catch (error) { console.error(error); }
    }
  }
  for (const repo of repos) {
    try { pruneWorktrees(repo); } catch (error) { console.error(error); }
  }
}

/** PRs Tack opened that are still open; adopted (`link_pr`) PRs are never closed. */
export function closableSessionPrs(sessionId: string): SessionPrRow[] {
  return listSessionPrs(sessionId).filter(pr => pr.state === "open" && pr.linked_at == null);
}

export interface ClosePrsResult {
  closed: SessionPrRow[];
  failed: Array<{ pr: SessionPrRow; error: string }>;
}

/**
 * Closes the session's Tack-opened PRs before an archive or delete. Never throws:
 * each failure is reported so the caller can surface it and still archive/delete.
 */
export async function closeSessionPrs(sessionId: string, config: TackConfig, reason: "archived" | "deleted"): Promise<ClosePrsResult> {
  const result: ClosePrsResult = { closed: [], failed: [] };
  for (const pr of closableSessionPrs(sessionId)) {
    try {
      const repoPath = config.projects.find(p => p.name === pr.project_name)?.path;
      if (!repoPath) throw new Error(`project ${pr.project_name ?? "(none)"} is not configured`);
      if (pr.number == null) throw new Error("PR number is unknown");
      const sender = await ghViewerLogin(repoPath).catch(() => null);
      await closePr(repoPath, pr.number, buildSessionCloseComment(sessionId, reason, sender));
      setSessionPrState(pr.id, "closed");
      result.closed.push(pr);
    } catch (error) {
      result.failed.push({ pr, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
