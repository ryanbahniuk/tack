import { triggerJiraWatch } from "../jirawatch/watch";
import { isManualWorkspace } from "../db";
import { isSessionOpen } from "../db";
import { computePreflight } from "../agent/preflight";
import { commitSubject } from "../worktree/commit-message";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { LOGS_DIR } from "../paths";
import { isAlive, selfInvocation } from "../process/self";
import type { AllowAuthors, Model, Project, TackConfig } from "../config/schema";
import { fixerPersona, modelForPersona } from "../config/load";
import {
  assignPrFeedback,
  reopenPrFeedback,
  restorePrFeedback,
  isUntouchedBaseline,
  listPrDependencies, updatePrDependency, hasUnresolvedDependencies, requeuePrFeedback,
  claimPrFixAgentForReuse,
  countPrFixRunsSince,
  deletePrFixRun,
  getSession,
  getSessionPr,
  getAgent,
  isMonitorAgent,
  getPrimaryLock,
  releasePrimaryLock,
  updatePrimaryLockPid,
  getDb,
  insertPrFeedback,
  insertPrFixRun,
  setPrFixRunLineage,
  listAgentPrFeedback,
  listPrFeedback,
  listPrFixAgents,
  listSessionPrs,
  listUnassignedPrFeedback,
  markAgentPostFixed,
  setAgentFixOutcome,
  markSessionPrReadyPromoted,
  markPrFeedbackHandled,
  prFeedbackSourceIds,
  releaseAgentPrFeedback,
  restorePrFixAgent,
  setAgentError,
  setAgentStatus,
  setAgentPid,
  setSessionPrStatus,
  setSessionPrBodyRef,
  setSessionPrWatchPid,
  unassignPrFeedback,
  setPrWatchCodeVersion,
  setPrWatchConfigVersion,
  type AgentRow,
  type AgentFixOutcome,
  type AgentStatus,
  type PrFeedbackRow,
  type PrFixReuseSnapshot,
  type PrFixRunLineage,
  type PrMergeable,
  type SessionPrRow,
  type SessionRow,
  watchHandoffInFlight,
  getBoxWatchHost,
} from "../db";
import { readArtifact, writeContinuationPrompt, writePrFeedbackArtifact, writePrDescription, readPrDescription, clearPrDescription, writeSessionPrBody } from "../artifacts/store";
import { prepareAgent } from "../agent/execute";
import { spawnAgentRunner } from "../agent/detached";
import {
  ghViewerLogin,
  buildReplyBody,
  buildConversationReplyBody,
  fetchPrStatus,
  fetchPrBody,
  updatePrBody,
  fetchPrChecks,
  ciGreen,
  ciStatusFrom,
  reviewStatusFrom,
  markPrReady,
  type PrCheck,
  enrichCiLogs,
  normalizeCiFailures,
  fetchReviewThreads,
  normalizeFeedback,
  allowedAuthorsFor,
  anyAllowedAuthor,
  postIssueComment,
  postReviewThreadReply,
  toMergeable,
  type PrFeedbackItem,
  type PrStatus,
} from "../projects/prs";
import { pushToPr } from "../projects/github-exec";
import { commitWorktreeAsync, fastForwardPrWorktree, primaryWorktreePath, resetPrWorktree, worktreeBase, worktreeHead } from "../worktree/worktree";
import { buildPrFixPrompt } from "./prompt";
import { recordSessionEvent } from "../session/events";
import { probeCommitCi, scanReleases } from "./dependency";
import { currentCodeVersion, currentConfigVersion } from "../process/version";
import { nowIso, uuid } from "../util/id";

export { buildPrFixPrompt } from "./prompt";

/**
 * PR watch — the per-session background loop that keeps a session's open PRs
 * healthy after the supervisor opens them.
 *
 * One detached process per session (`tack __watch-prs <sessionId>`, pid in
 * `sessions.pr_watch_pid`) polls every `prWatch.intervalSeconds`, or out of cycle
 * when SIGUSR1 requests an early pass. Passes never overlap. For each PR that
 * isn't merged/closed it persists GitHub's status, and when there's NEW feedback
 * (review threads, review bodies, conversation comments — bots included), settled
 * failing CI checks (when `fixCi` is on), or a merge conflict, it spawns a `pr_fix` agent forked off the PR's head. When that agent
 * finishes, the watcher (never the agent) pushes its commits non-force onto the PR
 * branch and posts the agent's verdicts (threaded inline, batched in conversation).
 * With `autoReady`, drafts become ready once mergeable, idle, all feedback is
 * addressed with explicit replies, and current-head CI is settled and green.
 * Checks are fetched for drafts even with `fixCi` off; fetch errors block readiness.
 * Clean PRs qualify without a fix run. A durable per-PR latch prevents promoting
 * again if a human later returns the PR to draft; failed promotions retry next tick.
 *
 * The supervisor can also start a fix run itself (`fix_pr`, for a conflict that
 * persists, a failed run, or follow-ups the human asked for). It goes through the
 * same `spawnPrFixAgent` / `prFixBusy` as a tick, and this loop post-fixes it like
 * any other. Supervisor runs are exempt from the automatic anti-loop cap and do
 * not count toward it.
 *
 * Invariants:
 *  - At most one fix agent per PR in flight; the next tick waits for it.
 *  - Every GitHub comment is ingested once (`pr_feedback` UNIQUE(pr, source)), and
 *    Tack's own replies carry `PR_WATCH_MARKER` so they're never ingested.
 *  - The post-fix step is latched per agent (`agents.post_fixed_at`) and per item
 *    (`pr_feedback.handled_at`), so a crash mid-step resumes without double-posting.
 *  - Automatic fix runs per PR are capped per rolling 24h (`maxFixRunsPerDay`),
 *    failures included; supervisor runs are exempt and do not count. Failed items
 *    are never retried automatically — no loops.
 *  - Every `gh`/git call is async and best-effort: a failure is logged and the loop
 *    carries on (next PR, next tick). Nothing throws out of the loop.
 */

/** A serial loop's interruptible wait. Wakes during work coalesce into one skipped wait. */
export function createWakeableSleep(): { sleep(ms: number): Promise<void>; wake(): void } {
  let pending = false;
  let resolveSleep: (() => void) | undefined;
  return {
    sleep(ms) {
      if (pending) {
        pending = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          resolveSleep = undefined;
          resolve();
        };
        const timer = setTimeout(finish, ms);
        resolveSleep = finish;
      });
    },
    wake() {
      if (resolveSleep) resolveSleep();
      else pending = true;
    },
  };
}
const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE: ReadonlySet<AgentStatus> = new Set(["pending", "running"]);

type Log = (msg: string) => void;

/** Whether the watcher should still be looking at a PR (anything not merged/closed,
 * including drafts and rows whose state hasn't been polled yet). */
export function isWatchablePr(pr: Pick<SessionPrRow, "state">): boolean {
  return pr.state !== "merged" && pr.state !== "closed";
}

export function markDisallowedPendingFeedback(sessionPrId: string, allowAuthors: AllowAuthors): void {
  for (const row of listUnassignedPrFeedback(sessionPrId)) {
    if (row.source_kind !== "ci_check" && row.source_kind !== "dependency_release" && !anyAllowedAuthor(row.author, allowAuthors)) {
      markPrFeedbackHandled(row.id, { decision: "not_applicable" });
    }
  }
}

/** Pure promotion gate. Missing CI data blocks promotion, including fetch errors.
 * reply_ref distinguishes an explicit verdict from silently declined input. */
export function readyToPromote(input: {
  enabled: boolean;
  autoReady: boolean;
  isDraft: boolean | undefined;
  readyPromotedAt: string | null;
  mergeable: PrMergeable | null;
  prFixBusy: boolean;
  freshCount: number;
  releasedCount: number;
  feedback: (Pick<PrFeedbackRow, "source_kind" | "decision" | "handled_at" | "reply_ref"> & { author?: string | null })[];
  checks: PrCheck[] | null;
  allowedAuthors: AllowAuthors;
  unresolvedDependencies?: number;
}): boolean {
  return input.enabled && input.autoReady && !!input.isDraft && !input.readyPromotedAt &&
    input.mergeable === "MERGEABLE" && !input.prFixBusy && !input.unresolvedDependencies &&
    input.freshCount === 0 && input.releasedCount === 0 &&
    input.feedback.every((row) => row.decision !== "pending" && row.decision !== "failed" && row.decision !== "blocked" &&
      (row.source_kind === "ci_check" ||
        (!!row.handled_at && row.decision === "not_applicable" && row.source_kind !== "dependency_release" && !anyAllowedAuthor(row.author, input.allowedAuthors)) ||
        (!!row.handled_at && ["fixed", "declined", "not_applicable"].includes(row.decision) && !!row.reply_ref))) &&
    input.checks !== null && ciGreen(input.checks);
}

/**
 * Starts the session's PR watcher as a detached background process, mirroring
 * `spawnSupervisorRunner`: it outlives the caller (the supervisor's `open_pr`, or the
 * dashboard) and logs to `logs/<ses>/pr-watch.log`. A no-op (returns null) when PR
 * watch is disabled, the session isn't active, or a watcher is already alive.
 * Returns the new pid otherwise.
 */
export function spawnPrWatcher(sessionId: string, config: TackConfig): number | null {
  if (!config.prWatch.enabled) return null;
  const session = getSession(sessionId);
  if (!session || !isSessionOpen(session)) return null;
  if (isAlive(session.pr_watch_pid)) return null;

  mkdirSync(join(LOGS_DIR, sessionId), { recursive: true });
  const fd = openSync(join(LOGS_DIR, sessionId, "pr-watch.log"), "a");
  const { command, args } = selfInvocation();
  const child = spawn(command, [...args, "__watch-prs", sessionId], {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: process.env,
  });
  child.unref();
  if (child.pid === undefined) throw new Error(`Failed to spawn PR watcher for session ${sessionId}`);
  setSessionPrWatchPid(sessionId, child.pid);
  return child.pid;
}

export type PrWatchTrigger =
  | { kind: "disabled" }
  | { kind: "inactive" }
  | { kind: "no-open-prs" }
  | { kind: "box"; host: string }
  | { kind: "signalled"; pid: number }
  | { kind: "started"; pid: number };

const DEFAULT_TRIGGER_DEPS = {
  isAlive,
  signal: (pid: number) => { process.kill(pid, "SIGUSR1"); },
  spawn: spawnPrWatcher,
  poll: (pr: SessionPrRow, project: Project): Promise<unknown> => pollPrStatus(pr.id, project.path, pr.number!),
};

/** Optional targeting for `triggerPrWatch`; an object so later knobs don't reshuffle callers. */
export interface PrWatchTriggerOptions {
  /** Refresh only this session PR's status. The watcher pass it wakes stays
   * session-wide — cheap, and simpler than a per-PR pass. */
  prId?: string;
}

/** Refresh watchable PR statuses first, then request an early watcher pass only
 * if any remain open. Poll failures retain stored state; watchPass guards apply.
 * With `prId`, only that PR is polled and `no-open-prs` means it isn't watchable
 * (unknown, another session's, merged or closed). */
export async function triggerPrWatch(
  sessionId: string,
  config: TackConfig,
  deps: typeof DEFAULT_TRIGGER_DEPS = DEFAULT_TRIGGER_DEPS,
  { prId }: PrWatchTriggerOptions = {},
): Promise<PrWatchTrigger> {
  if (!config.prWatch.enabled) return { kind: "disabled" };
  const session = getSession(sessionId);
  if (!session || !isSessionOpen(session)) return { kind: "inactive" };
  const boxHost = getBoxWatchHost(sessionId);
  if (boxHost) return { kind: "box", host: boxHost };
  const targets = () => listSessionPrs(sessionId).filter((pr) => isWatchablePr(pr) && !pr.review_only && (!prId || pr.id === prId));
  await Promise.allSettled(targets().map(async (pr) => {
    const project = config.projects.find((p) => p.name === pr.project_name);
    if (pr.number !== null && project) {
      await deps.poll(pr, project);
      const current = getSessionPr(pr.id);
      if (current && (current.state === "merged" || current.state === "closed")) {
        try { triggerJiraWatch(sessionId, config); } catch {}
      }
    }
  }));
  if (prId ? !targets().length : !targets().length && !hasUnresolvedDependencies(sessionId)) return { kind: "no-open-prs" };
  if (session.pr_watch_pid && deps.isAlive(session.pr_watch_pid)) {
    try {
      deps.signal(session.pr_watch_pid);
      return { kind: "signalled", pid: session.pr_watch_pid };
    } catch {
      // The watcher may have exited between the liveness check and the signal.
    }
  }
  const pid = deps.spawn(sessionId, config);
  if (pid !== null) return { kind: "started", pid };
  // Another caller may have won the spawn race; wake that watcher instead.
  const winner = getSession(sessionId)?.pr_watch_pid;
  if (winner && deps.isAlive(winner)) {
    deps.signal(winner);
    return { kind: "signalled", pid: winner };
  }
  throw new Error(`Failed to start PR watcher for session ${sessionId}`);
}

/**
 * The `__watch-prs` entrypoint: loops one pass per interval until the session is
 * gone/archived or none of its PRs are open any more, then clears its pid. Each
 * pass is wrapped so one bad tick (gh down, auth expired) never kills the watcher.
 */
export async function runPrWatcher(sessionId: string, config: TackConfig): Promise<void> {
  const log: Log = (msg) => console.log(`[${nowIso()}] ${msg}`);

  // Self-dedupe: the dashboard and open_pr can race to spawn. Whoever finds a live
  // watcher that isn't itself steps aside.
  const initial = getSession(sessionId);
  if (initial && initial.pr_watch_pid !== process.pid && isAlive(initial.pr_watch_pid)) {
    log(`another watcher (pid ${initial.pr_watch_pid}) is running for ${sessionId}; exiting`);
    return;
  }
  setSessionPrWatchPid(sessionId, process.pid);
  setPrWatchCodeVersion(sessionId, currentCodeVersion());
  setPrWatchConfigVersion(sessionId, currentConfigVersion());

  const release = () => {
    try {
      if (getSession(sessionId)?.pr_watch_pid === process.pid) setSessionPrWatchPid(sessionId, null);
    } catch {
      /* session deleted underneath us */
    }
  };
  // stop/archive SIGTERM us; clear the pid on the way out so the next spawn is clean.
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      log(`${sig} — exiting`);
      release();
      process.exit(0);
    });
  }

  const wait = createWakeableSleep();
  const requestPoll = () => {
    log("poll requested (SIGUSR1)");
    wait.wake();
  };
  process.on("SIGUSR1", requestPoll);

  const intervalMs = config.prWatch.intervalSeconds * 1000;
  log(`watching PRs for ${sessionId} every ${config.prWatch.intervalSeconds}s`);
  try {
    for (;;) {
      const session = getSession(sessionId);
      if (!session || !isSessionOpen(session)) {
        log("session gone or no longer active; exiting");
        break;
      }
      if (session.pr_watch_pid !== process.pid && isAlive(session.pr_watch_pid)) {
        log(`superseded by watcher pid ${session.pr_watch_pid}; exiting`);
        break;
      }
      if (!listSessionPrs(sessionId).some((pr) => isWatchablePr(pr) && !pr.review_only) && !hasUnresolvedDependencies(sessionId)) {
        try { triggerJiraWatch(sessionId, config); } catch {}
        log("no open PRs remain; exiting");
        break;
      }
      try {
        await watchPass(session, config, log);
      } catch (err) {
        log(`pass failed: ${(err as Error).message}`);
      }
      await wait.sleep(intervalMs);
    }
  } finally {
    process.off("SIGUSR1", requestPoll);
    release();
  }
}

/** One tick over every watchable PR in the session. Per-PR failures are isolated. */
async function watchPass(session: SessionRow, config: TackConfig, log: Log): Promise<void> {
  await watchDependencies(session, config, log);
  for (const pr of listSessionPrs(session.id).filter((pr) => isWatchablePr(pr) && !pr.review_only)) {
    try {
      await watchPr(session, pr, config, log);
    } catch (err) {
      log(`PR #${pr.number ?? "?"}: ${(err as Error).message}`);
    }
  }
}

/** Poll merged upstreams separately: they disappear from the ordinary PR loop. */
/** A tagging repository gets this long after CI to publish a containing tag before
 * Tack assumes the tags are stale and bumps to whatever CI published. */
export const STALE_TAG_MS = 30 * 60 * 1000;

export async function watchDependencies(session: SessionRow, config: TackConfig, log: Log, deps = { poll: pollPrStatus, scan: scanReleases, ci: probeCommitCi }): Promise<void> {
  for (const dep of listPrDependencies(session.id)) {
    try {
      if (!["waiting_merge", "waiting_release"].includes(dep.status)) continue;
      const upstream = getSessionPr(dep.upstream_pr_id);
      const downstream = getSessionPr(dep.downstream_pr_id);
      if (!upstream || !downstream || upstream.review_only || downstream.review_only || !isWatchablePr(downstream)) continue;
      const project = config.projects.find(p => p.name === upstream.project_name);
      if (!project || upstream.number === null) continue;
      let sha = dep.merge_sha, mergedAt = dep.merged_at;
      if (dep.status === "waiting_merge") {
        const { status, state } = await deps.poll(upstream.id, project.path, upstream.number);
        if (state === "closed") { updatePrDependency(dep.id, { status: "abandoned", detail: "Upstream closed without merging" }); continue; }
        if (state !== "merged" || !status.mergeCommit?.oid || !status.mergedAt) continue;
        sha = status.mergeCommit.oid; mergedAt = status.mergedAt;
        updatePrDependency(dep.id, { status: "waiting_release", merge_sha: sha, merged_at: mergedAt });
      }
      if (!sha || !mergedAt) continue;
      if (Date.now() - Date.parse(dep.status === "waiting_release" ? dep.updated_at : nowIso()) > DAY_MS) { updatePrDependency(dep.id, { status: "timed_out", detail: "No GitHub release, tag or finished CI on the merge commit within 24 hours of merge" }); continue; }
      const repo = upstream.url.match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1];
      if (!repo) continue;
      const { release, tagged } = await deps.scan(project.path, repo, sha, mergedAt, dep.package);
      const common = `Ecosystem: ${dep.ecosystem}\nPackage: ${dep.package}`;
      const trailer = `Upstream PR: ${upstream.url}\nMerge SHA: ${sha}`;
      if (release) {
        const sourceId = `dep:${dep.id}:${release.version}`;
        const feedback = queueDependencyFeedback(session.id, downstream.id, upstream.url, sourceId, `${common}\nVersion: ${release.version}\nTag: ${release.tag}\n${trailer}`);
        updatePrDependency(dep.id, { status: "bump_queued", release_tag: release.tag, released_version: release.version, feedback_id: feedback.id, detail: "Release found; bump queued" });
        continue;
      }
      const ci = await deps.ci(project.path, repo, sha);
      if (ci.state === "failure") { updatePrDependency(dep.id, { status: "failed", detail: `Upstream CI failed on merge commit ${sha.slice(0, 7)}; nothing was published` }); continue; }
      if (ci.state !== "success" || !ci.completedAt) continue;
      if (tagged && Date.now() - Date.parse(ci.completedAt) <= STALE_TAG_MS) continue;
      const sourceId = `dep:${dep.id}:ci:${sha.slice(0, 7)}`;
      const feedback = queueDependencyFeedback(session.id, downstream.id, upstream.url, sourceId, `${common}\nVersion: newest published (no GitHub release or tag; CI on merge commit ${sha} finished at ${ci.completedAt})\n${trailer}`);
      updatePrDependency(dep.id, { status: "bump_queued", release_tag: null, released_version: null, feedback_id: feedback.id, detail: "Upstream CI finished; bump queued" });
    } catch (err) { log(`dependency ${dep.id}: ${(err as Error).message}`); }
  }
}

/** A link re-declared after a failed bump reuses its sourceId, so the old handled
 * item is put back in the queue instead of being silently ignored. */
function queueDependencyFeedback(sessionId: string, downstreamId: string, url: string, sourceId: string, body: string) {
  const feedback = insertPrFeedback({ sessionPrId: downstreamId, sourceId, sourceKind: "dependency_release", author: "Tack", url, bodyRef: writePrFeedbackArtifact(sessionId, downstreamId, sourceId, "body", body) });
  if (feedback.handled_at || feedback.fix_agent_id || feedback.decision !== "pending") requeuePrFeedback(feedback.id);
  return feedback;
}

/** One PR tick; exported so readiness and fix scheduling can be verified together. */
export async function watchPr(session: SessionRow, pr: SessionPrRow, config: TackConfig, log: Log): Promise<void> {
  if (pr.review_only) return;
  const tag = `PR #${pr.number ?? "?"}`;
  const project = config.projects.find((p) => p.name === pr.project_name);
  if (!project) return log(`${tag}: project "${pr.project_name ?? "?"}" not in config; skipping`);
  if (pr.number === null) return log(`${tag}: no PR number recorded; skipping`);

  // 1. Poll and persist status.
  const { status, state, mergeable, checks, checksError } = await pollPrStatus(pr.id, project.path, pr.number);

  // 2. Nothing to do on a finished PR.
  if (state === "merged" || state === "closed") {
    try { triggerJiraWatch(session.id, config); } catch {}
    return;
  }

  // 3. One fix at a time per PR. A non-terminal fix agent whose runner died (crash,
  // reboot) would block the PR forever, so it's failed here and post-fixed below.
  const fixes = listPrFixAgents(pr.id);
  if (fixes.some((a) => ACTIVE.has(a.status) && isAlive(a.pid))) return;
  for (const a of fixes) {
    if (ACTIVE.has(a.status)) {
      setAgentError(a.id, "PR-fix runner exited before finishing");
      setAgentStatus(a.id, "failed");
      log(`${tag}: fix agent ${a.id} runner is gone; marked failed`);
    }
  }

  // 4. Finish any completed fix run that hasn't been pushed/replied yet.
  const unfinished = listPrFixAgents(pr.id).filter((a) => !ACTIVE.has(a.status) && !a.post_fixed_at);
  if (unfinished.length > 0) {
    if (unfinished.some(a => a.status === "stopped" && isAlive(a.pid))) return;
    for (const a of unfinished) await postFix(a, pr, project, config, log);
    return;
  }

  // 5. New feedback or a conflict → a fix run. UNKNOWN mergeability means GitHub is
  // still computing it; it's simply not a conflict yet and the next tick re-checks.
  const conflict = mergeable === "CONFLICTING";
  const threads = await fetchReviewThreads(project.path, pr.number);
  const allowedAuthors = allowedAuthorsFor(config, project);
  markDisallowedPendingFeedback(pr.id, allowedAuthors);
  const fresh = normalizeFeedback(status, threads, prFeedbackSourceIds(pr.id), allowedAuthors);
  if (checks === null) {
    log(`${tag}: fetching CI checks failed: ${checksError ?? "unknown error"}`);
  } else if (config.prWatch.fixCi) {
    fresh.push(...await enrichCiLogs(project.path,
      normalizeCiFailures(checks, status.headRefOid, prFeedbackSourceIds(pr.id))));
  }
  // Items released back to pending (a rejected push / stopped run) also need a fix.
  const released = listUnassignedPrFeedback(pr.id);
  if (readyToPromote({
    enabled: config.prWatch.enabled,
    autoReady: config.prWatch.autoReady,
    isDraft: status.isDraft,
    readyPromotedAt: pr.ready_promoted_at,
    mergeable,
    prFixBusy: prFixBusy(pr.id),
    freshCount: fresh.length,
    releasedCount: released.length,
    feedback: listPrFeedback(pr.id),
    allowedAuthors,
    checks,
    unresolvedDependencies: listPrDependencies(session.id).filter(d => d.downstream_pr_id === pr.id && ["waiting_merge", "waiting_release", "bump_queued"].includes(d.status)).length,
  })) {
    try {
      await markPrReady(project.path, pr.number);
      markSessionPrReadyPromoted(pr.id);
      setSessionPrStatus(pr.id, {
        state: "open", mergeable, baseBranch: status.baseRefName,
        headSha: status.headRefOid, title: status.title,
      });
      log(`${tag}: promoted draft to ready for review`);
    } catch (err) {
      log(`${tag}: promoting draft failed: ${(err as Error).message}; will retry next tick`);
    }
    return;
  }
  if (!conflict && fresh.length === 0 && released.length === 0) return;

  if (!getSession(session.id)?.pr_fix_enabled) return log(`${tag}: PR auto-fix is off for this session`);
  // Re-read like the session: the human may have silenced just this PR mid-pass.
  if (!getSessionPr(pr.id)?.pr_fix_enabled) return log(`${tag}: PR auto-fix is off for this PR`);

  const dependencyPending = released.some(f => f.source_kind === "dependency_release");
  const cap = prFixCapReached(pr.id, config);
  if (cap.reached && !dependencyPending) {
    return log(
      `${tag}: ${fresh.length + released.length} item(s)${conflict ? " + conflict" : ""} waiting, but the daily cap ` +
        `(${config.prWatch.maxFixRunsPerDay} fix runs/24h) is reached; will retry later`,
    );
  }

  const spawned = await spawnPrFixAgent(session, pr, project, config, {
    origin: dependencyPending ? "dependency" : "auto",
    conflict: dependencyPending ? false : conflict,
    baseBranch: status.baseRefName,
    title: status.title,
    fresh: dependencyPending ? [] : fresh,
    conversation: dependencyPending ? undefined : { status, threads },
  });
  const ciCount = fresh.filter((f) => f.kind === "ci_check").length +
    released.filter((f) => f.source_kind === "ci_check").length;
  log(`${tag}: ${spawned.requeued ? "requeued" : "spawned"} fix agent ${spawned.agent.id} (${spawned.items} item(s), ${ciCount} CI item(s)${conflict ? ", merge conflict" : ""}); ${prFixLineageLabel(spawned)}`);
}

export interface PrPoll {
  status: PrStatus;
  state: string;
  mergeable: PrMergeable | null;
  /** Head checks; null when the fetch failed or the PR is merged/closed. */
  checks: PrCheck[] | null;
  checksError?: string;
}

/**
 * Polls one PR's live status and head checks from GitHub and persists them on the
 * row (state, mergeability, base, head, title, CI and review status), returning the
 * raw status plus the lower-cased state, normalized mergeability, and checks. A
 * draft is stored as "draft" (the dashboard's vocabulary); gh reports it as OPEN +
 * isDraft, so `state` here stays "open". A failed checks fetch keeps the last known
 * `ci_status`. Shared by the watcher's tick and `fix_pr` so both record what they
 * acted on.
 */
export async function pollPrStatus(
  sessionPrId: string,
  repoPath: string,
  number: number,
): Promise<PrPoll> {
  const status = await fetchPrStatus(repoPath, number);
  const state = status.state.toLowerCase();
  const mergeable = toMergeable(status.mergeable);
  let checks: PrCheck[] | null = null;
  let checksError: string | undefined;
  if (state !== "merged" && state !== "closed") {
    try {
      checks = await fetchPrChecks(repoPath, number);
    } catch (err) {
      checksError = (err as Error).message;
    }
  }
  setSessionPrStatus(sessionPrId, {
    state: state === "open" && status.isDraft ? "draft" : state,
    mergeable,
    baseBranch: status.baseRefName,
    headSha: status.headRefOid,
    title: status.title,
    mergedAt: status.mergedAt,
    ciStatus: checks ? ciStatusFrom(checks) : undefined,
    reviewStatus: reviewStatusFrom(status.reviewDecision, status.reviews),
  });
  return { status, state, mergeable, checks, ...(checksError !== undefined ? { checksError } : {}) };
}

/**
 * Whether a PR already has a fix run that a new one would collide with — the "one
 * fix at a time per PR" invariant, shared by the watcher and the supervisor's
 * `fix_pr`. Busy means any fix agent that is still pending/running (alive or not: a
 * dead runner is failed and post-fixed by the watcher's next tick, and spawning
 * alongside it would fork off a head its post-fix is about to move) or any finished
 * one whose post-fix (push + replies) hasn't run yet.
 */
export function prFixBusy(sessionPrId: string): boolean {
  return listPrFixAgents(sessionPrId).some((a) => ACTIVE.has(a.status) || !a.post_fixed_at);
}

/**
 * The per-PR daily cap on automatic fix runs (`prWatch.maxFixRunsPerDay` over a
 * rolling 24h, failed runs and legacy NULL origins included). Supervisor `fix_pr`
 * runs are exempt and do not count toward this anti-loop budget.
 */
export function prFixCapReached(sessionPrId: string, config: TackConfig): { reached: boolean; runs: number } {
  const runs = countPrFixRunsSince(sessionPrId, new Date(Date.now() - DAY_MS).toISOString());
  return { reached: runs >= config.prWatch.maxFixRunsPerDay, runs };
}

/** Post-fix outcomes that mean nothing usable reached the PR: such a run never
 * makes its record a lineage head, and the record's next run doesn't resume that
 * conversation (it continues a head or starts fresh instead). */
const UNUSABLE_FIX_OUTCOMES: ReadonlySet<string> = new Set(["failed", "stopped", "push_rejected", "awaiting_signature"]);

/** Failed fixes never become a lineage head, including successful runtime runs
 * whose push was rejected. Legacy successful rows have no post-fix outcome.
 * `asOf` stands in for its record's current row (a requeued record's pre-claim state). */
export function prLineageHead(pr: SessionPrRow, asOf?: AgentRow): AgentRow | null {
  const author = pr.agent_id ? getAgent(pr.agent_id) : null;
  return listPrFixAgents(pr.id).map(a => a.id === asOf?.id ? asOf : a).reverse().find(a =>
    a.status === "done" && !UNUSABLE_FIX_OUTCOMES.has(a.fix_outcome ?? "")
  ) ?? (author && (isManualWorkspace(author) || isMonitorAgent(author)) ? null : author);
}

/** The config/caller gate on carrying any conversation over (reuse or continue). */
function conversationReuseGate(config: TackConfig, fresh: boolean): string | null {
  if (config.agentReuse?.enabled === false) return "reuse disabled";
  if (fresh) return "fresh requested";
  return null;
}

/**
 * Whether `a`'s conversation and worktree can carry the next fix run — the
 * guarantees shared by a `pr_fix` record resuming its own conversation and by
 * continuing a lineage head: done, resumable, same runtime as the chosen model,
 * recent enough (`agentReuse.maxIdleHours`), and its worktree still on disk. The
 * caller still has to fast-forward that worktree onto the PR head. Null = eligible.
 */
function conversationIneligibility(a: AgentRow, pr: SessionPrRow, model: Model, config: TackConfig): string | null {
  if (a.status !== "done") return "head is not done";
  if (!a.resume_ref) return "missing resume_ref";
  if (a.runtime !== model.runtime) return "runtime mismatch";
  const finished = Date.parse(a.finished_at ?? "");
  if (!Number.isFinite(finished) || Date.now() - finished > (config.agentReuse?.maxIdleHours ?? 24) * 3600_000)
    return "idle window exceeded";
  if (!a.branch || !(a.placement === "remote" ? a.remote_worktree_path : a.worktree_path && existsSync(a.worktree_path))) return "worktree missing";
  if (!pr.head_branch) return "PR head branch missing";
  return null;
}

/**
 * Why a PR's `pr_fix` record can't resume its OWN conversation on its next run
 * (null = it can, lineage `reused`): its last run's outcome must be usable and it
 * must pass the same conversation checks as a lineage head. The record is requeued
 * either way; this only picks the conversation. Pure DB and filesystem checks;
 * `spawnPrFixAgent` still fast-forwards the worktree.
 */
export function prFixReuseIneligibility(record: AgentRow, pr: SessionPrRow, model: Model, config: TackConfig, fresh = false): string | null {
  const gate = conversationReuseGate(config, fresh);
  if (gate) return gate;
  if (UNUSABLE_FIX_OUTCOMES.has(record.fix_outcome ?? "")) return `previous fix ${record.fix_outcome}`;
  return conversationIneligibility(record, pr, model, config);
}

/**
 * Whether a fix run can continue the PR's lineage head (the author, or the latest
 * usable fix) and from which fast-forwarded base. `known` carries a fast-forward
 * the caller already attempted on that same head (a record whose own reuse
 * failed), so its result is reported instead of fetching again. `asOf` is passed
 * through to `prLineageHead`.
 */
export async function prContinuationDecision(pr: SessionPrRow, model: Model, config: TackConfig, fresh = false,
  known?: { agentId: string; reason: string }, asOf?: AgentRow):
  Promise<{ head: AgentRow; base: string } | { head: null; reason: string }> {
  const fallback = (reason: string) => ({ head: null, reason } as const);
  const gate = conversationReuseGate(config, fresh);
  if (gate) return fallback(gate);
  const head = prLineageHead(pr, asOf);
  if (!head) return fallback(pr.agent_id && getAgent(pr.agent_id)?.workspace_type === "manual" ? "manual workspace has no conversation" : "no lineage head");
  // A PR opened from a human's manual workspace has no conversation to resume.
  if (isManualWorkspace(head)) return fallback("manual workspace has no conversation");
  const why = conversationIneligibility(head, pr, model, config);
  if (why) return fallback(why);
  if (head.placement === "remote") return { head, base: head.diff_base ?? "HEAD" };
  if (head.worktree_path === primaryWorktreePath(head.session_id, head.project_name))
    return fallback("head shares the primary worktree");
  if (known?.agentId === head.id) return fallback(known.reason);
  const result = await fastForwardPrWorktree(head.worktree_path!, pr.head_branch!);
  if ("reason" in result) return fallback(result.reason);
  return { head, base: result.base };
}

/** Which conversation a fix run got: the record's own (resumed), a lineage head's
 * (forked), or a brand-new one. */
export type PrFixLineage = PrFixRunLineage;

/** One-line account of a spawn's record and conversation for logs and tool results,
 * e.g. "requeued agt_x, resuming its own conversation" or
 * "requeued agt_x, fresh conversation: … (not reused: …)". */
export function prFixLineageLabel(r: {
  agent: Pick<AgentRow, "id">; lineage: PrFixLineage; continued: string | null; requeued?: boolean;
  fallbackReason?: string; reuseFallbackReason?: string;
}): string {
  const record = `${r.requeued === false ? "new record" : "requeued"} ${r.agent.id}`;
  const why = r.reuseFallbackReason ? ` (not reused: ${r.reuseFallbackReason})` : "";
  if (r.lineage === "reused") return `${record}, resuming its own conversation`;
  if (r.lineage === "continued") return `${record}, continuing ${r.continued}${why}`;
  return `${record}, fresh conversation: ${r.fallbackReason ?? "no lineage"}${why}`;
}

/**
 * Starts one fix run on a PR: the shared tail of the watcher's tick and the
 * supervisor's `fix_pr`. Records any `fresh` feedback (bodies to disk), hands the
 * run every unassigned item on the PR (new ones plus any released back to
 * pending), builds its prompt, and launches it detached. The watcher's post-fix
 * step later pushes and replies for it regardless of who spawned it.
 *
 * Each PR has ONE `pr_fix` record: the first run creates it (`prepareAgent`), and
 * every later run requeues it however its last run ended (done, failed, stopped,
 * push rejected, …). Cost and tokens keep accumulating on it; per-run history is in
 * `pr_fix_runs` (the daily cap counts those). The run's conversation, in order of
 * preference (`lineage`):
 *  1. **reused** — the record's own conversation, when `prFixReuseIneligibility`
 *     allows it and its worktree fast-forwards onto the PR head.
 *  2. **continued** — a fork of the lineage head's conversation in the head's
 *     worktree (`prContinuationDecision`).
 *  3. **fresh** — a brand-new conversation in the record's OWN worktree, reset to
 *     the PR head after backing up its prior state (`resetPrWorktree`).
 *
 * Concurrency: the busy slot is claimed atomically (one IMMEDIATE transaction)
 * before any async git work — the claim makes the record pending with this
 * process's pid, so other launchers see the PR busy and watchers see a live
 * preparer. If anything after the claim fails, a requeued record is restored to its
 * exact prior state, the feedback handed to it released and its run deleted, and
 * the error is thrown; a new record is marked failed.
 *
 * Callers poll first and own the automatic-cap guard; this also refuses stored
 * merged/closed PRs. `baseBranch`/`title` are the freshly polled values, falling
 * back to the row's. `continued` is the agent whose conversation carries on (the
 * record itself when reused); `fallbackReason` says why a run started fresh and
 * `reuseFallbackReason` why the record's own conversation wasn't resumed.
 */
export async function spawnPrFixAgent(...args: Parameters<typeof startPrFixRun>): ReturnType<typeof startPrFixRun> {
  const result = await startPrFixRun(...args);
  recordPrFixRunStarted(args[1], args[4], result);
  return result;
}

export function recordPrFixRunStarted(pr: SessionPrRow, opts: { origin: string; conflict: boolean; guidance?: string }, result: { agent: AgentRow; lineage: string; items: number }): void {
  recordSessionEvent({
    sessionId: pr.session_id, source: "pr_fix_run", agentId: result.agent.id, type: "status",
    summary: `fix run started on PR #${pr.number ?? "?"} (${opts.origin}, ${result.lineage}${opts.conflict ? ", conflict" : ""}, ${result.items} item(s))`,
    body: { pr: pr.number, url: pr.url, origin: opts.origin, lineage: result.lineage, conflict: opts.conflict, items: result.items, guidance: opts.guidance ?? null },
  });
}

async function startPrFixRun(
  session: SessionRow,
  pr: SessionPrRow,
  project: Project,
  config: TackConfig,
  opts: {
    origin: "auto" | "supervisor" | "dependency";
    conflict: boolean;
    baseBranch: string | null;
    title: string | null;
    fresh?: PrFeedbackItem[];
    reopen?: string[];
    referenced?: PrFeedbackRow[];
    model?: Model;
    guidance?: string;
    forceFresh?: boolean;
    conversation?: import("./prompt").PrFixConversation;
    /** Supervisor-declared coordination for this run; omitted (and so cleared on a requeue) for watcher runs. */
    touches?: string[];
    dependsOn?: string[];
  },
): Promise<{
  agent: AgentRow; items: number; continued: string | null; lineage: PrFixLineage; requeued: boolean;
  fallbackReason?: string; reuseFallbackReason?: string; reopenedExisting: number;
}> {
  const boxHost = pr.watch_host ? getBoxWatchHost(session.id) : null;
  if (boxHost) throw new Error(`PR #${pr.number ?? "?"} is watched on ${boxHost}; routing fix_pr to the devbox arrives with the handoff commands, so it can't run from this machine yet.`);
  const handingOff = () => watchHandoffInFlight(session.id) ? new Error("This session is being handed off to the devbox; try again once it finishes.") : null;
  const blocked = handingOff();
  if (blocked) throw blocked;
  if (prFixBusy(pr.id)) throw new Error("A PR fix is already running or awaiting post-fix.");
  const model = opts.model ?? modelForPersona(config, fixerPersona(config));
  const forceFresh = opts.forceFresh ?? false;
  let description = "";
  try { if (pr.number !== null) description = await fetchPrBody(project.path, pr.number); }
  catch { description = readArtifact(pr.body_ref); }

  const first = getDb().transaction(() => {
    const current = getSessionPr(pr.id);
    if (current?.state === "merged" || current?.state === "closed") {
      throw new Error(`PR #${current.number} is ${current.state}; nothing to fix.`);
    }
    const inFlight = handingOff();
    if (inFlight) throw inFlight;
    if (prFixBusy(pr.id)) throw new Error("A PR fix is already running or awaiting post-fix.");
    for (const item of opts.fresh ?? []) {
      insertPrFeedback({
        sessionPrId: pr.id,
        sourceId: item.sourceId,
        sourceKind: item.kind,
        author: item.author,
        authorIsBot: item.isBot,
        url: item.url,
        path: item.path ?? null,
        line: item.line ?? null,
        inReplyTo: item.inReplyTo ?? null,
        bodyRef: writePrFeedbackArtifact(session.id, pr.id, item.sourceId, "body", item.body),
      });
    }
    const reopened = reopenPrFeedback(pr.id, opts.origin === "supervisor" ? opts.reopen ?? [] : []);
    const rows = listUnassignedPrFeedback(pr.id).filter(r => opts.origin === "dependency" ? r.source_kind === "dependency_release" : (r.source_kind !== "dependency_release" || reopened.some(b => b.id === r.id)));
    const prompt = buildPrFixPrompt({
      pr: { number: pr.number, title: opts.title ?? pr.title, url: pr.url, head_branch: pr.head_branch },
      conflict: opts.conflict,
      baseBranch: opts.baseBranch ?? pr.base_branch,
      items: rows.map((r) => {
        const before = reopened.find(b => b.id === r.id);
        if (!before || isUntouchedBaseline(before)) return feedbackItem(r, pr);
        const prior = { decision: before.decision, reply: readArtifact(before.reply_ref), replyUrl: before.reply_url };
        return { ...feedbackItem(r, pr), prior };
      }),
      referenced: (opts.referenced ?? []).map(r => ({ ...feedbackItem(r, pr), decision: r.decision })),
      guidance: opts.guidance,
      description: description || undefined,
      conversation: opts.conversation,
    });
    const latest = listPrFixAgents(pr.id).at(-1);
    if (latest && opts.dependsOn?.includes(latest.id)) throw new Error(`A PR fix cannot depend on its own fix agent ${latest.id}.`);
    let requeued: { snapshot: PrFixReuseSnapshot; prior: AgentRow; runId: string } | null = null;
    let agentId: string;
    if (latest) {
      const ref = writeContinuationPrompt(session.id, latest.id, uuid(), prompt);
      const snapshot = claimPrFixAgentForReuse(latest.id,
        { continuationPromptRef: ref, model: model.key, runtime: model.runtime, persona: fixerPersona(config).name, origin: opts.origin,
          touches: opts.touches ?? null, dependsOn: opts.dependsOn ?? null });
      if (!snapshot) throw new Error("A PR fix is already running or awaiting post-fix.");
      const runId = insertPrFixRun(latest.id, pr.id, opts.origin, undefined, { runtime: model.runtime, model: model.key }).id;
      requeued = { snapshot, prior: latest, runId };
      agentId = latest.id;
    } else {
      agentId = prepareAgent({
        session,
        project,
        model,
        prompt,
        prFix: true,
        persona: fixerPersona(config).name,
        sessionPrId: pr.id,
        fixOrigin: opts.origin,
        touches: opts.touches,
        dependsOn: opts.dependsOn,
      }).id;
    }
    clearPrDescription(session.id, agentId, "proposed");
    if (description) writePrDescription(session.id, agentId, "base", description);
    else clearPrDescription(session.id, agentId, "base");
    assignPrFeedback(rows.map((r) => r.id), agentId);
    // The launcher owns this pending row during the bounded fetch. Watchers use
    // this pid to distinguish preparation from a dead detached runner.
    setAgentPid(agentId, process.pid);
    return { agentId, rows, reopened, requeued };
  }).immediate();

  const agentId = first.agentId;
  const launch = () => {
    let preflight;
    try { preflight = computePreflight(config, model); } catch { /* runner reports the failure */ }
    spawnAgentRunner(session.id, agentId, { preflight });
  };
  const counts = { items: first.rows.length, reopenedExisting: first.reopened.length };
  const update = (sql: string, ...args: (string | null)[]) =>
    getDb().prepare(`UPDATE agents SET ${sql} WHERE id = ?`).run(...args, agentId);

  if (!first.requeued) {
    try {
      launch();
      return {
        agent: getAgent(agentId)!, ...counts, requeued: false, continued: null,
        lineage: "fresh", fallbackReason: "primary worktree requires a fresh run",
        reuseFallbackReason: "no previous fix agent",
      };
    } catch (err) {
      getDb().transaction(() => {
        unassignPrFeedback(first.rows.map(r => r.id), agentId);
        restorePrFeedback(first.reopened);
      }).immediate();
      setAgentError(agentId, (err as Error).message);
      setAgentStatus(agentId, "failed");
      throw err;
    }
  }

  const { snapshot, prior, runId } = first.requeued;
  try {
    if (prior.placement === "remote" && !prFixReuseIneligibility(prior, pr, model, config, forceFresh)) {
      setPrFixRunLineage(runId, "reused");
      launch();
      return { agent: getAgent(agentId)!, ...counts, requeued: true, continued: agentId, lineage: "reused" };
    }
    if (prior.worktree_path === primaryWorktreePath(session.id, project.name)) {
      update(`resume_ref = NULL, continues_agent_id = NULL, continuation_started_at = NULL, worktree_path = NULL, branch = NULL, diff_base = NULL`);
      setPrFixRunLineage(runId, "fresh");
      launch();
      return { agent: getAgent(agentId)!, ...counts, requeued: true, continued: null, lineage: "fresh" };
    }
    let reuseFallbackReason = prFixReuseIneligibility(prior, pr, model, config, forceFresh);
    let known: { agentId: string; reason: string } | undefined;
    if (!reuseFallbackReason) {
      let ff: { base: string } | { reason: string };
      try { ff = await fastForwardPrWorktree(prior.worktree_path!, pr.head_branch!); }
      catch (err) { ff = { reason: (err as Error).message }; }
      if ("base" in ff) {
        // This run's diff (and post-fix's "anything new?") starts at the PR head.
        update(`diff_base = ?`, ff.base);
        setPrFixRunLineage(runId, "reused");
        launch();
        return { agent: getAgent(agentId)!, ...counts, requeued: true, continued: agentId, lineage: "reused" };
      }
      reuseFallbackReason = ff.reason;
      known = { agentId, reason: ff.reason };
    }
    const decision = await prContinuationDecision(pr, model, config, forceFresh, known, prior);
    if (decision.head) {
      update(`continues_agent_id = ?, worktree_path = ?, branch = ?, resume_ref = ?, diff_base = ?, placement = ?, placement_host = ?, placement_reason = ?, remote_worktree_path = ?, continuation_started_at = NULL`,
        decision.head.id, decision.head.worktree_path, decision.head.branch, decision.head.resume_ref, decision.base, decision.head.placement, decision.head.placement_host, decision.head.placement_reason, decision.head.remote_worktree_path);
    } else {
      if (!pr.head_branch) throw new Error(`PR #${pr.number ?? "?"} has no head branch to fix`);
      const reset = await resetPrWorktree(project.path, session.id, agentId, pr.head_branch, runId);
      if ("reason" in reset) throw new Error(`Preparing a fresh worktree for ${agentId} failed: ${reset.reason}`);
      update(`resume_ref = NULL, continues_agent_id = NULL, continuation_started_at = NULL, worktree_path = ?, branch = ?, diff_base = ?`,
        reset.path, reset.branch, reset.base);
    }
    const lineage: PrFixLineage = decision.head ? "continued" : "fresh";
    setPrFixRunLineage(runId, lineage);
    launch();
    return {
      agent: getAgent(agentId)!, ...counts, requeued: true, continued: decision.head?.id ?? null, lineage,
      ...(decision.head ? {} : { fallbackReason: decision.reason }),
      reuseFallbackReason: reuseFallbackReason ?? undefined,
    };
  } catch (err) {
    getDb().transaction(() => {
      restorePrFixAgent(snapshot);
      unassignPrFeedback(first.rows.map((r) => r.id), snapshot.id);
      restorePrFeedback(first.reopened);
      deletePrFixRun(runId);
    }).immediate();
    throw err;
  }
}

/** Rehydrates a stored feedback row (body from disk) into the prompt's item shape. */
function feedbackItem(r: PrFeedbackRow, pr: SessionPrRow): PrFeedbackItem {
  return {
    sourceId: r.source_id,
    kind: r.source_kind,
    author: r.author ?? "ghost",
    body: readArtifact(r.body_ref),
    url: r.url ?? pr.url,
    ...(r.path ? { path: r.path } : {}),
    ...(r.line !== null ? { line: r.line } : {}),
    ...(r.in_reply_to ? { inReplyTo: r.in_reply_to } : {}),
    isBot: r.author_is_bot === 1,
  };
}

/** Pick a subject from the work assigned to this fix, including conflict-only runs. */
export function prFixCommitSubject(items: Pick<PrFeedbackRow, "source_kind">[], pr: Pick<SessionPrRow, "title" | "mergeable" | "base_branch">): string {
  const hasReview = items.some(item => item.source_kind !== "ci_check");
  const hasCi = items.some(item => item.source_kind === "ci_check");
  const conflict = pr.mergeable === "CONFLICTING";
  if (Number(hasReview) + Number(hasCi) + Number(conflict) > 1) return "Address PR feedback";
  if (hasReview) {
    const title = pr.title && commitSubject(pr.title);
    const subject = title ? `Address review feedback on ${title}` : "Address review feedback";
    return subject.length <= 72 ? subject : "Address review feedback";
  }
  if (hasCi) return "Fix failing CI checks";
  if (conflict) return pr.base_branch ? `Resolve merge conflict with ${commitSubject(pr.base_branch)}` : "Resolve merge conflict";
  const title = pr.title && commitSubject(pr.title);
  const subject = title ? `Address PR feedback on ${title}` : "Address PR feedback";
  return subject.length <= 72 ? subject : "Address PR feedback";
}

/**
 * The post-fix step for one finished fix agent: push its commits, then reply to each
 * item it reported on (conversation items share one comment). Items already
 * `handled_at` are skipped and the agent is latched with `post_fixed_at` at the end, so a crash midway resumes
 * cleanly on the next tick (re-pushing an already-pushed sha is a no-op).
 */
const SIGNATURE_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function postFix(
  agent: AgentRow,
  pr: SessionPrRow,
  project: Project,
  config: TackConfig,
  log: Log,
): Promise<void> {
  if (pr.review_only) return;
  const primary = agent.worktree_path === primaryWorktreePath(agent.session_id, agent.project_name);
  const requiresLock = agent.placement === "remote" ? agent.status === "done" : agent.status !== "stopped";
  if (primary && requiresLock && getPrimaryLock(agent.session_id, agent.project_name)?.holder_agent_id !== agent.id) {
    setAgentError(agent.id, "PR fix no longer holds its primary worktree lock");
    releaseAgentPrFeedback(agent.id);
    finishPrFixRun(agent, "failed");
    return;
  }
  if (primary && requiresLock && !updatePrimaryLockPid(agent.session_id, agent.project_name, agent.id, process.pid)) {
    setAgentError(agent.id, "PR fix no longer holds its primary worktree lock");
    releaseAgentPrFeedback(agent.id);
    finishPrFixRun(agent, "failed");
    return;
  }
  try { await postFixImpl(agent, pr, project, config, log); }
  finally {
    if (primary && getAgent(agent.id)?.post_fixed_at) releasePrimaryLock(agent.session_id, agent.project_name, agent.id);
  }
}

async function postFixImpl(
  agent: AgentRow,
  pr: SessionPrRow,
  project: Project,
  config: TackConfig,
  log: Log,
): Promise<void> {
  const tag = `PR #${pr.number ?? "?"} fix ${agent.id}`;
  // A requeued fix record keeps its earlier runs' items, already handled (and replied
  // to); only the unhandled ones belong to the run being post-fixed.
  const items = listAgentPrFeedback(agent.id).filter((f) => !f.handled_at);

  const clearProposal = () => {
    try { clearPrDescription(pr.session_id, agent.id, "proposed"); }
    catch (err) { log(`${tag}: clearing description proposal failed: ${(err as Error).message}`); }
  };

  const signingFailure = (reason: string, detail: string, remedy = "Unlock your signing agent (e.g. 1Password)") => {
    if (!agent.finished_at || Date.now() - Date.parse(agent.finished_at) < SIGNATURE_RETRY_WINDOW_MS) {
      const waiting = `Waiting for commit signing: ${reason}. ${remedy}; Tack retries automatically.`;
      setAgentFixOutcome(agent.id, "awaiting_signature");
      setAgentError(agent.id, waiting);
      return log(`${tag}: ${waiting}`);
    }
    const message = `Cannot push ${agent.branch}: ${detail}. ${remedy === "Unlock your signing agent (e.g. 1Password)" ? "Unlock your signing agent" : remedy} and retry with fix_pr.`;
    clearProposal();
    for (const f of items) {
      markPrFeedbackHandled(f.id, { decision: "failed" });
      for (const d of listPrDependencies(pr.session_id)) if (d.feedback_id === f.id) updatePrDependency(d.id, { status: "failed", detail: message });
    }
    setAgentError(agent.id, message);
    finishPrFixRun(agent, "failed");
    return log(`${tag}: ${message}`);
  };

  // Stopped by the human (session stop): nothing reached the PR, so hand its items
  // back for a later run rather than declaring them handled.
  if (agent.status === "stopped") {
    clearProposal();
    const n = releaseAgentPrFeedback(agent.id);
    finishPrFixRun(agent, "stopped");
    return log(`${tag}: was stopped; released ${n} item(s) back to pending`);
  }

  // Failed: mark its items failed (terminal — never retried automatically, so a
  // comment that reliably breaks the agent can't loop), keep the error legible.
  if (agent.status === "failed") {
    clearProposal();
    for (const f of items) { markPrFeedbackHandled(f.id, { decision: "failed" });
      for (const d of listPrDependencies(pr.session_id)) if (d.feedback_id === f.id) updatePrDependency(d.id, { status: "failed", detail: agent.error || "Fix run failed" });
    }
    if (!agent.error) setAgentError(agent.id, "PR fix run failed");
    finishPrFixRun(agent, "failed");
    return log(`${tag}: failed; marked ${items.length} item(s) failed`);
  }

  // Done: push first, so replies can cite the commit that reached the PR.
  let pushedSha: string | null = null;
  let outcome: AgentFixOutcome = "no_changes";
  if (agent.worktree_path && agent.branch && pr.head_branch) {
    try {
      await commitWorktreeAsync(agent.worktree_path, prFixCommitSubject(items, pr));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return signingFailure(reason, `safety-net commit failed: ${reason}`);
    }
    const head = await worktreeHead(agent.worktree_path);
    const base = agent.diff_base ?? await worktreeBase(project.path, agent.branch);
    if (head && head !== base) {
      if (config.prWatch.autoPush) {
        const push = await pushToPr({
          config, project, repoPath: agent.worktree_path, localRef: agent.branch, localPushRef: "HEAD", remoteBranch: pr.head_branch,
          sessionId: pr.session_id, id: agent.id,
          remoteAgent: agent.placement === "remote" ? { sessionId: pr.session_id, agentId: agent.id } : undefined,
        });
        if (!push.ok && push.signingError) {
          if (push.where === "box") return signingFailure(`the devbox's commit signing failed: ${push.signingError}`, `re-signing on the devbox failed: ${push.signingError}`, "Check git signing on the devbox");
          return signingFailure(push.signingError, push.signingError);
        }
        if (!push.ok) {
          // Someone moved the PR branch since we forked (or the remote refused).
          // Never force: release the items so the next tick re-forks off the new head.
          clearProposal();
          const n = releaseAgentPrFeedback(agent.id);
          finishPrFixRun(agent, "push_rejected");
          return log(`${tag}: push rejected (${push.error}); released ${n} item(s) to retry next tick`);
        }
        pushedSha = await worktreeHead(agent.worktree_path);
        outcome = "pushed";
        log(`${tag}: pushed ${pushedSha?.slice(0, 7)} to ${pr.head_branch}`);
      } else {
        outcome = "not_pushed";
        log(`${tag}: autoPush is off; commits left on ${agent.branch}`);
      }
    }
  }

  try {
    const proposed = readPrDescription(pr.session_id, agent.id, "proposed");
    const base = readPrDescription(pr.session_id, agent.id, "base");
    if ((outcome === "pushed" || outcome === "no_changes") && proposed.trim() && base && pr.number !== null) {
      const live = await fetchPrBody(project.path, pr.number);
      const normalize = (body: string) => body.replace(/\r\n/g, "\n").trim();
      if (normalize(live) === normalize(proposed)) {
        setSessionPrBodyRef(pr.id, writeSessionPrBody(pr.session_id, pr.id, proposed));
      } else if (normalize(live) !== normalize(base)) {
        log(`${tag}: skipped description update (edited on GitHub during the run)`);
      } else {
        await updatePrBody(project.path, pr.number, proposed);
        setSessionPrBodyRef(pr.id, writeSessionPrBody(pr.session_id, pr.id, proposed));
        log(`${tag}: updated PR description`);
      }
    }
  } catch (err) {
    log(`${tag}: description update failed: ${(err as Error).message}`);
  } finally {
    clearProposal();
  }

  const conversation: PrFeedbackRow[] = [];
  let login: string | null | undefined;
  const sender = async () => {
    if (login === undefined) {
      try { login = await ghViewerLogin(project.path); }
      catch (err) {
        log(`${tag}: GitHub login lookup failed: ${(err as Error).message}`);
        login = null;
      }
    }
    return login;
  };
  for (const f of items) {
    if (f.handled_at) continue;
    // Never reported by the agent: declined, no reply (nothing to say on its behalf).
    if (f.decision === "pending" || !f.reply_ref) {
      markPrFeedbackHandled(f.id, { decision: f.decision === "pending" ? "declined" : undefined });
      continue;
    }
    // Bots don't read replies; a "nothing to do here" answer is pure noise. This
    // backstops summary-like bot posts that `isBotPrSummary` didn't filter at ingest.
    // reply_ref stays set, so readiness still counts the row as an explicit verdict.
    if (!config.prWatch.reply || f.decision === "blocked" || (f.source_kind === "ci_check" && f.decision !== "fixed") || (f.decision === "not_applicable" && f.author_is_bot === 1)) {
      markPrFeedbackHandled(f.id);
      continue;
    }
    if (!readArtifact(f.reply_ref).trim()) {
      markPrFeedbackHandled(f.id);
      continue;
    }
    if (f.source_kind !== "review_thread") {
      conversation.push(f);
      continue;
    }
    const body = buildReplyBody({
      sender: await sender(),
      kind: f.source_kind,
      author: f.author,
      isBot: f.author_is_bot === 1,
      original: readArtifact(f.body_ref),
      reply: readArtifact(f.reply_ref),
      fixSha: f.decision === "fixed" ? pushedSha?.slice(0, 7) : null,
    });
    try {
      const url =
        f.source_kind === "review_thread" && f.in_reply_to
          ? await postReviewThreadReply(project.path, pr.number!, f.in_reply_to, body)
          : await postIssueComment(project.path, pr.number!, body);
      markPrFeedbackHandled(f.id, { replyUrl: url });
    } catch (err) {
      // Best-effort: log and mark handled anyway — retrying a reply that may have
      // partially landed risks a duplicate, which is worse than a missing reply.
      log(`${tag}: reply to ${f.source_id} failed: ${(err as Error).message}`);
      markPrFeedbackHandled(f.id);
    }
  }
  if (conversation.length) {
    const body = buildConversationReplyBody(conversation.map((f) => ({
      kind: f.source_kind,
      url: f.url ?? pr.url,
      author: f.author,
      isBot: f.author_is_bot === 1,
      original: readArtifact(f.body_ref),
      reply: readArtifact(f.reply_ref),
      fixSha: f.decision === "fixed" ? pushedSha?.slice(0, 7) : null,
    })), { sender: await sender() });
    let url: string | null = null;
    try {
      url = await postIssueComment(project.path, pr.number!, body);
    } catch (err) {
      // Same no-retry policy as thread replies: a failed request may have landed.
      log(`${tag}: conversation reply failed: ${(err as Error).message}`);
    }
    for (const f of conversation) markPrFeedbackHandled(f.id, { replyUrl: url });
  }
  for (const f of items) for (const d of listPrDependencies(pr.session_id)) if (d.feedback_id === f.id) {
    const fixed = f.decision === "fixed" && outcome !== "not_pushed";
    updatePrDependency(d.id, { status: fixed ? "bumped" : "failed", detail: fixed ? "Dependency updated" : (f.reply_ref ? readArtifact(f.reply_ref) : "Fix did not report fixed") });
  }
  if (agent.fix_outcome === "awaiting_signature") setAgentError(agent.id, null);
  finishPrFixRun(agent, outcome, pushedSha ?? undefined);
  log(`${tag}: post-fix complete (${items.length} item(s))`);
}

export function finishPrFixRun(agent: AgentRow, outcome: Parameters<typeof markAgentPostFixed>[1], sha?: string): void {
  markAgentPostFixed(agent.id, outcome, sha);
  recordSessionEvent({
    sessionId: agent.session_id, source: "pr_fix_run", agentId: agent.id, type: "status",
    summary: `fix run finished: ${outcome ?? "done"}${sha ? ` (${sha.slice(0, 12)})` : ""}`,
    body: { outcome: outcome ?? null, sha: sha ?? null, error: getAgent(agent.id)?.error ?? null },
  });
}
