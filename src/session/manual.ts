import { tmuxKillWorkspaceSession } from "./tmux";
import { isManualWorkspace, isPrFixAgent } from "../db";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import type { TackConfig } from "../config/schema";
import { acquirePrimaryLock, createManualAgent, deleteAgent, listAgents, listSessionPrs, releasePrimaryLock, type AgentRow, type SessionPrRow } from "../db";
import { acquirePrimaryForBranch, acquirePrimaryWorktree, createManualPrWorktree, createPrimaryWorktree, createWorktree, existingWorktree, headBranch, primaryWorktreePath, removeWorktree, untrackedFiles, worktreeDiff } from "../worktree/worktree";
import { shortId } from "../util/id";

/**
 * Manual workspaces: a clean, session-scoped worktree a human edits by hand. Each
 * one is an `agents` row with `workspace_type = "manual"` so it shows up wherever workers do
 * (check_agents, check_conflicts, open_pr, the dashboard), but it has no runtime
 * conversation — runners, resume and continue_agent all refuse it.
 */

/** Thrown wherever something would run a manual row as a runtime conversation. */
export const MANUAL_NOT_RUNNABLE =
  "is a manual workspace (the human's hand edits) with no agent conversation; it is never run, resumed or continued";

/** Projects a new manual workspace could target, in the order a chooser shows them:
 * projects this session's agents already work on first (the likely pick), then the
 * rest of the config. Session projects missing from the config are dropped — a
 * worktree needs the project's repo path. */
export function manualProjectCandidates(projects: string[], sessionAgents: Pick<AgentRow, "project_name">[]): string[] {
  return sessionFirst(projects, sessionProjects(projects, sessionAgents));
}

const sessionFirst = (projects: string[], fromSession: string[]) =>
  [...fromSession, ...projects.filter(p => !fromSession.includes(p))];

/** Distinct configured projects the session's agents use, in first-use order. */
function sessionProjects(projects: string[], sessionAgents: Pick<AgentRow, "project_name">[]): string[] {
  return [...new Set(sessionAgents.map(a => a.project_name))].filter(p => projects.includes(p));
}

export type ManualProjectResolution =
  | { ok: true; project: string }
  | { ok: false; message: string; candidates: string[] };

/**
 * Which project `tack session edit <session> --new [project]` targets. An explicit
 * name must be configured. Omitted resolves only when unambiguous — the only
 * configured project, or the only project the session's agents use — so the CLI
 * never silently forks a worktree off the wrong repo.
 */
export function resolveManualProject(
  projects: string[], sessionAgents: Pick<AgentRow, "project_name">[], requested: string | undefined,
): ManualProjectResolution {
  const fromSession = sessionProjects(projects, sessionAgents);
  const candidates = sessionFirst(projects, fromSession);
  if (requested !== undefined && requested !== "") {
    if (projects.includes(requested)) return { ok: true, project: requested };
    return { ok: false, message: `Unknown project "${requested}".`, candidates };
  }
  if (projects.length === 0) return { ok: false, message: "No projects are configured.", candidates };
  if (projects.length === 1) return { ok: true, project: projects[0]! };
  if (fromSession.length === 1) return { ok: true, project: fromSession[0]! };
  return { ok: false, message: "Several projects could host this workspace. Pass a project name.", candidates };
}

/**
 * Creates a manual workspace: a fresh `tack/<session>/<id>` worktree forked from the
 * up-to-date remote default branch (fork point pinned), then its `manual` row. The
 * worktree comes first so a failed fetch/checkout leaves no orphan row behind.
 */
export function createManualWorkspace(config: TackConfig, sessionId: string, projectName: string, pr?: SessionPrRow): AgentRow {
  const project = config.projects.find(p => p.name === projectName);
  if (!project) throw new Error(`Unknown project "${projectName}"`);
  if (pr) {
    if (pr.session_id !== sessionId || pr.project_name !== projectName || !pr.head_branch || !["open", "draft"].includes(pr.state ?? "")) throw new Error("PR is not an open session PR with a head branch");
    const existing = listAgents(sessionId).find(a => isManualWorkspace(a) && a.session_pr_id === pr.id && a.worktree_path && a.worktree_path !== primaryWorktreePath(sessionId, projectName) && existsSync(a.worktree_path));
    if (existing) return existing;
  }
  const id = shortId("agt");
  const wt = pr ? createManualPrWorktree(project.path, sessionId, id, pr.head_branch!) : createWorktree(project.path, sessionId, id);
  return createManualAgent({ id, sessionId, projectName, worktreePath: wt.path, branch: wt.branch, diffBase: wt.base, sessionPrId: pr?.id });
}

/** `target` checks out that worker's or reviewer's branch; without it the primary opens as it is. */
export function openManualPrimary(config: TackConfig, sessionId: string, projectName: string, pr?: SessionPrRow, target?: AgentRow): AgentRow {
  const project = config.projects.find(p => p.name === projectName);
  if (!project) throw new Error(`Unknown project "${projectName}"`);
  const path = primaryWorktreePath(sessionId, projectName);
  const id = shortId("agt");
  const agentBranch = target && !target.workspace_type && !isPrFixAgent(target) ? target.branch : null;
  let wt;
  if (pr) {
    if (pr.session_id !== sessionId || pr.project_name !== projectName || !pr.head_branch || !["open", "draft"].includes(pr.state ?? "")) throw new Error("PR is not an open session PR with a head branch");
    wt = acquirePrimaryWorktree(project.path, sessionId, projectName, pr.head_branch, id, process.pid, "manual");
  } else if (agentBranch) {
    wt = acquirePrimaryForBranch(project.path, sessionId, projectName, { branch: agentBranch }, id, process.pid, "manual");
  } else if (existsSync(path)) {
    const lock = acquirePrimaryLock(sessionId, projectName, id, process.pid, "manual");
    if (!lock.ok) throw new Error(`Primary worktree is held by ${lock.holder.holder_agent_id} (${lock.holder.kind})`);
    try { wt = existingWorktree(project.path, path, headBranch(path) ?? `tack/${sessionId}/primary`); }
    catch (error) { releasePrimaryLock(sessionId, projectName, id); throw error; }
  } else {
    const lock = acquirePrimaryLock(sessionId, projectName, id, process.pid, "manual");
    if (!lock.ok) throw new Error(`Primary worktree is held by ${lock.holder.holder_agent_id} (${lock.holder.kind})`);
    try { wt = createPrimaryWorktree(project.path, sessionId, projectName); }
    catch (error) { releasePrimaryLock(sessionId, projectName, id); throw error; }
  }
  const existingPrId = !pr ? [...listAgents(sessionId)].reverse().find(a => a.worktree_path === path && a.branch === wt.branch && a.session_pr_id)?.session_pr_id : null;
  try { return createManualAgent({ id, sessionId, projectName, worktreePath: wt.path, branch: wt.branch, diffBase: wt.base, sessionPrId: pr?.id ?? existingPrId ?? undefined }); }
  catch (error) { releasePrimaryLock(sessionId, projectName, id); throw error; }
}

/**
 * The live diff of a manual workspace against its fork point. Unlike a worker, a
 * manual row never "finishes", so there is no captured diff to read; this reads the
 * worktree as it is now. `git diff` can't see untracked files, so they're listed
 * separately (open_pr's commit would include them). Empty when nothing changed or the
 * worktree is gone.
 */
export function manualWorkspaceDiff(agent: AgentRow, repo: string): string {
  if (!agent.worktree_path || !agent.branch || !existsSync(agent.worktree_path)) return "";
  const diff = worktreeDiff({ repo, path: agent.worktree_path, branch: agent.branch, base: agent.diff_base ?? "HEAD" },
    agent.diff_base ?? undefined);
  const untracked = untrackedFiles(agent.worktree_path);
  return diff + (untracked.length ? `${diff ? "\n" : ""}# Untracked files (not yet committed):\n${untracked.map(f => `#   ${f}`).join("\n")}\n` : "");
}

/** Work a discard would destroy: tree changes, plus commits that exist only locally —
 * beyond the pinned fork point for a scratch workspace, beyond `origin/<head>` for a
 * PR workspace. */
export interface WorkspaceRisk {
  /** `git status --short` lines (uncommitted and untracked). */
  changes: string[];
  /** Local-only commits, counted against `against`. */
  ahead: number;
  against: string | null;
}

export const workspaceAtRisk = (risk: WorkspaceRisk) => risk.changes.length > 0 || risk.ahead > 0;

/** Human-readable lines for a confirmation or refusal; empty when nothing is at risk. */
export function describeWorkspaceRisk(risk: WorkspaceRisk): string[] {
  const lines: string[] = [];
  if (risk.changes.length) lines.push(`${risk.changes.length} uncommitted/untracked file(s)`);
  if (risk.ahead > 0) lines.push(`${risk.ahead} commit(s) not on ${risk.against}`);
  return lines;
}

/** The session PR a PR workspace tracks, if any. */
export const linkedPr = (agent: AgentRow, prs: SessionPrRow[]) =>
  isManualWorkspace(agent) && agent.session_pr_id ? prs.find(p => p.id === agent.session_pr_id) : undefined;

function tryGit(args: string[], cwd: string): string | null {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return r.status === 0 ? r.stdout.trimEnd() : null;
}

/** Reads the worktree when it exists; otherwise the leftover local branch in `repo`,
 * so a deleted directory never hides commits its branch still holds. */
export function manualWorkspaceRisk(agent: AgentRow, prs: SessionPrRow[], repo?: string): WorkspaceRisk {
  const live = !!agent.worktree_path && existsSync(agent.worktree_path);
  const cwd = live ? agent.worktree_path! : repo;
  const tip = live ? "HEAD" : agent.branch ? `refs/heads/${agent.branch}` : null;
  const changes = live ? (tryGit(["status", "--short"], cwd!) ?? "").split("\n").filter(Boolean) : [];
  if (!cwd || !tip || tryGit(["rev-parse", "--verify", "--quiet", tip], cwd) === null) return { changes, ahead: 0, against: null };
  const pr = linkedPr(agent, prs);
  const bases = [...(pr?.head_branch ? [`origin/${pr.head_branch}`] : []), ...(agent.diff_base ? [agent.diff_base] : [])];
  for (const base of bases) {
    const count = tryGit(["rev-list", "--count", `${base}..${tip}`], cwd);
    if (count !== null) return { changes, ahead: Number(count), against: base === agent.diff_base ? "its fork point" : base };
  }
  return { changes, ahead: 0, against: null };
}

export type DiscardResult =
  | { ok: true; agent: AgentRow; removedWorktree: string | null; removedBranch: string | null }
  | { ok: false; reason: "not_found" | "not_manual" | "open_pr" | "at_risk" | "no_project"; message: string; risk?: WorkspaceRisk };

/**
 * Throws away a manual workspace: its worktree, local branch and base ref, then its
 * row. Never touches a remote branch, and refuses non-manual rows, a workspace that
 * an open PR was opened from, and (without `force`) one holding work that exists
 * only locally. Deleting the row is safe: only amendments and pr_fix_runs reference
 * agents by foreign key, and a manual row never owns either.
 */
export function discardManualWorkspace(
  config: TackConfig, sessionId: string, agentId: string, opts: { force?: boolean } = {},
): DiscardResult {
  const agent = listAgents(sessionId).find(a => a.id === agentId);
  if (!agent) return { ok: false, reason: "not_found", message: `${agentId} is not in session ${sessionId}.` };
  if (agent.worktree_path === primaryWorktreePath(sessionId, agent.project_name))
    return { ok: false, reason: "not_manual", message: `${agentId} uses a primary worktree; primary worktrees cannot be discarded.` };
  if (!isManualWorkspace(agent)) return { ok: false, reason: "not_manual", message: `${agentId} is not a workspace; only workspaces can be discarded.` };
  const prs = listSessionPrs(sessionId);
  const authored = prs.find(p => p.agent_id === agent.id && (p.state === "open" || p.state === "draft"));
  if (authored) return { ok: false, reason: "open_pr", message: `PR #${authored.number ?? "?"} was opened from ${agentId} and is still ${authored.state}; close it first.` };
  const repo = config.projects.find(p => p.name === agent.project_name)?.path;
  if (!repo) return { ok: false, reason: "no_project", message: `Project "${agent.project_name}" is not configured, so ${agentId}'s worktree can't be removed safely.` };
  const risk = manualWorkspaceRisk(agent, prs, repo);
  if (workspaceAtRisk(risk) && !opts.force)
    return { ok: false, reason: "at_risk", risk, message: `${agentId} holds work that would be lost: ${describeWorkspaceRisk(risk).join(", ")}. Pass --force to discard it anyway.` };
  tmuxKillWorkspaceSession(agent.id);
  const path = agent.worktree_path && existsSync(agent.worktree_path) ? agent.worktree_path : null;
  if (agent.branch) removeWorktree({ repo, path: agent.worktree_path ?? "", branch: agent.branch, base: agent.diff_base ?? "" });
  else if (path) rmSync(path, { recursive: true, force: true });
  deleteAgent(agent.id);
  return { ok: true, agent, removedWorktree: path, removedBranch: agent.branch };
}
