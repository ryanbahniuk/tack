import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { isScreenshotAgent } from "../db";
import { dirname, join } from "node:path";
import type { TackConfig } from "../config/schema";
import { getAgent, getSession, listAgents, listBootLinks, type BootLink } from "../db";
import { readArtifact, agentScreenshotsDir } from "../artifacts/store";
import { bootSession, teardownOwnedBootLink, unbootSession } from "../boot";
import { readFrontend } from "./attach";
import { bootDependencies } from "../boot/dependencies";
import { bootLogPath, processAlive, probe } from "../boot/exec";
import type { BootPlan } from "../boot/recipe";

export interface AppStatus {
  project: string;
  /** ready = the status probe passed; started = no probe configured, processes up;
   * unhealthy = the probe never passed in time; skipped/locked/failed = not usable. */
  status: "ready" | "started" | "unhealthy" | "failed" | "locked" | "skipped";
  url: string | null;
  error?: string;
  logTail?: string;
  note?: string;
  dependencyOf?: string;
  choices?: import("../boot").BootChoice[];
}

export interface BootDeps {
  boot?: typeof bootSession;
  probe?: (plan: BootPlan, log: string) => boolean | null;
  alive?: (pid: number | null) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
}

export const BOOT_HEALTH_TIMEOUT_MS = 180_000;

function logTail(sessionId: string, project: string, lines = 30): string | undefined {
  try { return readFileSync(bootLogPath(sessionId, project), "utf8").trimEnd().split("\n").slice(-lines).join("\n") || undefined; }
  catch { return undefined; }
}

function planOf(row: BootLink | undefined): BootPlan | null {
  try { return row?.plan_path ? JSON.parse(readArtifact(row.plan_path)) as BootPlan : null; } catch { return null; }
}

/**
 * `boot_app`: boots the screenshot agent's own PR checkout through the same
 * `bootSession` the dashboard uses — running in Tack's process, so recipes reach
 * nvm, Docker and ports the agent's sandbox can't — then waits for each status
 * probe. Declared boot dependencies and extra projects come up from the session
 * worktree they'd boot from anyway, else from a dependency checkout of the default
 * branch; one already running in the session is left alone. What this run starts
 * besides its own checkout, and any other session's server it displaces, is
 * recorded so the run's end can stop the one and restore the other.
 */
export async function bootForAgent(config: TackConfig, sessionId: string, agentId: string, extra: string[] = [], deps: BootDeps = {}, agents: Record<string, string> = {}): Promise<AppStatus[]> {
  const agent = getAgent(agentId);
  if (!agent || agent.session_id !== sessionId || !isScreenshotAgent(agent)) throw new Error("boot_app is only available to screenshot agents in this session.");
  const own = agent.project_name;
  if (!config.projects.find((p) => p.name === own)?.boot) throw new Error(`Project ${own} has no boot configuration, so Tack can't start it.`);
  const boot = deps.boot ?? bootSession;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const alive = deps.alive ?? processAlive;
  const check = deps.probe ?? probe;

  const links = listBootLinks(sessionId);
  const running = (project: string, owner?: string) => links.find((r) => r.project_name === project && r.status === "running" && (!owner || r.agent_id === owner));
  const results: AppStatus[] = [];
  const toBoot: string[] = [];
  const pins: Record<string, string> = { ...agents, [own]: agentId };
  const waiting: string[] = [];
  const notes: Record<string, string> = {};
  const dependencyOf: Record<string, string> = {};
  const addNote = (project: string, note: string) => { notes[project] = [notes[project], note].filter(Boolean).join(" "); };

  for (const name of bootDependencies(config, own)) dependencyOf[name] ??= own;
  const extras: string[] = [];
  for (const name of [...new Set([...extra, ...(readFrontend(sessionId, agentId) ? [readFrontend(sessionId, agentId)!] : [])])].filter((n) => n !== own && !dependencyOf[n])) {
    const project = config.projects.find((p) => p.name === name);
    if (!project) { results.push({ project: name, status: "failed", url: null, error: `Unknown project ${name}.` }); continue; }
    if (!project.boot) { results.push({ project: name, status: "skipped", url: null, error: `Project ${name} has no boot configuration.` }); continue; }
    extras.push(name);
    try { for (const dep of bootDependencies(config, name)) if (dep !== own) dependencyOf[dep] ??= name; } catch {}
  }

  const ownRunning = !!running(own, agentId);
  if (ownRunning) waiting.push(own);
  else {
    toBoot.push(own); pins[own] = agentId;
    const other = links.find((r) => r.project_name === own && r.agent_id !== agentId);
    if (other) addNote(own, `Replaced this session's ${own} server (from ${other.agent_id ?? "unknown"}); it is not restarted afterwards.`);
  }
  for (const name of [...Object.keys(dependencyOf).filter((d) => ownRunning && dependencyOf[d] === own), ...extras]) {
    if (running(name)) { waiting.push(name); continue; }
    toBoot.push(name);
  }
  for (const name of Object.keys(dependencyOf)) if (!toBoot.includes(name) && !waiting.includes(name) && running(name)) waiting.push(name);

  const outcomes = toBoot.length ? boot(config, sessionId, { projects: toBoot, agents: pins, steal: true }) : [];
  for (const outcome of outcomes) {
    if (outcome.dependencyOf) dependencyOf[outcome.project] ??= outcome.dependencyOf;
    const parent = dependencyOf[outcome.project];
    if (parent) addNote(outcome.project, `Booted as a dependency of ${parent}${outcome.defaultBranch ? ` from the default branch (${outcome.defaultBranch})` : ""}.`);
    else if (outcome.defaultBranch) addNote(outcome.project, `Booted from the default branch (${outcome.defaultBranch}); no session worktree exists for it.`);
    if (outcome.displaced) {
      saveDisplaced(sessionId, agentId, { project: outcome.project, ...outcome.displaced, worktreePath: outcome.displaced.worktreePath ?? null, bootAgentId: pins[outcome.project] ?? null });
      addNote(outcome.project, `Stopped ${outcome.project} in session ${outcome.displaced.sessionId} to boot this PR; Tack restarts it there when this screenshot run ends.`);
    }
    if (outcome.status === "booted") {
      if (outcome.project !== own) {
        const row = listBootLinks(sessionId).find((r) => r.project_name === outcome.project);
        if (row?.plan_path) saveStarted(sessionId, agentId, { project: outcome.project, lock: row.lock, planPath: row.plan_path });
      }
      waiting.push(outcome.project);
      continue;
    }
    results.push({
      project: outcome.project, status: outcome.status === "locked" ? "locked" : outcome.status === "skipped" ? "skipped" : "failed", url: null,
      error: outcome.status === "locked"
        ? `The ${outcome.project} boot lock changed hands while booting (holder: ${outcome.holder ?? "unknown"}); call boot_app again.`
        : outcome.error ?? "Boot failed.",
      logTail: logTail(sessionId, outcome.project),
      ...(outcome.choices ? { choices: outcome.choices } : {}),
      ...(parent ? { dependencyOf: parent } : {}),
      ...(notes[outcome.project] ? { note: notes[outcome.project] } : {}),
    });
  }
  for (const project of waiting) {
    const parent = dependencyOf[project];
    if (parent && !outcomes.some((o) => o.project === project)) {
      const row = running(project);
      addNote(project, `Already running in this session as a dependency of ${parent}${row && row.agent_id === null ? " from the default branch" : ""}; left as is.`);
    }
  }

  const deadline = now() + (deps.timeoutMs ?? BOOT_HEALTH_TIMEOUT_MS);
  const pending = new Map<string, { row: BootLink | undefined; plan: BootPlan | null }>();
  for (const project of waiting) {
    const row = listBootLinks(sessionId).find((r) => r.project_name === project);
    pending.set(project, { row, plan: planOf(row) });
  }
  const done = (project: string, status: AppStatus["status"], extraFields: Partial<AppStatus> = {}) => {
    const url = pending.get(project)?.plan?.url ?? null;
    results.push({ project, status, url, ...(dependencyOf[project] ? { dependencyOf: dependencyOf[project] } : {}), ...(notes[project] ? { note: notes[project] } : {}), ...extraFields });
    pending.delete(project);
  };
  for (;;) {
    for (const [project, { row, plan }] of [...pending]) {
      const pids = [row?.pid ?? null, ...Object.values(JSON.parse(row?.worker_pids ?? "{}") as Record<string, number>)].filter((p): p is number => !!p);
      const dead = pids.find((pid) => !alive(pid));
      if (dead) { done(project, "failed", { error: `A boot process (pid ${dead}) exited.`, logTail: logTail(sessionId, project) }); continue; }
      if (!plan?.status) { done(project, "started", { note: [notes[project], "No status probe is configured; wait for the page to load before capturing."].filter(Boolean).join(" ") }); continue; }
      if (check(plan, row?.log_path ?? bootLogPath(sessionId, project))) done(project, "ready");
    }
    if (!pending.size) break;
    if (now() >= deadline) {
      for (const project of [...pending.keys()])
        done(project, "unhealthy", { error: `The status probe did not pass within ${Math.round((deps.timeoutMs ?? BOOT_HEALTH_TIMEOUT_MS) / 1000)}s.`, logTail: logTail(sessionId, project) });
      break;
    }
    await sleep(deps.pollMs ?? 2000);
  }
  return results.sort((a, b) => (a.project === own ? -1 : b.project === own ? 1 : a.project.localeCompare(b.project)));
}

/** Tears down the servers booted from this agent's own checkout; the dependency
 * and extra servers it started go in `teardownStarted`. Best effort and
 * idempotent: rows go away once torn down. */
export function unbootForAgent(sessionId: string, agentId: string): string[] {
  try {
    return unbootSession(null, sessionId, { agentId }).flatMap((r) => (r.error ? [`${r.project}: ${r.error}`] : []));
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
}

interface Displaced { project: string; sessionId: string; agentId: string | null; worktreePath: string | null; bootAgentId: string | null }
interface Started { project: string; lock: string; planPath: string }
function sidecarPath(sessionId: string, agentId: string, name: string): string {
  return join(dirname(agentScreenshotsDir(sessionId, agentId)), name);
}
const displacedPath = (sessionId: string, agentId: string) => sidecarPath(sessionId, agentId, "screenshots.displaced.json");
const startedPath = (sessionId: string, agentId: string) => sidecarPath(sessionId, agentId, "screenshots.started.json");
function appendEntry<T>(path: string, entry: T, same: (a: T, b: T) => boolean): void {
  let entries: T[] = [];
  try { entries = JSON.parse(readFileSync(path, "utf8")); } catch {}
  if (!entries.some((e) => same(e, entry))) entries.push(entry);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(entries));
}
function saveDisplaced(sessionId: string, agentId: string, entry: Displaced): void {
  appendEntry(displacedPath(sessionId, agentId), entry, (a, b) => a.project === b.project && a.sessionId === b.sessionId && a.agentId === b.agentId);
}
function saveStarted(sessionId: string, agentId: string, entry: Started): void {
  appendEntry(startedPath(sessionId, agentId), entry, (a, b) => a.lock === b.lock && a.planPath === b.planPath);
}
function claimEntries<T>(path: string, use: (entries: T[]) => void): void {
  const claimed = `${path}.${process.pid}.${crypto.randomUUID()}`;
  try { renameSync(path, claimed); } catch { return; }
  try { use(JSON.parse(readFileSync(claimed, "utf8")) as T[]); } catch {} finally { try { unlinkSync(claimed); } catch {} }
}
/** Stops the dependency and extra servers this run started, while this session
 * still owns that exact boot; ones that were already running are left up. */
export function teardownStarted(sessionId: string, agentId: string): void {
  claimEntries<Started>(startedPath(sessionId, agentId), (entries) => {
    for (const entry of entries) { try { teardownOwnedBootLink(sessionId, entry.lock, entry.planPath); } catch {} }
  });
}
export function restoreDisplaced(config: TackConfig, sessionId: string, agentId: string, boot: typeof bootSession = bootSession): void {
  try { teardownStarted(sessionId, agentId); } catch {}
  claimEntries<Displaced>(displacedPath(sessionId, agentId), (entries) => {
    for (const entry of [...entries.filter((e) => e.agentId !== null), ...entries.filter((e) => e.agentId === null)]) {
      try {
        if (entry.bootAgentId && listBootLinks(sessionId).some(r => r.project_name === entry.project && r.agent_id === entry.bootAgentId))
          unbootSession(null, sessionId, { projects: [entry.project], agentId: entry.bootAgentId });
        const session = getSession(entry.sessionId);
        if (!session || session.status === "archived") continue;
        if (listBootLinks(entry.sessionId).some(r => r.project_name === entry.project && r.status === "running")) continue;
        if (entry.agentId === null) {
          if (!entry.worktreePath || !existsSync(entry.worktreePath)) continue;
          boot(config, entry.sessionId, { projects: [entry.project], restoreCheckouts: [entry.project] });
          continue;
        }
        const agent = getAgent(entry.agentId);
        if (!agent || agent.session_id !== entry.sessionId || agent.project_name !== entry.project || !agent.worktree_path || !existsSync(agent.worktree_path)) continue;
        boot(config, entry.sessionId, { projects: [entry.project], agents: { [entry.project]: agent.id } });
      } catch {}
    }
  });
}
