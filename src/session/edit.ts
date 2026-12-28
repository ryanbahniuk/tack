import { execFileSync } from "node:child_process";
import { isManualWorkspace } from "../db";
import { listPrFixAgents, type AgentRow, type SessionPrRow } from "../db";
import { baseRef, primaryWorktreePath, remoteDefaultBranch } from "../worktree/worktree";
import { linkedPr } from "./manual";

type EditTarget =
  | { ok: true; agent: AgentRow; path: string }
  | { ok: false; reason: "not_found" | "no_worktree" | "none" | "ambiguous" | "running"; candidates?: AgentRow[]; message: string };

export function editWorkspaceCandidates(agents: AgentRow[], exists: (path: string) => boolean): AgentRow[] {
  const paths = new Map<string, AgentRow>();
  for (const agent of agents) {
    const path = agent.worktree_path;
    if (!path || !exists(path)) continue;
    if (path === primaryWorktreePath(agent.session_id, agent.project_name) || (isManualWorkspace(agent) && !agent.session_pr_id)) paths.set(path, agent);
  }
  return [...paths.values()];
}

export function resolvePrimaryEditChoice(prs: SessionPrRow[], project: string | undefined, number: string | undefined):
  { ok: true; project: string; pr?: SessionPrRow } | { ok: false; message: string } {
  const matches = number ? prs.filter(p => p.number === Number(number) && (p.state === "open" || p.state === "draft")) : [];
  if (number && matches.length !== 1) return { ok: false, message: "Choose one unambiguous open session PR." };
  const pr = matches[0];
  if (project && pr && pr.project_name !== project) return { ok: false, message: "The PR belongs to a different project." };
  const name = pr?.project_name ?? project;
  if (!name) return { ok: false, message: "Choose a project or a PR with a project." };
  return { ok: true, project: name, ...(pr ? { pr } : {}) };
}

/** Resolve before touching the terminal: the CLI must never silently pick one of
 * several trees, and a running writer needs an explicit override in either UI.
 * Manual workspaces resolve like any worker but never need the override: no runtime
 * ever writes to them. */
export function resolveEditTarget(
  agents: AgentRow[], agentId: string | undefined, exists: (p: string) => boolean,
  opts: { force?: boolean } = {},
): EditTarget {
  let agent: AgentRow;
  if (agentId !== undefined) {
    const found = agents.find(a => a.id === agentId);
    if (!found) return { ok: false, reason: "not_found", message: `Agent ${agentId} is not in this session.` };
    if (!found.worktree_path || !exists(found.worktree_path))
      return { ok: false, reason: "no_worktree", message: `Agent ${agentId} has no worktree on disk.` };
    agent = found;
  } else {
    const candidates = agents.filter(a => a.worktree_path !== null && exists(a.worktree_path));
    if (!candidates.length) return { ok: false, reason: "none", message: "No agent worktrees exist on disk for this session." };
    if (candidates.length > 1) return { ok: false, reason: "ambiguous", candidates, message: "Several agent worktrees exist. Pass an agent id." };
    agent = candidates[0]!;
  }
  if (!opts.force && !isManualWorkspace(agent) && (agent.status === "pending" || agent.status === "running"))
    return { ok: false, reason: "running", message: `Agent ${agent.id} is still running. Use --force to edit its worktree anyway.` };
  return { ok: true, agent, path: agent.worktree_path! };
}

export interface WorkspaceBase {
  /** `origin/<branch>` when a remote base resolves, else the pinned fork point ref or sha. */
  ref: string;
  /** The remote branch name to fetch; null for the fork-point fallback. */
  remoteBranch: string | null;
  forkPoint: string | null;
  /** Commits on HEAD that aren't on `ref`; null when git couldn't count them. */
  ahead: number | null;
}

function tryGitIn(path: string, args: string[]): string | null {
  try { return execFileSync("git", ["-C", path, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null; }
  catch { return null; }
}

const resolves = (path: string, ref: string) => tryGitIn(path, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) !== null;

/** Never throws; null when neither a remote base nor a fork point resolves. */
export function workspaceBase(agent: AgentRow, prs: SessionPrRow[], path: string): WorkspaceBase | null {
  const linked = linkedPr(agent, prs);
  const candidates = [
    linked?.base_branch ? `origin/${linked.base_branch}` : null,
    tryRemoteDefault(path),
  ].filter((r): r is string => !!r && resolves(path, `refs/remotes/${r}`));
  let ref: string | null = candidates[0] ?? null;
  const remoteBranch = ref ? ref.slice("origin/".length) : null;
  if (!ref) {
    const pinned = agent.branch ? baseRef(agent.branch) : null;
    ref = pinned && resolves(path, pinned) ? pinned : agent.diff_base && resolves(path, agent.diff_base) ? agent.diff_base : null;
  }
  if (!ref) return null;
  const count = tryGitIn(path, ["rev-list", "--count", `${ref}..HEAD`]);
  return { ref, remoteBranch, forkPoint: tryGitIn(path, ["merge-base", ref, "HEAD"]), ahead: count === null ? null : Number(count) };
}

function tryRemoteDefault(path: string): string | null {
  try { return remoteDefaultBranch(path); } catch { return null; }
}

export function workspaceBaseLines(agent: AgentRow, prs: SessionPrRow[], path: string): string[] {
  const base = workspaceBase(agent, prs, path);
  if (!base) return [];
  const ref = shellArg(base.ref);
  const label = base.remoteBranch ? base.ref : `fork point ${base.ref}`;
  const count = base.ahead === null ? "" : ` · ${base.ahead} commit(s) on this branch`;
  const lines = [`Base: ${label}${count} — git log --oneline ${ref}..HEAD`];
  lines.push(base.remoteBranch
    ? `Rebase only these onto the latest base: git fetch origin ${shellArg(base.remoteBranch)} && git rebase -i ${ref}`
    : `Rewrite only these: git rebase -i ${ref}`);
  if (linkedPr(agent, prs)) lines.push("After a rebase, update the PR with git push --force-with-lease (a plain push is rejected).");
  return lines;
}

/** Hints are copyable shell commands, so paths and remote refs must remain single
 * arguments even when the worktree lives under a directory containing spaces. */
const shellArg = (value: string) => /^[a-zA-Z0-9_./:@+-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;

/** Observe only: workspace edits belong to the human until they commit/push, ask
 * the supervisor to open a PR, or discard the workspace. Comparing HEAD also catches already-committed edits. */
export function worktreeEditSummary(agent: AgentRow, prs: SessionPrRow[], path: string): string[] {
  const git = (...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  const branch = git("branch", "--show-current") || agent.branch || "detached HEAD";
  const status = git("status", "--short");
  const linked = isManualWorkspace(agent) ? prs.find(pr => pr.id === agent.session_pr_id) : undefined;
  const lines = [`Branch: ${branch}${linked ? ` (tracks PR #${linked.number})` : ""}`, status || "no uncommitted changes", ...workspaceBaseLines(agent, prs, path)];
  if (linked) {
    try {
      const [behind, ahead] = git("rev-list", "--left-right", "--count", `origin/${linked.head_branch}...HEAD`).split(/\s+/);
      lines.push(`Ahead ${ahead}, behind ${behind} vs origin/${linked.head_branch}`);
    } catch { /* remote tracking ref unavailable */ }
    lines.push(linked.head_branch ? `Commit your changes, then run git push origin ${shellArg(`HEAD:refs/heads/${linked.head_branch}`)}.` : "Commit your changes before pushing.");
    if (listPrFixAgents(linked.id).some(a => a.status === "pending" || a.status === "running" || (a.status === "done" && !a.post_fixed_at)))
      lines.push("Warning: a PR fix is in flight; pushing now may cause its push to be rejected.");
    return lines;
  }
  const pr = prs.find(pr => pr.agent_id === agent.id && (pr.state === "open" || pr.state === "draft"));
  if (pr && (status || git("rev-parse", "HEAD") !== pr.head_sha)) {
    lines.push("These edits aren't on the PR yet.");
    if (pr.head_branch) lines.push(`git -C ${shellArg(path)} commit -am "…" && git -C ${shellArg(path)} push origin ${shellArg(`HEAD:${pr.head_branch}`)}`);
    else lines.push("PR head branch is unavailable; refresh PR status before pushing.");
  } else if (!pr && isManualWorkspace(agent)) {
    lines.push(`Scratch workspace — ask the supervisor to open a PR to keep it, or discard it (dashboard T → D, or tack session discard ${agent.session_id} ${agent.id}).`);
  } else if (!pr) {
    lines.push("The supervisor's open_pr commits leftover changes when it opens the PR.");
  }
  return lines;
}
