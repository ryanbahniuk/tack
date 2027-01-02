import { existsSync, readFileSync, statSync } from "node:fs";
import { relative } from "node:path";
import { resolvePersona } from "../config/load";
import type { TackConfig } from "../config/schema";
import {
  getDb, getSession, getWatchHandoff, isSessionOpen, latestSharedContext, listAgents, listOtherSessionsForJiraKey, listPrDependencies, listPrFeedback,
  listSessionJiraTickets, listSessionPrs, listSharedContext, setWatchHandoff, watchHandoffInFlight, type SessionPrRow,
} from "../db";
import { readArtifact } from "../artifacts/store";
import { ARTIFACTS_DIR } from "../paths";
import { DutyUnavailable, sendWatchSession, watchDutyHost } from "../projects/github-exec";
import { prFixBusy } from "../prwatch/watch";
import { parseDiffStat } from "../util/diffstat";
import { BOX_WATCH_MARKER, snapshotHash, type WatchConfigSnapshot, type WatchSessionFrame } from "./snapshot";

const MAX_ARTIFACT_BYTES = 256 * 1024;
const TEXT_CAP = 4000;

/** A review-only, merged or closed PR goes down as a read-only reference copy; the box never watches it. */
export const isReferencePr = (pr: Pick<SessionPrRow, "review_only" | "state">): boolean => Boolean(pr.review_only) || pr.state === "merged" || pr.state === "closed";

function sessionProjectNames(sessionId: string): string[] {
  return [...new Set([...listSessionPrs(sessionId).map(p => p.project_name), ...listAgents(sessionId).map(a => a.project_name)].filter((n): n is string => Boolean(n)))];
}

export function buildWatchSnapshot(config: TackConfig, sessionId: string): WatchConfigSnapshot {
  const personas = ["fixer", "monitor"].map(name => resolvePersona(config, name));
  const modelKeys = new Set(personas.flatMap(p => p.model));
  if (config.jira?.watch.model) modelKeys.add(config.jira.watch.model);
  const models = config.models.filter(m => modelKeys.has(m.key)).map(({ launcher: _launcher, ...model }) => model);
  const projects = sessionProjectNames(sessionId).flatMap(name => {
    const project = config.projects.find(p => p.name === name);
    if (!project?.repo) return [];
    return [{
      name: project.name, repo: project.repo, description: project.description,
      ...(project.prWatch ? { prWatch: { allowAuthors: project.prWatch.allowAuthors } } : {}),
      ...(project.agentSandbox ? { agentSandbox: { allowedDomains: project.agentSandbox.allowedDomains, ...(project.agentSandbox.unsandboxedCommands ? { unsandboxedCommands: project.agentSandbox.unsandboxedCommands } : {}) } } : {}),
    }];
  });
  return {
    prWatch: config.prWatch,
    ...(config.jira ? { jira: { connection: config.jira.connection, siteUrl: config.jira.siteUrl, ...(config.jira.cloudId ? { cloudId: config.jira.cloudId } : {}), watch: config.jira.watch } } : {}),
    agentReuse: config.agentReuse,
    personas,
    models,
    projects,
    hosts: [],
  };
}

export interface EvidenceBundle {
  agents: Array<{ id: string; project: string; persona: string | null; status: string; diffstat: string; outputSummary: string }>;
  linkedTickets: Array<{ key: string; sessions: Array<{ sessionId: string; title: string | null; status: string; prs: Array<{ url: string; state: string | null; title: string | null }>; contract: string }> }>;
}

export function buildEvidenceBundle(sessionId: string): EvidenceBundle {
  const agents = listAgents(sessionId).filter(a => !a.origin_host).map(a => ({
    id: a.id, project: a.project_name, persona: a.persona ?? null, status: a.status,
    diffstat: parseDiffStat(readArtifact(a.diff_ref)).slice(0, TEXT_CAP),
    outputSummary: readArtifact(a.output_ref).slice(0, TEXT_CAP),
  }));
  const linkedTickets = listSessionJiraTickets(sessionId).map(ticket => ({
    key: ticket.key,
    sessions: listOtherSessionsForJiraKey(ticket.key, sessionId).flatMap(otherId => {
      const other = getSession(otherId);
      if (!other) return [];
      const contract = latestSharedContext(otherId);
      return [{
        sessionId: otherId, title: other.title, status: other.status,
        prs: listSessionPrs(otherId).map(p => ({ url: p.url, state: p.state, title: p.title })),
        contract: contract ? readArtifact(contract.body_ref).slice(0, TEXT_CAP) : "",
      }];
    }),
  })).filter(t => t.sessions.length);
  return { agents, linkedTickets };
}

type Row = Record<string, unknown>;

const SESSION_FIELDS = ["id", "title", "supervisor_model", "runtime", "status", "cost", "plan_approved_at", "pr_fix_enabled", "archived_at", "created_at", "updated_at"] as const;

/** Assembles the frame for one handoff. Artifact refs cross as paths relative to ARTIFACTS_DIR; a ref that is missing, outside it or too big is dropped. */
export function buildWatchSession(config: TackConfig, sessionId: string, watchEpoch: number, id: string): WatchSessionFrame {
  const session = getSession(sessionId);
  if (!session) throw new Error(`Unknown session ${sessionId}`);
  const artifacts = new Map<string, string>();
  const rel = (ref: string | null | undefined): string | null => {
    if (!ref) return null;
    const path = relative(ARTIFACTS_DIR, ref);
    if (path.startsWith("..") || path === "" || path.startsWith("/")) return null;
    if (artifacts.has(path)) return path;
    try {
      if (!existsSync(ref) || statSync(ref).size > MAX_ARTIFACT_BYTES) return null;
      artifacts.set(path, readFileSync(ref, "utf8"));
      return path;
    } catch { return null; }
  };
  const mapRefs = (row: object, columns: string[], extra: Row = {}): Row => {
    const next: Row = { ...row, ...extra };
    for (const column of columns) next[column] = rel(next[column] as string | null);
    return next;
  };
  const prs = listSessionPrs(sessionId);
  return {
    type: "watch_session", id, sessionId, watchEpoch,
    session: Object.fromEntries(SESSION_FIELDS.map(f => [f, (session as unknown as Row)[f] ?? null])),
    prs: prs.map(pr => mapRefs(pr, ["body_ref"], { watch_host: isReferencePr(pr) ? null : BOX_WATCH_MARKER })),
    feedback: prs.flatMap(pr => listPrFeedback(pr.id)).map(f => mapRefs(f, ["body_ref", "reply_ref"])),
    dependencies: listPrDependencies(sessionId) as unknown as Row[],
    jiraTickets: listSessionJiraTickets(sessionId).map(t => mapRefs(t, ["check_ref"], { watch_host: BOX_WATCH_MARKER })),
    contract: listSharedContext(sessionId).map(v => ({ version: v.version, bodyRef: rel(v.body_ref), authoredBy: v.authored_by, createdAt: v.created_at })),
    config: buildWatchSnapshot(config, sessionId) as unknown as WatchSessionFrame["config"],
    evidence: buildEvidenceBundle(sessionId),
    artifacts: [...artifacts].map(([path, content]) => ({ rel: path, content })),
  };
}

export type HandoffResult = { ok: true; epoch: number; already?: boolean } | { ok: false; reason: string };

export interface HandoffDeps { send?: typeof sendWatchSession }

/**
 * Hands a session's PR and Jira watching to the devbox. The laptop keeps watching until the
 * box acks; fixes for the session are refused in between. Any failure leaves it watching locally.
 */
export async function handOffSession(config: TackConfig, sessionId: string, deps: HandoffDeps = {}): Promise<HandoffResult> {
  const host = watchDutyHost(config);
  if (!host) return { ok: false, reason: "duties.watch is not enabled" };
  const session = getSession(sessionId);
  if (!session || !isSessionOpen(session)) return { ok: false, reason: "session is not open" };
  const handed = listSessionPrs(sessionId).filter(pr => !isReferencePr(pr));
  if (!handed.length) return { ok: false, reason: "no watchable PRs" };
  const prior = getWatchHandoff(sessionId);
  if (prior?.state === "watched" && prior.host === host.name) return { ok: true, epoch: prior.epoch, already: true };
  const missing = handed.find(pr => !config.projects.find(p => p.name === pr.project_name)?.repo);
  if (missing) return { ok: false, reason: `project ${missing.project_name ?? "?"} has no GitHub repo, so the devbox can't clone it` };

  const db = getDb();
  const claim = db.transaction((): { epoch: number; bumped: boolean } | { error: string } => {
    if (watchHandoffInFlight(sessionId)) return { error: "a handoff is already in flight" };
    if (listSessionPrs(sessionId).some(pr => prFixBusy(pr.id))) return { error: "a PR fix is running or awaiting its post-fix" };
    const current = getWatchHandoff(sessionId);
    const resume = current?.state === "handing_off";
    const epoch = resume ? current!.epoch : (current?.epoch ?? 0) + 1;
    setWatchHandoff({ sessionId, host: host.name, epoch, state: "handing_off" });
    return { epoch, bumped: !resume };
  })();
  if ("error" in claim) return { ok: false, reason: claim.error };
  const { epoch } = claim;
  const fail = (reason: string, sent: boolean): HandoffResult => {
    setWatchHandoff({ sessionId, host: host.name, epoch: sent || !claim.bumped ? epoch : epoch - 1, state: "failed", error: reason });
    return { ok: false, reason };
  };

  let frame: WatchSessionFrame;
  try { frame = buildWatchSession(config, sessionId, epoch, "pending"); }
  catch (error) { return fail(error instanceof Error ? error.message : String(error), false); }
  const hash = snapshotHash(frame);
  let ack;
  try { ack = await (deps.send ?? sendWatchSession)(host, id => ({ ...frame, id })); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail(error instanceof DutyUnavailable ? `devbox ${host.name} unreachable: ${message}` : message, !(error instanceof DutyUnavailable));
  }
  if (ack.refused) return fail(`devbox ${host.name} refused the handoff: ${ack.refused}`, true);
  if (ack.sessionId !== sessionId || ack.watchEpoch !== epoch || ack.snapshotHash !== hash) return fail(`devbox ${host.name} acked a different snapshot than was sent`, true);

  try {
    db.transaction(() => {
      const ids = listSessionPrs(sessionId).filter(pr => !isReferencePr(pr)).map(pr => pr.id);
      for (const id of ids) db.prepare(`UPDATE session_prs SET watch_host = ? WHERE id = ?`).run(host.name, id);
      db.prepare(`UPDATE session_jira_tickets SET watch_host = ? WHERE session_id = ?`).run(host.name, sessionId);
      setWatchHandoff({ sessionId, host: host.name, epoch, state: "watched" });
    })();
  } catch (error) { return fail(`could not record the handoff: ${error instanceof Error ? error.message : String(error)}`, true); }
  return { ok: true, epoch };
}

/** Fire-and-forget for call sites (`open_pr`, `link_pr`) that must never fail because of a handoff. */
export function handOffSessionQuietly(config: TackConfig | null | undefined, sessionId: string, deps: HandoffDeps = {}): Promise<void> {
  if (!config || !watchDutyHost(config)) return Promise.resolve();
  return handOffSession(config, sessionId, deps).then(() => {}, () => {});
}

/** The duties pass: hands off every open session that still has watchable PRs and isn't on the box. */
export async function handOffEligibleSessions(config: TackConfig, sessionIds: string[], deps: HandoffDeps = {}): Promise<void> {
  const host = watchDutyHost(config);
  if (!host) return;
  for (const id of sessionIds) {
    const handoff = getWatchHandoff(id);
    if (handoff?.state === "watched" && handoff.host === host.name) continue;
    await handOffSessionQuietly(config, id, deps);
  }
}
