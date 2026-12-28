import { existsSync } from "node:fs";
import { agentRole, type AgentRole } from "../db";
import { isPrFixAgent, isScreenshotAgent } from "../db";
import type { Project, TackConfig } from "../config/schema";
import { claimBootLink, releasePrimaryLock, finalizeBootLink, deleteOwnedBootLink, getBootLink, listAgents, listBootLinks, listSessionPrs, type AgentRow, type BootLink } from "../db";
import { acquirePrimaryForBranch, dependencyCheckoutPath, ensureDependencyCheckout, headBranch, primaryWorktreePath } from "../worktree/worktree";
import { bootDependencies } from "./dependencies";
import { readArtifact, writeBootPlan } from "../artifacts/store";
import { buildPlan, resolveRecipe, type BootPlan } from "./recipe";
import { bootLogPath, processAlive, probe, runSteps, startRun, stopRun } from "./exec";
import { resolveBootTarget } from "./resolve";

export type BootOutcome = {
  project: string; status: "booted" | "failed" | "skipped" | "locked"; error?: string; holder?: string;
  displaced?: { sessionId: string; agentId: string | null; worktreePath?: string | null };
  dependencyOf?: string; defaultBranch?: string; choices?: BootChoice[];
};
export type BootChoice = { agentId: string; kind: AgentRole | null; branch: string | null; prNumber: number | null };
export type BootOptions = { projects?: string[]; agents?: Record<string, string>; steal?: boolean; onProgress?: (message: string) => void; restoreCheckouts?: string[]; restart?: boolean };
function workerPids(row: BootLink): Record<string, number> {
  try { return JSON.parse(row.worker_pids ?? "{}") as Record<string, number>; } catch { return {}; }
}
function teardown(row: BootLink): void {
  stopRun(row.pid);
  for (const pid of Object.values(workerPids(row))) stopRun(pid);
  if (!row.plan_path) throw new Error("Stored boot plan is missing.");
  const plan = JSON.parse(readArtifact(row.plan_path)) as BootPlan;
  runSteps(plan, plan.down, row.log_path ?? bootLogPath(row.session_id, row.project_name));
}
/** Worktrees that make a project bootable without naming an agent. PR-fix and
 * screenshot agents only ever boot by explicit agent id. */
function autoBootable(a: ReturnType<typeof listAgents>[number]): boolean {
  return !isPrFixAgent(a) && !isScreenshotAgent(a) && !!a.worktree_path && existsSync(a.worktree_path);
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
class BootChoiceError extends Error { constructor(message: string, readonly candidates: AgentRow[]) { super(message); } }
type Target = { path: string; agentId: string | null; branch: string; checkout: boolean };
function bootTarget(config: TackConfig, sessionId: string, project: Project, agents: AgentRow[], opts: BootOptions, dependencyOf: string | undefined): Target {
  const pinned = opts.agents?.[project.name];
  const checkoutPath = dependencyCheckoutPath(sessionId, project.name);
  const existing = () => ({ ...ensureDependencyCheckout(project.path, sessionId, project.name, config), agentId: null, checkout: true });
  if (!pinned && opts.restoreCheckouts?.includes(project.name) && existsSync(checkoutPath)) return existing();
  const target = resolveBootTarget(agents, project.name, pinned, existsSync);
  if (target.ok) return { path: target.path, agentId: target.agent.id, branch: target.agent.branch ?? "", checkout: false };
  if (!pinned && target.reason === "none") return { ...ensureDependencyCheckout(project.path, sessionId, project.name, config, phase => opts.onProgress?.(`${project.name}: ${phase}`)), agentId: null, checkout: true };
  if (target.reason === "ambiguous") throw new BootChoiceError(target.message, target.candidates ?? []);
  throw new Error(target.message);
}
export function bootSession(config: TackConfig, sessionId: string, opts: BootOptions = {}): BootOutcome[] {
  const agents = listAgents(sessionId);
  const requested = opts.projects?.length ? new Set(opts.projects) : null;
  const outcomes: BootOutcome[] = [];
  for (const name of requested ?? []) if (!config.projects.some(p => p.name === name)) outcomes.push({ project: name, status: "failed", error: `Unknown project ${name}.` });
  const roots = config.projects.filter(project => requested ? requested.has(project.name) : agents.some(a => a.project_name === project.name && autoBootable(a)));
  const rootNames = new Set(roots.map(p => p.name));
  const queue: { project: Project; dependencyOf?: string }[] = [];
  const seen = new Set<string>();
  for (const project of roots) {
    let dependencies: string[];
    try { dependencies = bootDependencies(config, project.name); }
    catch (error) { seen.add(project.name); outcomes.push({ project: project.name, status: "failed", error: message(error) }); continue; }
    for (const name of dependencies) {
      const dependency = config.projects.find(p => p.name === name);
      if (!dependency || seen.has(name)) continue;
      seen.add(name);
      queue.push(rootNames.has(name) ? { project: dependency } : { project: dependency, dependencyOf: project.name });
    }
    if (!seen.has(project.name)) { seen.add(project.name); queue.push({ project }); }
  }
  for (const { project, dependencyOf } of queue) {
    if (dependencyOf && listBootLinks(sessionId).some(r => r.project_name === project.name && r.status === "running")) continue;
    for (const outcome of bootProject(config, sessionId, project, agents, opts, dependencyOf, !!requested))
      outcomes.push(dependencyOf ? { ...outcome, dependencyOf } : outcome);
  }
  return outcomes;
}
function bootProject(config: TackConfig, sessionId: string, project: Project, agents: AgentRow[], opts: BootOptions, dependencyOf: string | undefined, requested: boolean): BootOutcome[] {
  if (!project.boot && !requested && !dependencyOf) return [{ project: project.name, status: "skipped" }];
  opts.onProgress?.(`Booting ${project.name}${dependencyOf ? ` (dependency of ${dependencyOf})` : ""}...`);
  let row: BootLink | undefined;
  let claimed = false;
  let displaced: BootOutcome["displaced"];
  let defaultBranch: string | undefined;
  let unlock: (() => void) | undefined;
  const extra = () => ({ ...(displaced ? { displaced } : {}), ...(defaultBranch ? { defaultBranch } : {}) });
  try {
    const recipe = resolveRecipe(config, project);
    const target = bootTarget(config, sessionId, project, agents, opts, dependencyOf);
    if (target.checkout) defaultBranch = target.branch;
    // Never serve another agent's branch from the shared primary: check out the selected one under its lock.
    if (target.agentId && target.branch && target.path === primaryWorktreePath(sessionId, project.name) && headBranch(target.path) !== target.branch) {
      const holder = target.agentId;
      acquirePrimaryForBranch(project.path, sessionId, project.name, { branch: target.branch }, holder, process.pid);
      unlock = () => releasePrimaryLock(sessionId, project.name, holder);
    }
    const plan = buildPlan(recipe, { project: project.name, path: target.path, session: sessionId, agent: target.agentId ?? "", branch: target.branch });
    const planPath = writeBootPlan(sessionId, project.name, JSON.stringify(plan));
    const log = bootLogPath(sessionId, project.name);
    const now = new Date().toISOString();
    row = { lock: plan.lock, session_id: sessionId, agent_id: target.agentId, project_name: project.name, worktree_path: target.path, pid: null, worker_pids: null, plan_path: planPath, log_path: log, status: "booting", error: null, started_at: now, updated_at: now };
    const claim = claimBootLink(row, !!opts.steal);
    if (!claim.claimed) return [{ project: project.name, status: "locked", holder: claim.holder, ...extra() }];
    claimed = true;
    if (claim.previous && claim.previous.session_id !== sessionId && (claim.previous.status === "running" || claim.previous.status === "booting"))
      displaced = { sessionId: claim.previous.session_id, agentId: claim.previous.agent_id, worktreePath: claim.previous.worktree_path };
    // The claim is committed before any shell command. Teardown remains best
    // effort because a stale or stolen process may already have disappeared.
    if (claim.previous) try { teardown(claim.previous); } catch (error) { opts.onProgress?.(`${project.name}: teardown: ${message(error)}`); }
    for (const old of listBootLinks(sessionId).filter(r => r.project_name === project.name && r.lock !== plan.lock)) {
      try { teardown(old); } catch (error) { opts.onProgress?.(`${project.name}: teardown: ${message(error)}`); }
      finally { deleteOwnedBootLink(old); }
    }
    runSteps(plan, plan.up, log, opts.onProgress);
    if (plan.run) opts.onProgress?.(`${project.name}: ${plan.run}`);
    row.pid = plan.run ? startRun(plan, plan.run, log) : null;
    const pids: Record<string, number> = {};
    try {
      for (const worker of plan.workers ?? []) {
        opts.onProgress?.(`${project.name}: ${worker.run}`);
        pids[worker.name] = startRun(plan, worker.run, bootLogPath(sessionId, project.name, worker.name));
        row.worker_pids = JSON.stringify(pids);
      }
    } catch (error) {
      stopRun(row.pid);
      for (const pid of Object.values(pids)) stopRun(pid);
      row.pid = null; row.worker_pids = null;
      throw error;
    }
    row.status = "running"; row.updated_at = new Date().toISOString();
    if (!finalizeBootLink(row)) {
      const holder = getBootLink(row.lock)?.session_id;
      try { teardown(row); } catch (error) { opts.onProgress?.(`${project.name}: teardown: ${message(error)}`); }
      return [{ project: project.name, status: "locked", holder, ...extra() }];
    }
    return [{ project: project.name, status: "booted", ...extra() }];
  } catch (error) {
    if (row && claimed) {
      row.status = "failed"; row.error = message(error); row.updated_at = new Date().toISOString();
      if (!finalizeBootLink(row)) {
        const holder = getBootLink(row.lock)?.session_id;
        try { teardown(row); } catch (cleanupError) { opts.onProgress?.(`${project.name}: teardown: ${message(cleanupError)}`); }
        return [{ project: project.name, status: "locked", holder, ...extra() }];
      }
    }
    const prs = error instanceof BootChoiceError ? listSessionPrs(sessionId) : [];
    const choices = error instanceof BootChoiceError ? error.candidates.map(a => ({ agentId: a.id, kind: agentRole(a), branch: a.branch, prNumber: prs.find(p => p.id === a.session_pr_id)?.number ?? prs.find(p => p.agent_id === a.id)?.number ?? null })) : undefined;
    return [{ project: project.name, status: "failed", error: message(error), ...(choices ? { choices } : {}), ...extra() }];
  } finally {
    unlock?.();
  }
}
/** Tears down one boot link only while this session still owns that exact attempt. */
export function teardownOwnedBootLink(sessionId: string, lock: string, planPath: string): string | null {
  const row = getBootLink(lock);
  if (!row || row.session_id !== sessionId || row.plan_path !== planPath) return null;
  try { teardown(row); return null; }
  catch (error) { return `${row.project_name}: ${message(error)}`; }
  finally { deleteOwnedBootLink(row); }
}
export function unbootSession(_config: TackConfig | null, sessionId: string, opts: { projects?: string[]; agentId?: string } = {}): BootOutcome[] {
  return listBootLinks(sessionId).filter(r => (!opts.projects?.length || opts.projects.includes(r.project_name)) && (!opts.agentId || r.agent_id === opts.agentId)).map(row => {
    try { teardown(row); return { project: row.project_name, status: "booted" as const }; }
    catch (error) { return { project: row.project_name, status: "failed" as const, error: message(error) }; }
    finally { deleteOwnedBootLink(row); }
  });
}
export type ServerState = "running" | "booting" | "failed" | "down" | "stopped";
export interface SessionServer {
  project: string; state: ServerState; healthy: boolean | null; url: string | null; frontend: boolean;
  agentId: string | null; worktreePath: string | null; dependencyCheckout: boolean; pid: number | null; lock: string | null;
  logPath: string | null; workers: { name: string; pid: number | null; alive: boolean; logPath: string }[]; error: string | null; startedAt: string | null;
}
export function sessionServersFromRows(config: TackConfig | null, sessionId: string, rows: BootLink[], agents: ReturnType<typeof listAgents>, shouldProbe = false): SessionServer[] {
  const servers: SessionServer[] = rows.map(row => {
    let plan: BootPlan | null = null;
    try { if (row.plan_path) plan = JSON.parse(readArtifact(row.plan_path)) as BootPlan; } catch {}
    const pids = workerPids(row);
    const workers = (plan?.workers ?? []).map(worker => { const pid = pids[worker.name] ?? null; return { name: worker.name, pid, alive: processAlive(pid), logPath: bootLogPath(sessionId, row.project_name, worker.name) }; });
    const state: ServerState = row.status === "booting" ? "booting" : row.status === "failed" ? "failed" : (plan?.run && !processAlive(row.pid)) || workers.some(w => !w.alive) ? "down" : "running";
    return { project: row.project_name, state, healthy: shouldProbe && plan?.status ? probe(plan, row.log_path ?? bootLogPath(sessionId, row.project_name)) : null,
      url: plan?.url ?? null, frontend: !!config?.projects.find(p => p.name === row.project_name)?.frontend, agentId: row.agent_id,
      worktreePath: row.worktree_path, dependencyCheckout: row.agent_id === null && !!row.worktree_path && row.worktree_path === dependencyCheckoutPath(sessionId, row.project_name), pid: row.pid, lock: row.lock, logPath: row.log_path, workers, error: row.error, startedAt: row.started_at };
  });
  for (const project of config?.projects ?? []) {
    if (!project.boot || rows.some(r => r.project_name === project.name) || !agents.some(a => a.project_name === project.name && autoBootable(a))) continue;
    servers.push({ project: project.name, state: "stopped", healthy: null, url: null, frontend: !!project.frontend, agentId: null, worktreePath: null, dependencyCheckout: false, pid: null, lock: null, logPath: null, workers: [], error: null, startedAt: null });
  }
  return servers.sort((a, b) => a.project.localeCompare(b.project));
}
export function listSessionServers(config: TackConfig | null, sessionId: string, opts: { probe?: boolean } = {}): SessionServer[] {
  return sessionServersFromRows(config, sessionId, listBootLinks(sessionId), listAgents(sessionId), opts.probe);
}
export function restartServers(config: TackConfig, sessionId: string, opts: BootOptions = {}): BootOutcome[] {
  const rows = listBootLinks(sessionId);
  const projects = opts.projects?.length ? opts.projects : [...new Set(rows.map(r => r.project_name))];
  if (!projects.length) return [];
  const agents: Record<string, string> = { ...opts.agents };
  for (const row of rows) if (row.agent_id && projects.includes(row.project_name)) agents[row.project_name] = row.agent_id;
  return bootSession(config, sessionId, { ...opts, projects, agents, restoreCheckouts: rows.filter(r => r.agent_id === null && projects.includes(r.project_name)).map(r => r.project_name) });
}
export function bootStatus(_config: TackConfig | null, sessionId: string) {
  return listBootLinks(sessionId).map(row => {
    const plan = row.plan_path ? JSON.parse(readArtifact(row.plan_path)) as BootPlan : null;
    return { ...row, url: plan?.url, alive: plan?.run || plan?.workers?.length ? (!plan.run || processAlive(row.pid)) && (plan.workers ?? []).every(w => processAlive(workerPids(row)[w.name] ?? null)) : null, healthy: plan ? probe(plan, row.log_path ?? bootLogPath(sessionId, row.project_name)) : null };
  });
}

export function bootedFrontends(config: TackConfig, sessionId: string): { project: string; url: string }[] {
  return listBootLinks(sessionId).flatMap(row => {
    if ((row.status !== "running" && row.status !== "booted") || !config.projects.some(p => p.name === row.project_name && p.frontend) || !row.plan_path) return [];
    try {
      const plan = JSON.parse(readArtifact(row.plan_path)) as BootPlan;
      return (!plan.run || processAlive(row.pid)) && (plan.workers ?? []).every(w => processAlive(workerPids(row)[w.name] ?? null)) && typeof plan?.url === "string" && plan.url.trim() ? [{ project: row.project_name, url: plan.url }] : [];
    } catch { return []; }
  }).sort((a, b) => a.project.localeCompare(b.project));
}
