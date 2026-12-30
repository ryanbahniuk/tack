import { tmuxAvailable, tmuxEnsureWorkspaceSession, tmuxSetWorkspaceStatusHint, tmuxWorkspaceSessionName, tmuxAttachArgs, tmuxClientEnv, tmuxHasSession, tmuxPrefixKey, insideTmux } from "./tmux";
import { agentRole, isManualWorkspace } from "../db";
import { withoutQuietRuntimeDrift } from "../runtimes/resolve";
import type { AgentRow, SessionPrRow } from "../db";
import { collapseHome } from "../paths";
import { resolveEditTarget, workspaceBase, worktreeEditSummary } from "./edit";
import { linkedPr, manualProjectCandidates, manualWorkspaceRisk, resolveManualProject, workspaceAtRisk, type WorkspaceRisk } from "./manual";

/**
 * Workspace shells: the dashboard `T` picker and `tack session shell` drop the human
 * into `$SHELL` inside a workspace (PR-linked or scratch) or any agent's worktree.
 */

const livePr = (pr: SessionPrRow) => (pr.state === "open" || pr.state === "draft") && !!pr.head_branch && !!pr.project_name;

/** `PR #N` for a PR workspace, `scratch <id>` for a fresh one, else the agent id. */
export function workspaceLabel(agent: AgentRow, prs: SessionPrRow[]): string {
  if (!isManualWorkspace(agent)) return agent.id;
  const pr = linkedPr(agent, prs);
  return pr ? `PR #${pr.number ?? "?"}` : `scratch ${agent.id}`;
}

/** A short dirty/ahead marker for picker rows; empty when the tree is clean. */
export function workspaceMarker(risk: WorkspaceRisk): string {
  return [risk.changes.length ? "uncommitted" : "", risk.ahead > 0 ? `ahead ${risk.ahead}` : ""].filter(Boolean).join(" · ");
}

export type ShellOption =
  | { kind: "pr"; label: string; detail?: string; project: string; pr: SessionPrRow; workspace?: AgentRow }
  | { kind: "workspace"; label: string; detail?: string; project: string; workspace: AgentRow }
  | { kind: "agent"; label: string; detail: string; project: string; agent: AgentRow }
  | { kind: "new"; label: string; project: string };

/**
 * The `T` picker's rows, in order: one per open/draft session PR that a workspace
 * could track (reusing its live PR workspace when one exists), then the other
 * workspaces still on disk, then a "New scratch" row per project, session projects
 * first. `markers` maps workspace ids to `workspaceMarker` output.
 */
export function shellPickerOptions(input: {
  projects: string[]; agents: AgentRow[]; prs: SessionPrRow[]; exists: (p: string) => boolean;
  markers?: Record<string, string>; collapse?: (p: string) => string; primaryPath?: (project: string) => string;
}): ShellOption[] {
  const { projects, agents, prs, exists, markers = {}, collapse = collapseHome } = input;
  const onDisk = agents.filter(a => isManualWorkspace(a) && !!a.worktree_path && exists(a.worktree_path));
  const detail = (a: AgentRow) => [a.branch, markers[a.id], collapse(a.worktree_path!)].filter(Boolean).join(" · ");
  const prRows: ShellOption[] = prs.filter(pr => livePr(pr) && projects.includes(pr.project_name!)).map(pr => {
    const workspace = onDisk.find(a => a.session_pr_id === pr.id);
    const label = `PR #${pr.number ?? "?"} ${pr.title ?? ""}`.trimEnd() + ` · ${pr.project_name}`;
    return workspace
      ? { kind: "pr", label, detail: `workspace ${detail(workspace)}`, project: pr.project_name!, pr, workspace }
      : { kind: "pr", label, detail: pr.head_branch ?? undefined, project: pr.project_name!, pr };
  });
  const claimed = new Set(prRows.flatMap(o => o.kind === "pr" && o.workspace ? [o.workspace.id] : []));
  const workspaceRows: ShellOption[] = onDisk.filter(a => !claimed.has(a.id)).map(a => {
    const pr = linkedPr(a, prs);
    const branch = pr?.head_branch ?? a.branch;
    const label = pr ? [`workspace ${a.id}`, branch, a.project_name].filter(part => part != null).join(" · ") : `scratch ${a.id} · ${a.project_name}`;
    return { kind: "workspace", label, detail: detail(a), project: a.project_name, workspace: a };
  });
  const agentRows: ShellOption[] = agents.filter(a => !isManualWorkspace(a) && !!a.worktree_path && exists(a.worktree_path) && a.worktree_path !== input.primaryPath?.(a.project_name)).map(a => ({
    kind: "agent", label: `${a.id} · ${agentRole(a) ?? "worker"} · ${a.project_name}`,
    detail: [a.branch, collapse(a.worktree_path!)].filter(Boolean).join(" · "), project: a.project_name, agent: a,
  }));
  const newRows: ShellOption[] = manualProjectCandidates(projects, agents)
    .map(project => ({ kind: "new", label: `New scratch · ${project}`, project }));
  return [...prRows, ...workspaceRows, ...agentRows, ...newRows];
}

/** The workspace a picker row already points at, if any ("New scratch" rows and
 * PRs without a workspace yet have none). */
export const optionWorkspace = (o: ShellOption): AgentRow | undefined => o.kind === "new" || o.kind === "agent" ? undefined : o.workspace;

export function shellEnv(agent: AgentRow, prs: SessionPrRow[], path = agent.worktree_path): Record<string, string> {
  const pr = linkedPr(agent, prs);
  const base = path ? workspaceBase(agent, prs, path) : null;
  return {
    TACK_SESSION_ID: agent.session_id,
    TACK_WORKSPACE_ID: agent.id,
    ...(pr?.number != null ? { TACK_PR_NUMBER: String(pr.number) } : {}),
    ...(base ? { TACK_BASE_REF: base.ref } : {}),
    ...(base?.forkPoint ? { TACK_FORK_POINT: base.forkPoint } : {}),
  };
}

export function shellBanner(agent: AgentRow, prs: SessionPrRow[], path: string, returnTo: "dashboard" | "cli", tmux = false): string[] {
  let summary: string[];
  try { summary = worktreeEditSummary(agent, prs, path); }
  catch (err) { summary = [`Could not summarize the worktree: ${(err as Error).message}`]; }
  return [
    `tack workspace · ${workspaceLabel(agent, prs)} · ${agent.project_name} · ${collapseHome(path)}`,
    ...summary,
    `${returnTo === "dashboard" ? "exit to return to the dashboard" : "exit to leave the workspace shell"}${tmux ? ` (or ${insideTmux() ? `${tmuxPrefixKey()} ` : ""}${tmuxPrefixKey()} d to detach)` : ""}`,
  ];
}

/** One line for the dashboard after the shell exits, e.g.
 * `PR #12 · ahead 1 · uncommitted changes · git push to update`. */
export function shellExitNotice(agent: AgentRow, prs: SessionPrRow[], risk: WorkspaceRisk = manualWorkspaceRisk(agent, prs), parked = false): string {
  const parts = [workspaceLabel(agent, prs)];
  if (risk.ahead > 0) parts.push(`ahead ${risk.ahead}`);
  if (risk.changes.length) parts.push("uncommitted changes");
  if (!workspaceAtRisk(risk)) parts.push("clean");
  if (!isManualWorkspace(agent)) return [...parts, ...(parked ? ["shell parked", "T to reattach"] : [])].join(" · ");
  if (linkedPr(agent, prs)) {
    if (risk.changes.length) parts.push("commit, then git push to update");
    else if (risk.ahead > 0) parts.push("git push to update");
  } else {
    parts.push(workspaceAtRisk(risk) ? "ask the supervisor to open a PR, or T → D to discard" : "T → D to discard");
  }
  if (parked) parts.push("shell parked", "T to reattach");
  return parts.join(" · ");
}

/** Prints the banner, runs `$SHELL` (else `/bin/sh`) in the worktree with inherited
 * stdio, and resolves once it exits. */
export async function runWorkspaceShell(agent: AgentRow, prs: SessionPrRow[], path: string, returnTo: "dashboard" | "cli", shellInTmux = true): Promise<boolean> {
  const env = { ...shellEnv(agent, prs, path), TACK_RETURN_TO: returnTo };
  const shell = process.env.SHELL || "/bin/sh";
  const useTmux = shellInTmux && tmuxAvailable() && tmuxEnsureWorkspaceSession(agent.id, path, env, shell);
  if (useTmux) tmuxSetWorkspaceStatusHint(agent.id, workspaceLabel(agent, prs), agent.project_name, returnTo);
  for (const line of shellBanner(agent, prs, path, returnTo, useTmux)) console.log(line);
  await Bun.spawn(useTmux ? ["tmux", ...tmuxAttachArgs(tmuxWorkspaceSessionName(agent.id))] : [shell], {
    cwd: path, env: withoutQuietRuntimeDrift(useTmux ? tmuxClientEnv() : { ...process.env, ...env }),
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  }).exited;
  return useTmux && tmuxHasSession(tmuxWorkspaceSessionName(agent.id));
}

export type ShellTarget =
  | { ok: true; kind: "existing"; agent: AgentRow; path: string }
  | { ok: true; kind: "create"; project: string; pr?: SessionPrRow }
  | { ok: false; message: string; candidates?: AgentRow[]; projects?: string[] };

/**
 * What `tack session shell` opens. `--pr N` reuses or creates that PR's workspace on
 * its own; `--new [project]` resolves the project like `session edit --new`; else
 * the agent id (or the sole worktree) resolves exactly like `session edit`.
 */
export function resolveShellTarget(input: {
  projects: string[]; agents: AgentRow[]; prs: SessionPrRow[]; exists: (p: string) => boolean;
  agentId?: string; newWorkspace?: boolean; prNumber?: string; force?: boolean;
}): ShellTarget {
  const { projects, agents, prs, exists, agentId } = input;
  if (input.prNumber !== undefined) {
    if (agentId) return { ok: false, message: "--pr picks the workspace itself; don't also pass an agent or project." };
    const matches = prs.filter(p => String(p.number) === input.prNumber && (p.state === "open" || p.state === "draft"));
    if (matches.length !== 1) return { ok: false, message: `No single open session PR #${input.prNumber}.` };
    const pr = matches[0]!;
    if (!pr.head_branch) return { ok: false, message: `PR #${pr.number} has no head branch yet; refresh PR status first.` };
    const existing = agents.find(a => isManualWorkspace(a) && a.session_pr_id === pr.id && a.worktree_path && exists(a.worktree_path));
    if (existing) return { ok: true, kind: "existing", agent: existing, path: existing.worktree_path! };
    if (!pr.project_name || !projects.includes(pr.project_name)) return { ok: false, message: `PR #${pr.number}'s project "${pr.project_name ?? "?"}" is not configured.` };
    return { ok: true, kind: "create", project: pr.project_name, pr };
  }
  if (input.newWorkspace) {
    const resolved = resolveManualProjectFor(projects, agents, agentId);
    return resolved.ok ? { ok: true, kind: "create", project: resolved.project } : resolved;
  }
  const target = resolveEditTarget(agents, agentId, exists, { force: input.force });
  if (!target.ok) return { ok: false, message: target.reason === "running" ? target.message.replace("edit", "open a shell in") : target.message, candidates: target.candidates };
  return { ok: true, kind: "existing", agent: target.agent, path: target.path };
}

function resolveManualProjectFor(projects: string[], agents: AgentRow[], requested: string | undefined) {
  const r = resolveManualProject(projects, agents, requested);
  return r.ok ? r : { ok: false as const, message: r.message, projects: r.candidates };
}
