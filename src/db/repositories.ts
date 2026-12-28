import type { RemoteAgent, RemotePr, RemoteSession, ServerInfo } from "../remote/protocol";
import { writeTodoBody } from "../artifacts/store";
import type { Database } from "bun:sqlite";
import { getDb } from "./connection";
import { nowIso, shortId } from "../util/id";
import type { PublisherKind } from "../publish/types";
import type { RuntimeKind } from "../config/schema";
import { isAlive } from "../process/self";

export interface PrimaryWorktreeLock {
  session_id: string;
  project_name: string;
  holder_agent_id: string;
  pid: number;
  acquired_at: string;
  kind: "run" | "manual";
}

export function getPrimaryLock(sessionId: string, project: string): PrimaryWorktreeLock | null {
  return getDb().prepare("SELECT * FROM primary_worktree_locks WHERE session_id = ? AND project_name = ?").get(sessionId, project) as PrimaryWorktreeLock | null;
}

export function acquirePrimaryLock(sessionId: string, project: string, holder: string, pid: number, kind: "run" | "manual" = "run"): { ok: true } | { ok: false; holder: PrimaryWorktreeLock } {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("Primary lock requires a positive pid");
  const db = getDb();
  return db.transaction(() => {
    const current = getPrimaryLock(sessionId, project);
    if (current && isAlive(current.pid)) return { ok: false as const, holder: current };
    db.prepare(`INSERT INTO primary_worktree_locks (session_id, project_name, holder_agent_id, pid, acquired_at, kind)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, project_name) DO UPDATE SET
      holder_agent_id = excluded.holder_agent_id, pid = excluded.pid, acquired_at = excluded.acquired_at, kind = excluded.kind`)
      .run(sessionId, project, holder, pid, nowIso(), kind);
    return { ok: true as const };
  }).immediate();
}

export function releasePrimaryLock(sessionId: string, project: string, holder: string): void {
  getDb().prepare("DELETE FROM primary_worktree_locks WHERE session_id = ? AND project_name = ? AND holder_agent_id = ?").run(sessionId, project, holder);
}

export function updatePrimaryLockPid(sessionId: string, project: string, holder: string, pid: number): boolean {
  return getDb().prepare("UPDATE primary_worktree_locks SET pid = ? WHERE session_id = ? AND project_name = ? AND holder_agent_id = ?")
    .run(pid, sessionId, project, holder).changes === 1;
}

// ---------------------------------------------------------------------------
// Row types (mirror the schema in migrate.ts). Text refs are filesystem paths.
// ---------------------------------------------------------------------------

export type SessionStatus = "active" | "on_hold" | "archived";
export type AgentStatus = "pending" | "running" | "done" | "failed" | "stopped" | "flagged";
export type CostSource = "runtime" | "pricing" | "routed";
export type AgentFixOutcome = "pushed" | "awaiting_signature" | "no_changes" | "push_rejected" | "not_pushed" | "stopped" | "failed";
/** GitHub's mergeability verdict for a PR. UNKNOWN = not computed yet (retry later). */
export type PrMergeable = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
/** Last-polled CI rollup of the PR head; "none" means the head has no checks. */
export type PrCiStatus = "passing" | "failing" | "pending" | "none";
/** Last-polled review signal; "none" means no decision and no approving/blocking reviews. */
export type PrReviewStatus = "approved" | "changes_requested" | "review_required" | "none";
export type PrFeedbackKind = "review_thread" | "review" | "issue_comment" | "ci_check" | "dependency_release";
export type PrFeedbackDecision = "pending" | "fixed" | "declined" | "not_applicable" | "blocked" | "failed";

export type AwaitingDetail =
  | { kind: "plan"; summary: string }
  | { kind: "ask"; questions: Array<{ question: string; header?: string; multiSelect?: boolean; options: Array<{ label: string; description?: string }> }> }
  | { kind: "text"; message: string }
  | { kind: "permission"; message: string; tool?: string; input?: string }
  | { kind: "error"; message: string }
  | { kind: "screenshot"; agentId: string; prNumber: number | null; message: string }
  | { kind: "flag"; flagId: string; agentId: string; message: string };

export interface SessionRow {
  id: string;
  client_request_id: string | null;
  title: string | null;
  supervisor_model: string | null;
  supervisor_routed_model: string | null;
  runtime: RuntimeKind | null;
  resume_ref: string | null;
  status: SessionStatus;
  cost: number;
  tokens_input: number;
  tokens_output: number;
  cache_read: number;
  cache_write: number;
  pid: number | null;
  heartbeat_at: string | null;
  /** When the human approved this session's plan (gates `spawn_agent`); null = not
   * yet approved. Background sessions are stamped up front — no human in the loop. */
  plan_approved_at: string | null;
  plan_ref: string | null;
  /** Ephemeral "supervisor is blocked on a human decision" toggle (e.g. a plan
   * presented via `request_plan_approval`). Set when it blocks, cleared when it proceeds, so it
   * re-arms every iteration. null = not currently waiting. See `awaiting_reason`. */
  awaiting_input_at: string | null;
  /** Why the supervisor is waiting (e.g. "plan"), when `awaiting_input_at` is set. */
  awaiting_reason: string | null;
  awaiting_detail: string | null;
  awaiting_summary: string | null;
  plan_feedback: string | null;
  /** When the human last looked at this session (`tack dashboard` selection, attach,
   * resume). Compared against agents' `finished_at` to find unread completed work. */
  last_seen_at: string | null;
  /** The session's PR-watch process (src/prwatch/watch.ts); null when none started. */
  pr_watch_pid: number | null;
  jira_watch_pid: number | null;
  jira_watch_code_version: string | null;
  jira_watch_config_version: string | null;
  jira_check_claimed_at: string | null;
  pr_fix_enabled: number;
  supervisor_config_version: string | null;
  pr_watch_config_version: string | null;
  supervisor_code_version: string | null;
  pr_watch_code_version: string | null;
  supervisor_turn_started_at: string | null;
  /** The composed session-summary markdown (see `src/session/summary.ts`); null = none written yet. */
  summary_ref: string | null;
  /** When `summary_ref` was last (re)written. */
  summary_at: string | null;
  /** When the human first submitted a prompt; null = never prompted (see `isDiscardableEmptySession`). */
  first_prompt_at: string | null;
  /** When the session was last archived; null when not archived (or unknown). */
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentRow {
  continues_agent_id: string | null;
  continuation_prompt_ref: string | null;
  continuation_started_at: string | null;
  diff_base: string | null;
  id: string;
  session_id: string;
  project_name: string;
  worktree_path: string | null;
  branch: string | null;
  status: AgentStatus;
  model: string | null;
  routed_model: string | null;
  runtime: RuntimeKind | null;
  resume_ref: string | null;
  /** Work interrupted by archive, awaiting restoration. */
  interrupted_at: string | null;
  cost: number;
  cost_source: CostSource | null;
  tokens_input: number;
  tokens_output: number;
  cache_read: number;
  cache_write: number;
  pid: number | null;
  prompt_ref: string | null;
  output_ref: string | null;
  diff_ref: string | null;
  /** When the agent reached a terminal state (done/failed/stopped); null while it's
   * pending/running. Backs the "unread completed work" check against a session's
   * `last_seen_at`. */
  finished_at: string | null;
  /** Short human label for what the agent is doing right now (its last tool call),
   * surfaced live in the dashboard; null until the first tool call. */
  activity: string | null;
  /** When `activity` was last stamped (ISO-UTC), for the dashboard's "… Ns ago". */
  activity_at: string | null;
  /** Last error message when the agent failed, shown inline in the dashboard so a
   * failure is legible without opening the output file; null when it didn't fail. */
  error: string | null;
  /** How many times the runner has restarted this agent after a transient failure
   * (0 = first run). */
  attempt: number;
  /** JSON array of files/globs the supervisor declared this agent will modify, for
   * pre-dispatch overlap detection; null when undeclared. See `agentTouches`. */
  touches: string | null;
  /** JSON array of sibling agent ids that must reach a terminal state before this
   * agent starts; the runner self-gates on them. Null when undeclared. */
  depends_on: string | null;
  persona: string | null;
  /** `manual` is a human's hand-edited workspace with no runtime conversation;
   * `screenshot` is an attended Claude in Chrome session on a session PR's head.
   * NULL for every runtime-driven agent. */
  workspace_type: "manual" | "screenshot" | null;
  fix_target_pr_id: string | null;
  reviews_agent_id: string | null;
  review_ref: string | null;
  /** For a `pr_fix` agent, the `session_prs.id` it is fixing (the PR a remote
   * review or screenshot agent checks out). */
  session_pr_id: string | null;
  /** When the PR watcher finished this fix agent's post-fix step (push + replies) —
   * the idempotency latch that keeps it from ever re-pushing or double-posting. */
  post_fixed_at: string | null;
  /** Watcher result, independent of runtime status; NULL until post-fix or for legacy rows. */
  fix_outcome: AgentFixOutcome | null;
  /** Full commit SHA successfully pushed to the PR, otherwise NULL. */
  fix_pushed_sha: string | null;
  /** PR fix initiator; legacy NULL origins count as automatic for the daily cap. */
  fix_origin: "auto" | "supervisor" | "dependency" | null;
  created_at: string;
  updated_at: string;
}

export function isPrFixAgent(agent: Pick<AgentRow, "fix_target_pr_id" | "workspace_type">): boolean {
  return agent.fix_target_pr_id != null && !agent.workspace_type;
}

export const MONITOR_PERSONA = "monitor";
export const FIXER_PERSONA = "fixer";
export const VERIFIER_PERSONA = "verifier";

export function isMonitorAgent(agent: Pick<AgentRow, "persona">): boolean {
  return agent.persona === MONITOR_PERSONA;
}

export function isReviewAgent(agent: Pick<AgentRow, "fix_target_pr_id" | "workspace_type" | "reviews_agent_id" | "session_pr_id">): boolean {
  return !agent.workspace_type && !isPrFixAgent(agent) && (agent.reviews_agent_id != null || agent.session_pr_id != null);
}

export function isManualWorkspace(agent: Pick<AgentRow, "workspace_type">): boolean {
  return agent.workspace_type === "manual";
}

export function isScreenshotAgent(agent: Pick<AgentRow, "workspace_type">): boolean {
  return agent.workspace_type === "screenshot";
}

export type AgentRole = "pr_fix" | "review" | "manual" | "screenshot";

/** A display and wire label derived from the row; NULL for an ordinary worker. */
export function agentRole(agent: Pick<AgentRow, "fix_target_pr_id" | "workspace_type" | "reviews_agent_id" | "session_pr_id">): AgentRole | null {
  if (agent.workspace_type) return agent.workspace_type;
  if (isPrFixAgent(agent)) return "pr_fix";
  return isReviewAgent(agent) ? "review" : null;
}

export interface SharedContextRow {
  session_id: string;
  version: number;
  body_ref: string;
  authored_by: string;
  created_at: string;
}

export interface AmendmentRow {
  id: string;
  session_id: string;
  proposed_by: string;
  proposal_ref: string;
  status: "pending" | "accepted" | "rejected";
  resolution_ref: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface SessionPrRow {
  author_login: string | null;
  /** First automatic promotion; never cleared when a human returns it to draft. */
  ready_promoted_at: string | null;
  merged_at: string | null;
  id: string;
  session_id: string;
  agent_id: string | null;
  project_name: string | null;
  number: number | null;
  url: string;
  title: string | null;
  state: string | null;
  head_branch: string | null;
  /** GitHub's last-polled mergeability (see `PrMergeable`); null before the first poll. */
  mergeable: PrMergeable | null;
  /** The PR's base branch, which a merge conflict is resolved against. */
  base_branch: string | null;
  /** The PR head commit as of the last poll. */
  head_sha: string | null;
  /** When the PR watcher last polled this PR successfully. */
  checked_at: string | null;
  /** The PR description passed to `open_pr`; null for PRs opened before it was kept. */
  body_ref: string | null;
  /** When `link_pr` adopted this existing PR into the session; null for PRs Tack opened. */
  linked_at: string | null;
  review_only: number;
  /** This PR's own auto-fix switch (1/0). Effective auto-fix also needs the
   * session's `pr_fix_enabled`; see `prAutoFixEnabled`. */
  pr_fix_enabled: number;
  /** Last-polled CI status; null before the first poll. */
  ci_status: PrCiStatus | null;
  /** Last-polled review status; null before the first poll. */
  review_status: PrReviewStatus | null;
  created_at: string;
  updated_at: string;
}

/** One GitHub comment Tack has ingested as PR-watch input (bodies live on disk). */
export interface PrFeedbackRow {
  id: string;
  session_pr_id: string;
  source_id: string;
  source_kind: PrFeedbackKind;
  author: string | null;
  /** 1 when the author is a bot/app account. Bots are still feedback; this only
   * stops Tack's reply from @-mentioning (and so re-summoning) them. */
  author_is_bot: number;
  url: string | null;
  path: string | null;
  line: number | null;
  /** For a review-thread comment, the thread's root comment id (the replies target). */
  in_reply_to: string | null;
  body_ref: string | null;
  fix_agent_id: string | null;
  decision: PrFeedbackDecision;
  reply_ref: string | null;
  reply_url: string | null;
  created_at: string;
  handled_at: string | null;
  baselined_at: string | null;
}

/** A JIRA ticket a session is tracking (see migration v5). Track-only: everything
 * but `key` is a cached, best-effort mirror of Jira refreshed via the Atlassian MCP
 * server, so any of it may be null until the first successful refresh. */
export interface SessionJiraTicketRow {
  start_result: string | null;
  start_reason: string | null;
  start_at: string | null;
  check_name: string | null;
  check_at: string | null;
  check_result: string | null;
  check_reason: string | null;
  check_ref: string | null;
  check_marker: string | null;
  id: string;
  session_id: string;
  agent_id: string | null;
  key: string;
  url: string | null;
  title: string | null;
  status: string | null;
  /** Jira's stable status bucket: new | indeterminate | done (null = unknown). */
  status_category: string | null;
  created_at: string;
  updated_at: string;
}

export type SessionDocumentKind = "confluence" | "google" | "url" | "file";
/** `agent` = a screenshot agent's `attach_screenshot`. */
export type SessionDocumentAddedBy = "human" | "supervisor" | "agent";

/** A document linked to a session (see migration v33). Remote kinds are references
 * only; `file` rows point at a copy under `sessionDocumentsDir` via `local_ref`. */
export interface SessionDocumentRow {
  id: string;
  session_id: string;
  kind: SessionDocumentKind;
  source: string;
  title: string | null;
  mime: string | null;
  size_bytes: number | null;
  local_ref: string | null;
  added_by: SessionDocumentAddedBy;
  announced_at: string | null;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export function createSession(input: {
  title?: string | null;
  supervisorModel?: string | null;
  clientRequestId?: string | null;
  runtime?: RuntimeKind | null;
}): SessionRow {
  const db = getDb();
  const now = nowIso();
  const id = shortId("ses");
  db.prepare(
    `INSERT INTO sessions (id, title, supervisor_model, runtime, client_request_id, status, cost, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', 0, ?, ?)`,
  ).run(id, input.title ?? null, input.supervisorModel ?? null, input.runtime ?? null, input.clientRequestId ?? null, now, now);
  return getSession(id)!;
}

export function getSession(id: string): SessionRow | null {
  return (getDb().prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as SessionRow) ?? null;
}

export function isSessionOpen(session: { status: SessionStatus }): boolean {
  return session.status !== "archived";
}

export function listSessions(includeArchived = false): SessionRow[] {
  const sql = includeArchived
    ? `SELECT * FROM sessions
        ORDER BY (status = 'archived'),
                 CASE WHEN status = 'archived' THEN archived_at END DESC,
                 created_at DESC`
    : `SELECT * FROM sessions WHERE status != 'archived' ORDER BY created_at DESC`;
  return getDb().prepare(sql).all() as SessionRow[];
}

/** Records the session's freshly (re)written summary artifact and stamps `summary_at`. */
export function setSessionSummary(id: string, ref: string): void {
  getDb().prepare(`UPDATE sessions SET summary_ref = ?, summary_at = ? WHERE id = ?`).run(ref, nowIso(), id);
}

/**
 * Every session other than `excludeId` (archived included), with or without PRs,
 * most recent first — the candidate set for `search_past_sessions`.
 */
export function listPastSessionCandidates(excludeId?: string | null): SessionRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM sessions s
        WHERE s.id != ?
        ORDER BY s.created_at DESC, s.id DESC`,
    )
    .all(excludeId ?? "") as SessionRow[];
}

export function setSessionPrFixEnabled(id: string, enabled: boolean): void {
  getDb().prepare(`UPDATE sessions SET pr_fix_enabled = ? WHERE id = ?`).run(enabled ? 1 : 0, id);
}

export function setSessionStatus(id: string, status: SessionStatus): void {
  const now = nowIso();
  getDb()
    .prepare(`UPDATE sessions SET status = ?, archived_at = ?, updated_at = ? WHERE id = ?`)
    .run(status, status === "archived" ? now : null, now, id);
}

/** Replaces the session's display title (set by the auto-titler, `src/session/title.ts`). */
export function setSessionTitle(id: string, title: string): void {
  getDb().prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?`).run(title, nowIso(), id);
}

export function markSessionFirstPrompt(id: string): void {
  getDb().prepare(`UPDATE sessions SET first_prompt_at = ? WHERE id = ? AND first_prompt_at IS NULL`).run(nowIso(), id);
}

export function setSessionResumeRef(id: string, ref: string): void {
  getDb()
    .prepare(`UPDATE sessions SET resume_ref = ?, updated_at = ? WHERE id = ?`)
    .run(ref, nowIso(), id);
}

/** Adds to the supervisor-conversation cost (per-turn increment). */
export function addSessionCost(id: string, delta: number): void {
  getDb()
    .prepare(`UPDATE sessions SET cost = cost + ?, updated_at = ? WHERE id = ?`)
    .run(delta, nowIso(), id);
}

/** Sets the supervisor-conversation cost outright (for a cumulative cost figure). */
export function setSessionCost(id: string, usd: number): void {
  getDb().prepare(`UPDATE sessions SET cost = ?, updated_at = ? WHERE id = ?`).run(usd, nowIso(), id);
}

export function setSessionRoutedModel(id: string, model: string): void {
  getDb().prepare(`UPDATE sessions SET supervisor_routed_model = ?, updated_at = ? WHERE id = ?`).run(model, nowIso(), id);
}

/** Overwrite usage, matching setSessionCost's latest-figure semantics. */
export function setSessionUsage(
  id: string,
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
): void {
  getDb()
    .prepare(
      `UPDATE sessions SET tokens_input = ?, tokens_output = ?, cache_read = ?, cache_write = ?, updated_at = ? WHERE id = ?`,
    )
    .run(usage.input, usage.output, usage.cacheRead, usage.cacheWrite, nowIso(), id);
}

/**
 * Marks a session's plan as approved (idempotent — the first approval time wins),
 * opening the `spawn_agent` gate. Called by the `request_plan_approval` tool's
 * handler after the human accepts the elicitation, the human-run
 * `tack session approve` escape hatch, and up front
 * for background and codex sessions. */
export function approveSessionPlan(id: string): void {
  // Approval always means the human resolved the plan decision, so clear the
  // ephemeral awaiting flag in the same write (the plan gate itself stays latched).
  getDb()
    .prepare(
      `UPDATE sessions
         SET plan_approved_at = COALESCE(plan_approved_at, ?), plan_feedback = NULL,
             awaiting_input_at = NULL, awaiting_reason = NULL, awaiting_detail = NULL, awaiting_summary = NULL,
             updated_at = ?
       WHERE id = ?`,
    )
    .run(nowIso(), nowIso(), id);
}

/** Marks the supervisor as blocked on a human decision (ephemeral — cleared by
 * `clearSessionAwaitingInput`/`approveSessionPlan` when it proceeds). Unlike
 * `plan_approved_at`, this re-arms on every plan iteration. */
export function setSessionAwaitingInput(id: string, reason: string, detail?: AwaitingDetail | null): void {
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE sessions SET awaiting_input_at = ?, awaiting_reason = ?, awaiting_detail = ?, awaiting_summary = NULL, updated_at = ? WHERE id = ?`,
    )
    .run(now, reason, detail ? JSON.stringify(detail) : null, now, id);
}

/**
 * Like `setSessionAwaitingInput`, but never overwrites a flag already set for a
 * different reason. The "question" signal (AskUserQuestion / a turn ending in a
 * question) uses this so it can't clobber a pending "plan" approval, whose
 * lifecycle is owned by the plan-approval path.
 */
export function setSessionAwaitingInputIfFree(id: string, reason: string, detail?: AwaitingDetail | null): void {
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE sessions SET awaiting_input_at = ?, awaiting_reason = ?, awaiting_detail = ?, awaiting_summary = NULL, updated_at = ?
       WHERE id = ? AND (awaiting_input_at IS NULL OR awaiting_reason = ?)`,
    )
    .run(now, reason, detail ? JSON.stringify(detail) : null, now, id, reason);
}

/** Clears the awaiting flag only when it was set for `reason`, so e.g. answering a
 * question never dismisses a pending plan approval. */
export function clearSessionAwaitingInputFor(id: string, reason: string): void {
  getDb()
    .prepare(
      `UPDATE sessions SET awaiting_input_at = NULL, awaiting_reason = NULL, awaiting_detail = NULL, awaiting_summary = NULL, updated_at = ?
       WHERE id = ? AND awaiting_reason = ?`,
    )
    .run(nowIso(), id, reason);
}

/** Clears the "waiting on a human" flag once the supervisor proceeds. */
export function clearSessionAwaitingInput(id: string): void {
  getDb()
    .prepare(
      `UPDATE sessions SET awaiting_input_at = NULL, awaiting_reason = NULL, awaiting_detail = NULL, awaiting_summary = NULL, updated_at = ? WHERE id = ?`,
    )
    .run(nowIso(), id);
}

export function setSessionAwaitingSummary(id: string, awaitingAt: string, summary: string): void {
  getDb().prepare(`UPDATE sessions SET awaiting_summary = ? WHERE id = ? AND awaiting_input_at = ?`).run(summary, id, awaitingAt);
}

export function setSessionPlanFeedback(id: string, feedback: string): void {
  getDb().prepare(`UPDATE sessions SET plan_feedback = ? WHERE id = ?`).run(feedback, id);
}

export function getSessionPlanFeedback(id: string): string | null {
  return getSession(id)?.plan_feedback ?? null;
}

export function clearSessionPlanFeedback(id: string): void {
  getDb().prepare(`UPDATE sessions SET plan_feedback = NULL WHERE id = ?`).run(id);
}

/** Records that the human just looked at this session, clearing "unread completed
 * work" (completed agents from before this moment count as seen). */
export function stampSessionSeen(id: string): void {
  getDb()
    .prepare(`UPDATE sessions SET last_seen_at = ?, updated_at = ? WHERE id = ?`)
    .run(nowIso(), nowIso(), id);
}

export function stampSessionHeartbeat(id: string, pid: number): void {
  getDb()
    .prepare(`UPDATE sessions SET pid = ?, heartbeat_at = ?, updated_at = ? WHERE id = ?`)
    .run(pid, nowIso(), nowIso(), id);
}

export function deleteSession(id: string): void {
  getDb().prepare(`DELETE FROM boot_links WHERE session_id = ?`).run(id);
  // agents/context/amendments/prs/jira tickets cascade via FK.
  getDb().prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
}

/** Total cost of a session: supervisor conversation + all its agents. Derived on
 * read so background agents stay authoritative for their own spend. */
export function sessionTotalCost(id: string): { supervisor: number; agents: number; connectors: number; total: number } {
  const db = getDb();
  const s = (db.prepare(`SELECT cost FROM sessions WHERE id = ?`).get(id) as { cost: number } | null)?.cost ?? 0;
  const a =
    (db.prepare(`SELECT COALESCE(SUM(cost), 0) AS c FROM agents WHERE session_id = ?`).get(id) as {
      c: number;
    }).c ?? 0;
  const connectors = (db.query(`SELECT COALESCE(SUM(cost), 0) AS c FROM connector_runs WHERE session_id = ?`).get(id) as { c: number }).c;
  return { supervisor: s, agents: a, connectors, total: s + a + connectors };
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

export function createAgent(input: {
  sessionId: string;
  projectName: string;
  model?: string | null;
  runtime?: RuntimeKind | null;
  promptRef?: string | null;
  /** Declared files/globs this agent will touch (for overlap detection). */
  touches?: string[] | null;
  /** Sibling agent ids that must finish before this agent starts. */
  dependsOn?: string[] | null;
  /** PR-fix agents update an existing PR (`sessionPrId`); reviewers report findings
   * on `sessionPrId` or `reviewsAgentId`. */
  prFix?: boolean;
  workspaceType?: "screenshot" | null;
  persona?: string | null;
  reviewsAgentId?: string | null;
  /** The session PR a `pr_fix` agent is fixing. */
  sessionPrId?: string | null;
  /** PR fix initiator; supervisor-requested runs are exempt from the daily cap. */
  fixOrigin?: "auto" | "supervisor" | "dependency" | null;
}): AgentRow {
  const db = getDb();
  const now = nowIso();
  const id = shortId("agt");
  const prFix = !input.workspaceType && (input.prFix || !!input.fixOrigin);
  db.prepare(
    `INSERT INTO agents (id, session_id, project_name, status, model, runtime, prompt_ref, touches, depends_on, persona, workspace_type, reviews_agent_id, session_pr_id, fix_target_pr_id, fix_origin, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.sessionId,
    input.projectName,
    input.model ?? null,
    input.runtime ?? null,
    input.promptRef ?? null,
    input.touches && input.touches.length ? JSON.stringify(input.touches) : null,
    input.dependsOn && input.dependsOn.length ? JSON.stringify(input.dependsOn) : null,
    input.workspaceType ? null : input.persona ?? "builder",
    input.workspaceType ?? null,
    input.reviewsAgentId ?? null,
    input.sessionPrId ?? null,
    prFix ? input.sessionPrId ?? null : null,
    input.fixOrigin ?? null,
    now,
    now,
  );
  // A new fix record is its first run; requeued records record later runs via `insertPrFixRun`.
  if (prFix)
    insertPrFixRun(id, input.sessionPrId ?? null, input.fixOrigin ?? null, now,
      { runtime: input.runtime ?? null, model: input.model ?? null, lineage: "fresh" });
  return getAgent(id)!;
}

/**
 * Records a human's manual workspace whose worktree already exists. Inserted in one
 * statement as already-`done` (there is nothing to run) with no runtime/model/cost,
 * so every runner/resume path sees a finished row with no conversation. `finished_at`
 * stays NULL on purpose: the human made it, so it must never read as unread agent
 * work (`sessionNeedsInput`). `diff_base` pins the fork point like a worker's.
 */
export function createManualAgent(input: {
  id: string;
  sessionId: string;
  projectName: string;
  worktreePath: string;
  branch: string;
  diffBase: string;
  sessionPrId?: string;
}): AgentRow {
  const now = nowIso();
  getDb()
    .prepare(
      `INSERT INTO agents (id, session_id, project_name, status, workspace_type, worktree_path, branch, diff_base, session_pr_id, created_at, updated_at)
       VALUES (?, ?, ?, 'done', 'manual', ?, ?, ?, ?, ?, ?)`,
    )
    .run(input.id, input.sessionId, input.projectName, input.worktreePath, input.branch, input.diffBase, input.sessionPrId ?? null, now, now);
  return getAgent(input.id)!;
}

/** Parses an agent's declared touch-set (JSON array), empty when undeclared. */
export function agentTouches(a: AgentRow): string[] {
  return parseJsonArray(a.touches);
}

/** Parses an agent's declared dependencies (JSON array), empty when undeclared. */
export function agentDependsOn(a: AgentRow): string[] {
  return parseJsonArray(a.depends_on);
}

function parseJsonArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Only for discarding a manual workspace; workers keep their rows for history. */
export function deleteAgent(id: string): void {
  getDb().prepare(`DELETE FROM agents WHERE id = ? AND workspace_type = 'manual'`).run(id);
}

export function getAgent(id: string): AgentRow | null {
  return (getDb().prepare(`SELECT * FROM agents WHERE id = ?`).get(id) as AgentRow) ?? null;
}

export function listAgents(sessionId: string): AgentRow[] {
  return getDb()
    .prepare(`SELECT * FROM agents WHERE session_id = ? ORDER BY created_at ASC`)
    .all(sessionId) as AgentRow[];
}

/** Only archive marks interrupted work; ordinary stops must stay stopped. Manual
 * workspaces are never runnable, so unarchive must never try to resume one. */
export function markAgentInterrupted(id: string): void {
  const now = nowIso();
  getDb().prepare(`UPDATE agents SET interrupted_at = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'pending') AND workspace_type IS NOT 'manual' AND persona IS NOT 'monitor'`).run(now, now, id);
}

export function clearAgentInterrupted(id: string): void {
  getDb().prepare(`UPDATE agents SET interrupted_at = NULL, updated_at = ? WHERE id = ?`).run(nowIso(), id);
}

export function listInterruptedAgents(sessionId: string): AgentRow[] {
  return getDb()
    .prepare(`SELECT * FROM agents WHERE session_id = ? AND interrupted_at IS NOT NULL AND workspace_type IS NOT 'manual' ORDER BY created_at ASC`)
    .all(sessionId) as AgentRow[];
}

const TERMINAL_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set(["done", "failed", "stopped"]);

export function setAgentStatus(id: string, status: AgentStatus): void {
  const now = nowIso();
  // Stamp finish time on the transition into a terminal state; clear it if the agent
  // goes back to pending/running (a resume), so `finished_at` always reflects the
  // current status.
  const finishedAt = TERMINAL_AGENT_STATUSES.has(status) ? now : null;
  getDb()
    .prepare(`UPDATE agents SET status = ?, finished_at = ?, updated_at = ? WHERE id = ?`)
    .run(status, finishedAt, now, id);
}

/** The structured review lives in an artifact, separate from normal agent output. */
export function setAgentReviewRef(id: string, ref: string): void {
  getDb().prepare(`UPDATE agents SET review_ref = ?, updated_at = ? WHERE id = ?`).run(ref, nowIso(), id);
}

export function setAgentWorktree(id: string, worktreePath: string, branch: string): void {
  getDb()
    .prepare(`UPDATE agents SET worktree_path = ?, branch = ?, updated_at = ? WHERE id = ?`)
    .run(worktreePath, branch, nowIso(), id);
}

export function setAgentPid(id: string, pid: number): void {
  getDb().prepare(`UPDATE agents SET pid = ?, updated_at = ? WHERE id = ?`).run(pid, nowIso(), id);
}

/** Clears the pid only while this process still owns the row. */
export function releaseAgentPid(id: string, pid: number): boolean {
  return getDb().prepare(`UPDATE agents SET pid = NULL, updated_at = ? WHERE id = ? AND pid = ?`).run(nowIso(), id, pid).changes > 0;
}

export function setAgentResumeRef(id: string, ref: string): void {
  getDb().prepare(`UPDATE agents SET resume_ref = ?, updated_at = ? WHERE id = ?`).run(ref, nowIso(), id);
}

export function setAgentUsage(
  id: string,
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
): void {
  getDb()
    .prepare(
      `UPDATE agents SET tokens_input = ?, tokens_output = ?, cache_read = ?, cache_write = ?, updated_at = ? WHERE id = ?`,
    )
    .run(usage.input, usage.output, usage.cacheRead, usage.cacheWrite, nowIso(), id);
}

export function setAgentCost(id: string, usd: number, source: CostSource): void {
  getDb()
    .prepare(`UPDATE agents SET cost = ?, cost_source = ?, updated_at = ? WHERE id = ?`)
    .run(usd, source, nowIso(), id);
}

export function setAgentRefs(
  id: string,
  refs: { outputRef?: string | null; diffRef?: string | null },
): void {
  const cur = getAgent(id);
  if (!cur) return;
  getDb()
    .prepare(`UPDATE agents SET output_ref = ?, diff_ref = ?, updated_at = ? WHERE id = ?`)
    .run(refs.outputRef === undefined ? cur.output_ref : refs.outputRef, refs.diffRef === undefined ? cur.diff_ref : refs.diffRef, nowIso(), id);
}

/** Records what the agent is doing right now (its latest tool call), for the live
 * dashboard. Stamps `activity_at` so the dashboard can show how stale it is. */
export function setAgentActivity(id: string, activity: string): void {
  const now = nowIso();
  getDb()
    .prepare(`UPDATE agents SET activity = ?, activity_at = ?, updated_at = ? WHERE id = ?`)
    .run(activity.slice(0, 200), now, now, id);
}

export function setAgentRoutedModel(id: string, model: string | null): void {
  getDb()
    .prepare(`UPDATE agents SET routed_model = ?, updated_at = ? WHERE id = ?`)
    .run(model, nowIso(), id);
}

/** Records (or clears) the agent's last error message, shown inline on failure. */
export function setAgentError(id: string, message: string | null): void {
  getDb()
    .prepare(`UPDATE agents SET error = ?, updated_at = ? WHERE id = ?`)
    .run(message ? message.slice(0, 500) : null, nowIso(), id);
}

/** Bumps the retry counter and clears the previous error, as the runner restarts a
 * transiently-failed agent. Returns the new attempt number. */
export function bumpAgentAttempt(id: string): number {
  const now = nowIso();
  getDb()
    .prepare(`UPDATE agents SET attempt = attempt + 1, error = NULL, updated_at = ? WHERE id = ?`)
    .run(now, id);
  return getAgent(id)?.attempt ?? 0;
}

/** Zeroes the transient-retry counter and clears the stale error, for a manual
 * revive (`reconnect`) that starts the agent's retry budget over. */
export function resetAgentAttempt(id: string): void {
  getDb().prepare(`UPDATE agents SET attempt = 0, error = NULL, updated_at = ? WHERE id = ?`).run(nowIso(), id);
}

// ---------------------------------------------------------------------------
// Shared context (versioned contract, body on disk)
// ---------------------------------------------------------------------------

export function addSharedContext(input: {
  sessionId: string;
  bodyRef: string;
  authoredBy: string;
}): SharedContextRow {
  const db = getDb();
  const next =
    ((db.prepare(`SELECT MAX(version) AS v FROM shared_context WHERE session_id = ?`).get(input.sessionId) as {
      v: number | null;
    }).v ?? 0) + 1;
  db.prepare(
    `INSERT INTO shared_context (session_id, version, body_ref, authored_by, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(input.sessionId, next, input.bodyRef, input.authoredBy, nowIso());
  return latestSharedContext(input.sessionId)!;
}

export function latestSharedContext(sessionId: string): SharedContextRow | null {
  return (
    (getDb()
      .prepare(`SELECT * FROM shared_context WHERE session_id = ? ORDER BY version DESC LIMIT 1`)
      .get(sessionId) as SharedContextRow) ?? null
  );
}

/** Every version of a session's shared contract, oldest first (for `session context`). */
export function listSharedContext(sessionId: string): SharedContextRow[] {
  return getDb()
    .prepare(`SELECT * FROM shared_context WHERE session_id = ? ORDER BY version ASC`)
    .all(sessionId) as SharedContextRow[];
}

// ---------------------------------------------------------------------------
// Amendments
// ---------------------------------------------------------------------------

export function createAmendment(input: {
  /** Pass when the proposal file, named for the id, is written before the row. */
  id?: string;
  sessionId: string;
  proposedBy: string;
  proposalRef: string;
}): AmendmentRow {
  const db = getDb();
  const id = input.id ?? shortId("amd");
  db.prepare(
    `INSERT INTO amendments (id, session_id, proposed_by, proposal_ref, status, created_at)
     VALUES (?, ?, ?, ?, 'pending', ?)`,
  ).run(id, input.sessionId, input.proposedBy, input.proposalRef, nowIso());
  return getDb().prepare(`SELECT * FROM amendments WHERE id = ?`).get(id) as AmendmentRow;
}

export function getAmendment(id: string): AmendmentRow | null {
  return (getDb().prepare(`SELECT * FROM amendments WHERE id = ?`).get(id) as AmendmentRow) ?? null;
}

export function listPendingAmendments(sessionId: string): AmendmentRow[] {
  return getDb()
    .prepare(`SELECT * FROM amendments WHERE session_id = ? AND status = 'pending' ORDER BY created_at ASC`)
    .all(sessionId) as AmendmentRow[];
}

export function resolveAmendment(
  id: string,
  status: "accepted" | "rejected",
  resolutionRef: string | null,
): boolean {
  return getDb()
    .prepare(`UPDATE amendments SET status = ?, resolution_ref = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`)
    .run(status, resolutionRef, nowIso(), id).changes > 0;
}

// ---------------------------------------------------------------------------
// Session PRs
// ---------------------------------------------------------------------------

export function upsertSessionPr(input: {
  sessionId: string;
  url: string;
  agentId?: string | null;
  projectName?: string | null;
  number?: number | null;
  title?: string | null;
  state?: string | null;
  headBranch?: string | null;
  mergedAt?: string | null;
  /** Omitted/null keeps any previously-fetched value (see COALESCE below). */
  mergeable?: PrMergeable | null;
}): void {
  const db = getDb();
  const now = nowIso();
  const existing = db
    .prepare(`SELECT id FROM session_prs WHERE session_id = ? AND url = ?`)
    .get(input.sessionId, input.url) as { id: string } | null;
  if (existing) {
    db.prepare(
      // `agent_id` is COALESCEd, not overwritten: the first writer (open_pr, which
      // knows the real producing agent) wins. The dashboard's discovery refresh only
      // has a best-effort guess and must never clobber the true link. `mergeable` is
      // COALESCEd too, so callers that don't know it (e.g. `open_pr`, right after
      // `gh pr create`) never wipe a value a poll already fetched.
      `UPDATE session_prs SET agent_id = COALESCE(agent_id, ?), project_name = ?, number = ?, title = ?, state = ?, head_branch = ?,
         mergeable = COALESCE(?, mergeable), merged_at = COALESCE(?, merged_at), updated_at = ?
       WHERE id = ?`,
    ).run(
      input.agentId ?? null,
      input.projectName ?? null,
      input.number ?? null,
      input.title ?? null,
      input.state ?? null,
      input.headBranch ?? null,
      input.mergeable ?? null,
      input.mergedAt ?? null,
      now,
      existing.id,
    );
    return;
  }
  db.prepare(
    `INSERT INTO session_prs (id, session_id, agent_id, project_name, number, url, title, state, head_branch, mergeable, merged_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    shortId("pr"),
    input.sessionId,
    input.agentId ?? null,
    input.projectName ?? null,
    input.number ?? null,
    input.url,
    input.title ?? null,
    input.state ?? null,
    input.headBranch ?? null,
    input.mergeable ?? null,
    input.mergedAt ?? null,
    now,
    now,
  );
}

export function listSessionPrs(sessionId: string): SessionPrRow[] {
  return getDb()
    .prepare(`SELECT * FROM session_prs WHERE session_id = ? ORDER BY created_at ASC`)
    .all(sessionId) as SessionPrRow[];
}

/** All stored head branches in a project, including PRs from other sessions. */
export function listProjectPrHeadBranches(projectName: string): string[] {
  const rows = getDb().prepare(`SELECT head_branch FROM session_prs WHERE project_name = ? AND head_branch IS NOT NULL`)
    .all(projectName) as Array<{ head_branch: string }>;
  return rows.map((row) => row.head_branch);
}

export function getSessionPr(id: string): SessionPrRow | null {
  return (getDb().prepare(`SELECT * FROM session_prs WHERE id = ?`).get(id) as SessionPrRow) ?? null;
}

/**
 * Persists one PR-watch poll of a PR's GitHub status. Separate from
 * `upsertSessionPr` (discovery) because the watcher knows the row already exists and
 * only owns these polled fields; it stamps `checked_at` on every successful poll.
 */
export function setSessionPrStatus(
  id: string,
  status: {
    state: string;
    mergeable: PrMergeable | null;
    baseBranch: string | null;
    headSha: string | null;
    title?: string | null;
    mergedAt?: string | null;
    ciStatus?: PrCiStatus | null;
    reviewStatus?: PrReviewStatus | null;
  },
): void {
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE session_prs
         SET state = ?, mergeable = ?, base_branch = ?, head_sha = ?, title = COALESCE(?, title),
             merged_at = COALESCE(?, merged_at), ci_status = COALESCE(?, ci_status),
             review_status = COALESCE(?, review_status), checked_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      status.state,
      status.mergeable,
      status.baseBranch,
      status.headSha,
      status.title ?? null,
      status.mergedAt ?? null,
      status.ciStatus ?? null,
      status.reviewStatus ?? null,
      now,
      now,
      id,
    );
}

export function setSessionPrState(id: string, state: string): void {
  getDb().prepare(`UPDATE session_prs SET state = ?, updated_at = ? WHERE id = ?`).run(state, nowIso(), id);
}

/** Records where the PR's description body (as passed to `open_pr`) lives on disk. */
export function setSessionPrBodyRef(id: string, ref: string): void {
  getDb().prepare(`UPDATE session_prs SET body_ref = ? WHERE id = ?`).run(ref, id);
}

export function setSessionPrAuthor(id: string, author: string): void {
  getDb().prepare(`UPDATE session_prs SET author_login = ? WHERE id = ?`).run(author, id);
}

/** Flip one PR's own auto-fix switch; the session-level flag is untouched. */
export function setSessionPrFixEnabledForPr(id: string, enabled: boolean): void {
  getDb().prepare(`UPDATE session_prs SET pr_fix_enabled = ?, updated_at = ? WHERE id = ?`).run(enabled ? 1 : 0, nowIso(), id);
}

/** Effective auto-fix for a PR: both the session switch and the PR's own must be on. */
export function prAutoFixEnabled(session: Pick<SessionRow, "pr_fix_enabled">, pr: Pick<SessionPrRow, "pr_fix_enabled">): boolean {
  return !!session.pr_fix_enabled && !!pr.pr_fix_enabled;
}

/** Latches the first successful automatic promotion, preserving it across polls. */
export function markSessionPrReadyPromoted(id: string): void {
  const now = nowIso();
  getDb().prepare(`UPDATE session_prs SET ready_promoted_at = ?, updated_at = ?
    WHERE id = ? AND ready_promoted_at IS NULL`).run(now, now, id);
}

/**
 * Marks a PR adopted via `link_pr`. Both stamps are COALESCEd so a re-link keeps
 * the original link time, and `ready_promoted_at` is latched so the watcher never
 * auto-promotes a draft the human opened (see `readyToPromote`).
 */
export function markSessionPrLinked(id: string): void {
  const now = nowIso();
  getDb().prepare(`UPDATE session_prs SET linked_at = COALESCE(linked_at, ?),
    ready_promoted_at = COALESCE(ready_promoted_at, ?), updated_at = ? WHERE id = ?`).run(now, now, now, id);
}

/**
 * Removes a linked PR from its session (`unlink_pr`). Its feedback and the
 * dependencies it is downstream of cascade; dependencies it is the *upstream* of
 * don't (no ON DELETE CASCADE on that FK), so they go first. Fix-run history rows
 * carry no FK and are dropped with it. Refuses rows Tack opened itself.
 */
export function deleteLinkedSessionPr(id: string): boolean {
  const db = getDb();
  return db.transaction(() => {
    const row = db.prepare(`SELECT linked_at FROM session_prs WHERE id = ?`).get(id) as { linked_at: string | null } | null;
    if (!row?.linked_at) return false;
    db.prepare(`DELETE FROM pr_dependencies WHERE upstream_pr_id = ?`).run(id);
    db.prepare(`DELETE FROM pr_fix_runs WHERE session_pr_id = ?`).run(id);
    db.prepare(`DELETE FROM session_prs WHERE id = ?`).run(id);
    return true;
  }).immediate();
}

/** Records (or clears, with null) the session's PR-watch process id. */
export function setSessionPrWatchPid(sessionId: string, pid: number | null): void {
  getDb()
    .prepare(`UPDATE sessions SET pr_watch_pid = ?, updated_at = ? WHERE id = ?`)
    .run(pid, nowIso(), sessionId);
}

/** Every `pr_fix` agent spawned for one session PR, oldest first. */
export function listPrFixAgents(sessionPrId: string): AgentRow[] {
  return getDb()
    .prepare(`SELECT * FROM agents WHERE fix_target_pr_id = ? ORDER BY created_at ASC`)
    .all(sessionPrId) as AgentRow[];
}

/** Records what reached the PR, independently of the runtime's terminal status. */
export function setAgentFixOutcome(id: string, outcome: AgentFixOutcome, sha?: string): void {
  getDb()
    .prepare(`UPDATE agents SET fix_outcome = ?, fix_pushed_sha = ?, updated_at = ? WHERE id = ?`)
    .run(outcome, outcome === "pushed" ? sha ?? null : null, nowIso(), id);
}

/** Latches post-fix completion, atomically recording its outcome when supplied.
 * Optional for legacy callers; the first stamp/result wins. The agent's open
 * `pr_fix_runs` row (the run being post-fixed) is finished with the same result
 * and the agent's current error. */
export function markAgentPostFixed(id: string, outcome?: AgentFixOutcome, sha?: string): void {
  const db = getDb();
  db.transaction(() => {
    if (getAgent(id)?.post_fixed_at) return;
    if (outcome) setAgentFixOutcome(id, outcome, sha);
    const now = nowIso();
    db.prepare(`UPDATE agents SET post_fixed_at = ?, updated_at = ? WHERE id = ?`).run(now, now, id);
    db.prepare(
      `UPDATE pr_fix_runs SET finished_at = ?, outcome = ?, pushed_sha = ?, error = (SELECT error FROM agents WHERE id = ?)
        WHERE id = (SELECT id FROM pr_fix_runs WHERE agent_id = ? AND finished_at IS NULL
                     ORDER BY created_at DESC, rowid DESC LIMIT 1)`,
    ).run(now, outcome ?? null, outcome === "pushed" ? sha ?? null : null, id, id);
  })();
}

/**
 * How many automatic fix runs were spawned for a PR since `sinceIso` — the input
 * to the `prWatch.maxFixRunsPerDay` cap. Counts `pr_fix_runs`, not agent rows, so a
 * requeued fix agent spends budget on every run. Legacy NULL origins count as
 * automatic; supervisor runs are exempt. Failed automatic runs spend budget too,
 * preventing loops.
 */
export function countPrFixRunsSince(sessionPrId: string, sinceIso: string): number {
  return (
    getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM pr_fix_runs WHERE session_pr_id = ? AND created_at >= ?
          AND (origin IS NULL OR origin = 'auto')`,
      )
      .get(sessionPrId, sinceIso) as { n: number }
  ).n;
}

// ---------------------------------------------------------------------------
// PR fix runs (one per fix spawn; a PR's single pr_fix record has several)
// ---------------------------------------------------------------------------

export interface PrFixRunRow {
  id: string;
  agent_id: string;
  session_pr_id: string | null;
  origin: "auto" | "supervisor" | "dependency" | null;
  created_at: string;
  /** When post-fix latched this run; NULL while it is in flight. */
  finished_at: string | null;
  outcome: AgentFixOutcome | null;
  pushed_sha: string | null;
  runtime: RuntimeKind | null;
  model: string | null;
  /** Which conversation the run got; NULL for runs recorded before this existed. */
  lineage: PrFixRunLineage | null;
  /** The agent's error when the run was post-fixed. */
  error: string | null;
}

export type PrFixRunLineage = "reused" | "continued" | "fresh";

/** Records the start of one fix run on `agentId` (a new or a requeued record). */
export function insertPrFixRun(
  agentId: string,
  sessionPrId: string | null,
  origin: "auto" | "supervisor" | "dependency" | null,
  createdAt = nowIso(),
  details: { runtime?: RuntimeKind | null; model?: string | null; lineage?: PrFixRunLineage | null } = {},
): PrFixRunRow {
  const id = shortId("fr");
  getDb()
    .prepare(`INSERT INTO pr_fix_runs (id, agent_id, session_pr_id, origin, created_at, runtime, model, lineage) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, agentId, sessionPrId, origin, createdAt, details.runtime ?? null, details.model ?? null, details.lineage ?? null);
  return getDb().prepare(`SELECT * FROM pr_fix_runs WHERE id = ?`).get(id) as PrFixRunRow;
}

/** Records which conversation a run got, once the spawn has chosen it. */
export function setPrFixRunLineage(id: string, lineage: PrFixRunLineage): void {
  getDb().prepare(`UPDATE pr_fix_runs SET lineage = ? WHERE id = ?`).run(lineage, id);
}

/** The run a fix record is currently on (its newest). */
export function latestPrFixRun(agentId: string): PrFixRunRow | null {
  return (getDb()
    .prepare(`SELECT * FROM pr_fix_runs WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(agentId) as PrFixRunRow) ?? null;
}

/** Total fix runs per session PR across all of its fix records, for the given
 * sessions in one query (the dashboard polls this every tick). */
export function countPrFixRunsBySessionPr(sessionIds: readonly string[]): Map<string, number> {
  if (!sessionIds.length) return new Map();
  const rows = getDb()
    .prepare(
      `SELECT r.session_pr_id AS pr, COUNT(*) AS n FROM pr_fix_runs r
         JOIN session_prs p ON p.id = r.session_pr_id
        WHERE p.session_id IN (${sessionIds.map(() => "?").join(", ")}) GROUP BY r.session_pr_id`,
    )
    .all(...sessionIds) as { pr: string; n: number }[];
  return new Map(rows.map((r) => [r.pr, r.n]));
}

/** Drops a run that never launched (a claim rolled back before its runner). */
export function deletePrFixRun(id: string): void {
  getDb().prepare(`DELETE FROM pr_fix_runs WHERE id = ?`).run(id);
}

/** One fix agent's runs, oldest first. */
export function listPrFixRuns(agentId: string): PrFixRunRow[] {
  return getDb()
    .prepare(`SELECT * FROM pr_fix_runs WHERE agent_id = ? ORDER BY created_at ASC, rowid ASC`)
    .all(agentId) as PrFixRunRow[];
}

/** The agent columns a requeue claim or its conversation choice overwrites —
 * snapshotted so a failed claim can put the record back exactly as it was. */
export type PrFixReuseSnapshot = Pick<AgentRow,
  "id" | "status" | "model" | "runtime" | "error" | "pid" | "finished_at" | "updated_at" | "diff_base" |
  "continuation_prompt_ref" | "continuation_started_at" | "post_fixed_at" | "fix_outcome" |
  "fix_pushed_sha" | "fix_origin" | "resume_ref" | "continues_agent_id" | "worktree_path" | "branch" |
  "touches" | "depends_on" | "persona">;

const PR_FIX_SNAPSHOT_COLUMNS = [
  "status", "model", "runtime", "error", "pid", "finished_at", "updated_at", "diff_base",
  "continuation_prompt_ref", "continuation_started_at", "post_fixed_at", "fix_outcome",
  "fix_pushed_sha", "fix_origin", "resume_ref", "continues_agent_id", "worktree_path", "branch",
  "touches", "depends_on", "persona",
] as const;

/**
 * Requeues a PR's post-fixed `pr_fix` record for its next run, however the last run
 * ended (done, failed or stopped), the way `prepareContinuation` queues a worker: a
 * new continuation prompt, pending, the chosen model/runtime, and the per-run
 * fields (error, post-fix latch, outcome, pushed sha) cleared so the record reads
 * as busy and in flight. `touches` and `dependsOn` are replaced, never merged, so a
 * run without them (every watcher run) clears the previous run's. Which conversation the run gets is decided afterwards by
 * the caller. Guarded on the record still being post-fixed so two claimers can't
 * both take it. Returns the prior values for `restorePrFixAgent`, or null when the
 * record was no longer claimable. Call inside the caller's transaction.
 */
export function claimPrFixAgentForReuse(
  id: string,
  next: {
    continuationPromptRef: string; model: string; runtime: RuntimeKind; persona: string; origin: "auto" | "supervisor" | "dependency";
    touches?: string[] | null; dependsOn?: string[] | null;
  },
): PrFixReuseSnapshot | null {
  const db = getDb();
  const before = db
    .prepare(`SELECT id, ${PR_FIX_SNAPSHOT_COLUMNS.join(", ")} FROM agents WHERE id = ?`)
    .get(id) as PrFixReuseSnapshot | null;
  if (!before) return null;
  const claimed = db
    .prepare(
      `UPDATE agents SET continuation_prompt_ref = ?, continuation_started_at = NULL, model = ?, runtime = ?, error = NULL,
              status = 'pending', finished_at = NULL, post_fixed_at = NULL, fix_outcome = NULL,
              fix_pushed_sha = NULL, fix_origin = ?, touches = ?, depends_on = ?, persona = ?, updated_at = ?
        WHERE id = ? AND fix_target_pr_id IS NOT NULL AND post_fixed_at IS NOT NULL AND status NOT IN ('pending', 'running')`,
    )
    .run(next.continuationPromptRef, next.model, next.runtime, next.origin,
      next.touches?.length ? JSON.stringify(next.touches) : null,
      next.dependsOn?.length ? JSON.stringify(next.dependsOn) : null,
      next.persona, nowIso(), id);
  return claimed.changes ? before : null;
}

/** Puts a requeue-claimed record back to its exact pre-claim state. */
export function restorePrFixAgent(s: PrFixReuseSnapshot): void {
  getDb()
    .prepare(`UPDATE agents SET ${PR_FIX_SNAPSHOT_COLUMNS.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`)
    .run(...PR_FIX_SNAPSHOT_COLUMNS.map((c) => s[c]), s.id);
}

// ---------------------------------------------------------------------------
// PR feedback (PR watch input; bodies + replies on disk)
// ---------------------------------------------------------------------------

/**
 * Ingests one GitHub comment as pending feedback. INSERT OR IGNORE on the
 * (session_pr_id, source_id) uniqueness makes this safe to call for a comment that
 * is already known — the first ingest wins and later ones are no-ops. Returns the
 * row (new or existing).
 */
export function insertPrFeedback(input: {
  sessionPrId: string;
  sourceId: string;
  sourceKind: PrFeedbackKind;
  author?: string | null;
  authorIsBot?: boolean;
  url?: string | null;
  path?: string | null;
  line?: number | null;
  inReplyTo?: string | null;
  bodyRef?: string | null;
}): PrFeedbackRow {
  const db = getDb();
  db.prepare(
    `INSERT OR IGNORE INTO pr_feedback
       (id, session_pr_id, source_id, source_kind, author, author_is_bot, url, path, line, in_reply_to, body_ref, decision, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(
    shortId("fb"),
    input.sessionPrId,
    input.sourceId,
    input.sourceKind,
    input.author ?? null,
    input.authorIsBot ? 1 : 0,
    input.url ?? null,
    input.path ?? null,
    input.line ?? null,
    input.inReplyTo ?? null,
    input.bodyRef ?? null,
    nowIso(),
  );
  return db
    .prepare(`SELECT * FROM pr_feedback WHERE session_pr_id = ? AND source_id = ?`)
    .get(input.sessionPrId, input.sourceId) as PrFeedbackRow;
}

/**
 * Ingests one item as already handled (`not_applicable`, no reply): the history a
 * `link_pr` baseline records so the watcher never acts on feedback that predates
 * the link. INSERT OR IGNORE keeps an already-known item (and its real verdict)
 * untouched, so re-linking never re-baselines. Returns whether a row was added.
 */
export function insertBaselinePrFeedback(input: Parameters<typeof insertPrFeedback>[0]): boolean {
  const now = nowIso();
  const r = getDb().prepare(
    `INSERT OR IGNORE INTO pr_feedback
       (id, session_pr_id, source_id, source_kind, author, author_is_bot, url, path, line, in_reply_to, body_ref,
        decision, created_at, handled_at, baselined_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'not_applicable', ?, ?, ?)`,
  ).run(
    shortId("fb"),
    input.sessionPrId,
    input.sourceId,
    input.sourceKind,
    input.author ?? null,
    input.authorIsBot ? 1 : 0,
    input.url ?? null,
    input.path ?? null,
    input.line ?? null,
    input.inReplyTo ?? null,
    input.bodyRef ?? null,
    now,
    now,
    now,
  );
  return r.changes > 0;
}

export function isReviewComment(row: Pick<PrFeedbackRow, "source_kind">): boolean {
  return row.source_kind === "review_thread" || row.source_kind === "review" || row.source_kind === "issue_comment";
}

/** A `link_pr` baseline no fix run has touched. */
export function isUntouchedBaseline(row: PrFeedbackRow): boolean {
  return !!row.baselined_at && row.decision === "not_applicable" && !!row.handled_at &&
    !row.fix_agent_id && !row.reply_ref && !row.reply_url;
}

/**
 * Puts settled feedback back to pending for another fix run: review comments in any
 * state, other kinds only when blocked or an untouched baseline. Returns the rows as
 * they were, for the prompt and `restorePrFeedback`. Call inside the caller's transaction.
 */
export function reopenPrFeedback(sessionPrId: string, sourceIds: string[]): PrFeedbackRow[] {
  const find = getDb().prepare(`SELECT * FROM pr_feedback WHERE session_pr_id = ? AND source_id = ?`);
  return sourceIds.flatMap(sourceId => {
    const row = find.get(sessionPrId, sourceId) as PrFeedbackRow | null;
    if (!row || (row.decision === "pending" && !row.handled_at)) return [];
    if (!isReviewComment(row) && row.decision !== "blocked" && !isUntouchedBaseline(row)) return [];
    requeuePrFeedback(row.id);
    return [row];
  });
}

/** Undo a failed claim without disturbing feedback that acquired a verdict. */
export function restorePrFeedback(rows: PrFeedbackRow[]): void {
  const update = getDb().prepare(`UPDATE pr_feedback SET decision = ?, handled_at = ?, fix_agent_id = ?, reply_ref = ?,
    reply_url = ?, baselined_at = ? WHERE id = ? AND decision = 'pending' AND fix_agent_id IS NULL`);
  for (const row of rows) {
    update.run(row.decision, row.handled_at, row.fix_agent_id, row.reply_ref, row.reply_url, row.baselined_at, row.id);
  }
}

export function requeuePrFeedback(id: string): void {
  getDb().prepare(`UPDATE pr_feedback SET decision = 'pending', handled_at = NULL, fix_agent_id = NULL, reply_ref = NULL, reply_url = NULL WHERE id = ?`).run(id);
}

/** All feedback ingested for a PR, oldest first. */
export function listPrFeedback(sessionPrId: string): PrFeedbackRow[] {
  return getDb()
    .prepare(`SELECT * FROM pr_feedback WHERE session_pr_id = ? ORDER BY created_at ASC, source_id ASC`)
    .all(sessionPrId) as PrFeedbackRow[];
}

/** Every source id already ingested for a PR — the "already handled" set that keeps
 * a comment from being acted on twice. */
export function prFeedbackSourceIds(sessionPrId: string): Set<string> {
  const rows = getDb()
    .prepare(`SELECT source_id FROM pr_feedback WHERE session_pr_id = ?`)
    .all(sessionPrId) as Array<{ source_id: string }>;
  return new Set(rows.map((r) => r.source_id));
}

/** Pending feedback no fix agent has claimed (new, or released after a rejected push). */
export function listUnassignedPrFeedback(sessionPrId: string): PrFeedbackRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM pr_feedback
        WHERE session_pr_id = ? AND decision = 'pending' AND fix_agent_id IS NULL AND handled_at IS NULL
        ORDER BY created_at ASC, source_id ASC`,
    )
    .all(sessionPrId) as PrFeedbackRow[];
}

/** The feedback rows assigned to one fix agent. */
export function listAgentPrFeedback(agentId: string): PrFeedbackRow[] {
  return getDb()
    .prepare(`SELECT * FROM pr_feedback WHERE fix_agent_id = ? ORDER BY created_at ASC, source_id ASC`)
    .all(agentId) as PrFeedbackRow[];
}

/** How many of a PR's comments Tack hasn't finished with yet (dashboard badge). */
export function countOpenPrFeedback(sessionPrId: string): number {
  return (
    getDb()
      .prepare(`SELECT COUNT(*) AS n FROM pr_feedback WHERE session_pr_id = ? AND handled_at IS NULL`)
      .get(sessionPrId) as { n: number }
  ).n;
}

/** Hands a batch of feedback rows to the fix agent that will address them. */
export function assignPrFeedback(ids: string[], agentId: string): void {
  const stmt = getDb().prepare(`UPDATE pr_feedback SET fix_agent_id = ? WHERE id = ?`);
  getDb().transaction(() => {
    for (const id of ids) stmt.run(agentId, id);
  })();
}

/** Records a fix agent's verdict on one item (via `report_pr_feedback`). Leaves
 * `handled_at` unset: the item is only "handled" once the watcher has replied. */
export function recordPrFeedbackDecision(
  id: string,
  decision: Exclude<PrFeedbackDecision, "pending" | "failed">,
  replyRef: string | null,
): void {
  getDb()
    .prepare(`UPDATE pr_feedback SET decision = ?, reply_ref = ? WHERE id = ?`)
    .run(decision, replyRef, id);
}

/** Marks an item finished: replied (with its url), or given up on (no url). An
 * optional decision overrides the recorded one (e.g. `declined` for an item the
 * agent never reported, `failed` for a failed run). */
export function markPrFeedbackHandled(
  id: string,
  opts: { replyUrl?: string | null; decision?: PrFeedbackDecision } = {},
): void {
  getDb()
    .prepare(
      `UPDATE pr_feedback SET reply_url = ?, decision = COALESCE(?, decision), handled_at = ? WHERE id = ?`,
    )
    .run(opts.replyUrl ?? null, opts.decision ?? null, nowIso(), id);
}

/** Undoes `assignPrFeedback` for these still-unhandled rows (a rolled-back reuse
 * claim), leaving the agent's earlier, handled items untouched. */
export function unassignPrFeedback(ids: string[], agentId: string): void {
  const stmt = getDb().prepare(
    `UPDATE pr_feedback SET fix_agent_id = NULL WHERE id = ? AND fix_agent_id = ? AND handled_at IS NULL`,
  );
  getDb().transaction(() => {
    for (const id of ids) stmt.run(id, agentId);
  })();
}

/** Releases every unhandled item a fix agent held back to pending + unassigned, so
 * the next watcher tick re-spawns a fix for them (used after a rejected push or a
 * stopped run, where nothing reached the PR). */
export function releaseAgentPrFeedback(agentId: string): number {
  return getDb()
    .prepare(
      `UPDATE pr_feedback SET decision = 'pending', reply_ref = NULL, fix_agent_id = NULL
        WHERE fix_agent_id = ? AND handled_at IS NULL`,
    )
    .run(agentId).changes;
}

// ---------------------------------------------------------------------------
// Session JIRA tickets
// ---------------------------------------------------------------------------

/**
 * Links (or refreshes) a ticket on a session. Two writers share this: the
 * supervisor's `link_jira_ticket` (key, maybe a guessed title/status) and the
 * dashboard's background refresh (authoritative title/status from Jira). Every
 * optional field is COALESCEd so a writer that doesn't know a value passes null and
 * never clobbers one another writer already recorded — e.g. a refresh that can't
 * attribute an agent leaves the supervisor's `agent_id` intact.
 */
export function upsertSessionJiraTicket(input: {
  sessionId: string;
  key: string;
  agentId?: string | null;
  url?: string | null;
  title?: string | null;
  status?: string | null;
  statusCategory?: string | null;
}): SessionJiraTicketRow {
  const db = getDb();
  const now = nowIso();
  db.prepare(
    `INSERT INTO session_jira_tickets
       (id, session_id, agent_id, key, url, title, status, status_category, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (session_id, key) DO UPDATE SET
       agent_id        = COALESCE(excluded.agent_id, agent_id),
       url             = COALESCE(excluded.url, url),
       title           = COALESCE(excluded.title, title),
       status          = COALESCE(excluded.status, status),
       status_category = COALESCE(excluded.status_category, status_category),
       updated_at      = excluded.updated_at`,
  ).run(
    shortId("jira"),
    input.sessionId,
    input.agentId ?? null,
    input.key,
    input.url ?? null,
    input.title ?? null,
    input.status ?? null,
    input.statusCategory ?? null,
    now,
    now,
  );
  return db
    .prepare(`SELECT * FROM session_jira_tickets WHERE session_id = ? AND key = ?`)
    .get(input.sessionId, input.key) as SessionJiraTicketRow;
}

export function listSessionJiraTickets(sessionId: string): SessionJiraTicketRow[] {
  return getDb()
    .prepare(`SELECT * FROM session_jira_tickets WHERE session_id = ? ORDER BY created_at ASC, key ASC`)
    .all(sessionId) as SessionJiraTicketRow[];
}

/** Every other session (archived included) that links Jira ticket `key`, oldest link first. */
export function listOtherSessionIdsForJiraTicket(sessionId: string, key: string): string[] {
  return (getDb()
    .prepare(`SELECT session_id FROM session_jira_tickets WHERE key = ? AND session_id != ? ORDER BY created_at ASC, rowid ASC`)
    .all(key, sessionId) as { session_id: string }[]).map(r => r.session_id);
}

/** PRs of every other session (archived included) that links Jira ticket `key`;
 * each row's `session_id` names the session it belongs to. */
export function listOtherSessionPrsForJiraTicket(sessionId: string, key: string): SessionPrRow[] {
  return getDb()
    .prepare(
      `SELECT p.* FROM session_prs p
         JOIN session_jira_tickets t ON t.session_id = p.session_id
        WHERE t.key = ? AND p.session_id != ?
        ORDER BY t.created_at ASC, p.created_at ASC, p.rowid ASC`,
    )
    .all(key, sessionId) as SessionPrRow[];
}

/** A linked ticket plus the few fields of its session the cross-session tickets
 * view shows and filters on. Columns are prefixed `session_` so they can't shadow
 * the ticket's own `title`/`status`/`created_at`. */
export interface JiraTicketWithSessionRow extends SessionJiraTicketRow {
  session_title: string | null;
  session_status: SessionStatus;
  session_created_at: string;
}

/**
 * Every ticket linked to any existing session — archived sessions included — in
 * one query, newest link first. The dashboard's tickets view reads this rather
 * than its on-screen session list, so it shows the whole history regardless of the
 * `z` toggle without building full session views for every archived session.
 * Tickets of deleted sessions are gone already (ON DELETE CASCADE).
 */
export function listAllSessionJiraTickets(): JiraTicketWithSessionRow[] {
  return getDb()
    .prepare(
      `SELECT t.*, s.title AS session_title, s.status AS session_status, s.created_at AS session_created_at
         FROM session_jira_tickets t
         JOIN sessions s ON s.id = t.session_id
        ORDER BY t.created_at DESC, t.key ASC`,
    )
    .all() as JiraTicketWithSessionRow[];
}

/** Stops tracking a ticket on a session. Local only — Jira is never touched.
 * Returns whether a row was actually removed. */
export function unlinkSessionJiraTicket(sessionId: string, key: string): boolean {
  const res = getDb()
    .prepare(`DELETE FROM session_jira_tickets WHERE session_id = ? AND key = ?`)
    .run(sessionId, key);
  return res.changes > 0;
}

export function upsertSessionDocument(input: {
  id?: string;
  sessionId: string;
  kind: SessionDocumentKind;
  source: string;
  title?: string | null;
  mime?: string | null;
  sizeBytes?: number | null;
  localRef?: string | null;
  addedBy: SessionDocumentAddedBy;
}): SessionDocumentRow {
  const db = getDb();
  const now = nowIso();
  db.prepare(
    `INSERT INTO session_documents
       (id, session_id, kind, source, title, mime, size_bytes, local_ref, added_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (session_id, source) DO UPDATE SET
       title      = COALESCE(excluded.title, title),
       updated_at = CASE WHEN excluded.title IS NOT NULL AND excluded.title IS NOT title THEN excluded.updated_at ELSE updated_at END`,
  ).run(
    input.id ?? shortId("doc"),
    input.sessionId,
    input.kind,
    input.source,
    input.title ?? null,
    input.mime ?? null,
    input.sizeBytes ?? null,
    input.localRef ?? null,
    input.addedBy,
    now,
    now,
  );
  return db
    .prepare(`SELECT * FROM session_documents WHERE session_id = ? AND source = ?`)
    .get(input.sessionId, input.source) as SessionDocumentRow;
}

export function getSessionDocument(id: string): SessionDocumentRow | null {
  return (getDb().prepare(`SELECT * FROM session_documents WHERE id = ?`).get(id) as SessionDocumentRow | null) ?? null;
}

export function findSessionDocumentBySource(sessionId: string, source: string): SessionDocumentRow | null {
  return (getDb()
    .prepare(`SELECT * FROM session_documents WHERE session_id = ? AND source = ?`)
    .get(sessionId, source) as SessionDocumentRow | null) ?? null;
}

export function listSessionDocuments(sessionId: string): SessionDocumentRow[] {
  return getDb()
    .prepare(`SELECT * FROM session_documents WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`)
    .all(sessionId) as SessionDocumentRow[];
}

export function removeSessionDocument(id: string): boolean {
  return getDb().prepare(`DELETE FROM session_documents WHERE id = ?`).run(id).changes > 0;
}

export function listUnannouncedSessionDocuments(sessionId: string): SessionDocumentRow[] {
  return getDb()
    .prepare(`SELECT * FROM session_documents WHERE session_id = ? AND announced_at IS NULL ORDER BY created_at ASC, rowid ASC`)
    .all(sessionId) as SessionDocumentRow[];
}

export function markSessionDocumentsAnnounced(ids: readonly string[], at: string = nowIso()): void {
  if (!ids.length) return;
  getDb()
    .prepare(`UPDATE session_documents SET announced_at = ? WHERE announced_at IS NULL AND id IN (SELECT value FROM json_each(?))`)
    .run(at, JSON.stringify(ids));
}

export type InsightMetric = "sessions" | "agents" | "prFix" | "prs" | "merged" | "tickets" | "done" | "cost" | "tokens" | "opsCost";
export interface InsightEvent {
  model: string | null;
  at: string;
  repo: string | null;
  metric: InsightMetric;
  value: number;
}

/** One grouped read over all history, including archived sessions. Group before
 * crossing into JS; no session fan-out or large prompt/artifact columns needed. */
export function readInsightEvents(db: Database = getDb()): InsightEvent[] {
  return db.query(`
    SELECT at, repo, model, metric, SUM(value) AS value FROM (
      SELECT created_at AS at, NULL AS repo, supervisor_model AS model, 'sessions' AS metric, 1 AS value FROM sessions
      UNION ALL SELECT created_at, NULL, supervisor_model, 'cost', cost FROM sessions WHERE cost != 0
      UNION ALL SELECT created_at, NULL, supervisor_model, 'tokens', tokens_input + tokens_output + cache_read + cache_write
        FROM sessions WHERE tokens_input + tokens_output + cache_read + cache_write != 0
      UNION ALL SELECT created_at, project_name, model, 'agents', 1 FROM agents
      UNION ALL SELECT r.created_at, a.project_name, a.model, 'prFix', 1
        FROM pr_fix_runs r JOIN agents a ON a.id = r.agent_id
      UNION ALL SELECT created_at, project_name, model, 'cost', cost FROM agents WHERE cost != 0
      UNION ALL SELECT created_at, project_name, model, 'tokens', tokens_input + tokens_output + cache_read + cache_write
        FROM agents WHERE tokens_input + tokens_output + cache_read + cache_write != 0
      UNION ALL SELECT created_at, project_name, NULL, 'prs', 1 FROM session_prs
      UNION ALL SELECT COALESCE(merged_at, updated_at), project_name, NULL, 'merged', 1
        FROM session_prs WHERE LOWER(state) = 'merged'
      UNION ALL SELECT created_at, NULL, NULL, 'tickets', 1 FROM session_jira_tickets
      UNION ALL SELECT updated_at, NULL, NULL, 'done', 1 FROM session_jira_tickets WHERE status_category = 'done'
      UNION ALL SELECT created_at, NULL, NULL, 'opsCost', cost FROM operational_runs WHERE cost != 0
    ) GROUP BY at, repo, model, metric
  `).all() as InsightEvent[];
}

/** Versions are stamped by the process that loaded the code, never its launcher. */
export function setSupervisorConfigVersion(id: string, version: string): void {
  getDb().prepare(`UPDATE sessions SET supervisor_config_version = ? WHERE id = ?`).run(version, id);
}
export function setPrWatchConfigVersion(id: string, version: string): void {
  getDb().prepare(`UPDATE sessions SET pr_watch_config_version = ? WHERE id = ?`).run(version, id);
}

export function setSupervisorCodeVersion(id: string, version: string): void {
  getDb().prepare(`UPDATE sessions SET supervisor_code_version = ? WHERE id = ?`).run(version, id);
}
export function setPrWatchCodeVersion(id: string, version: string): void {
  getDb().prepare(`UPDATE sessions SET pr_watch_code_version = ? WHERE id = ?`).run(version, id);
}
export function setSupervisorTurnStartedAt(id: string, at: string | null): void {
  getDb().prepare(`UPDATE sessions SET supervisor_turn_started_at = ? WHERE id = ?`).run(at, id);
}

// ---------------------------------------------------------------------------
// Batched reads (dashboard)
// ---------------------------------------------------------------------------
//
// The dashboard snapshots every listed session each second; one query per table
// keeps that O(tables) rather than O(sessions × tables). Ids travel as ONE JSON
// parameter through `json_each`, so no list is too long for SQLite's bound-param
// limit. Ordering matches the per-session reads (rowid breaks created_at ties), and
// sessions with no rows are simply absent from the map.

const IN_IDS = `IN (SELECT value FROM json_each(?))`;

function groupBySession<T extends { session_id: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(row.session_id);
    if (list) list.push(row);
    else out.set(row.session_id, [row]);
  }
  return out;
}

/** `listAgents` for many sessions at once. */
export function listAgentsBySession(sessionIds: readonly string[]): Map<string, AgentRow[]> {
  return groupBySession(getDb()
    .prepare(`SELECT * FROM agents WHERE session_id ${IN_IDS} ORDER BY created_at ASC, rowid ASC`)
    .all(JSON.stringify(sessionIds)) as AgentRow[]);
}

/** `listSessionPrs` for many sessions at once. */
export function listSessionPrsBySession(sessionIds: readonly string[]): Map<string, SessionPrRow[]> {
  return groupBySession(getDb()
    .prepare(`SELECT * FROM session_prs WHERE session_id ${IN_IDS} ORDER BY created_at ASC, rowid ASC`)
    .all(JSON.stringify(sessionIds)) as SessionPrRow[]);
}

/** `listSessionJiraTickets` for many sessions at once. */
export function listSessionJiraTicketsBySession(sessionIds: readonly string[]): Map<string, SessionJiraTicketRow[]> {
  return groupBySession(getDb()
    .prepare(`SELECT * FROM session_jira_tickets WHERE session_id ${IN_IDS} ORDER BY created_at ASC, key ASC, rowid ASC`)
    .all(JSON.stringify(sessionIds)) as SessionJiraTicketRow[]);
}

/** `listSessionDocuments` for many sessions at once. */
export function listSessionDocumentsBySession(sessionIds: readonly string[]): Map<string, SessionDocumentRow[]> {
  return groupBySession(getDb()
    .prepare(`SELECT * FROM session_documents WHERE session_id ${IN_IDS} ORDER BY created_at ASC, rowid ASC`)
    .all(JSON.stringify(sessionIds)) as SessionDocumentRow[]);
}

/** `listPendingAmendments` for many sessions at once. */
export function listPendingAmendmentsBySession(sessionIds: readonly string[]): Map<string, AmendmentRow[]> {
  return groupBySession(getDb()
    .prepare(`SELECT * FROM amendments WHERE session_id ${IN_IDS} AND status = 'pending' ORDER BY created_at ASC, rowid ASC`)
    .all(JSON.stringify(sessionIds)) as AmendmentRow[]);
}

/** The agents half of `sessionTotalCost`, per session; absent means 0. */
export function agentCostBySession(sessionIds: readonly string[]): Map<string, number> {
  const rows = getDb()
    .prepare(`SELECT session_id, COALESCE(SUM(cost), 0) AS c FROM agents WHERE session_id ${IN_IDS} GROUP BY session_id`)
    .all(JSON.stringify(sessionIds)) as { session_id: string; c: number }[];
  return new Map(rows.map((r) => [r.session_id, r.c ?? 0]));
}

/** `countOpenPrFeedback` for every PR of these sessions, keyed by session PR id;
 * absent means 0. */
export function countOpenPrFeedbackByPr(sessionIds: readonly string[]): Map<string, number> {
  const rows = getDb()
    .prepare(`
      SELECT f.session_pr_id AS id, COUNT(*) AS n FROM pr_feedback f
      JOIN session_prs p ON p.id = f.session_pr_id
      WHERE p.session_id ${IN_IDS} AND f.handled_at IS NULL
      GROUP BY f.session_pr_id`)
    .all(JSON.stringify(sessionIds)) as { id: string; n: number }[];
  return new Map(rows.map((r) => [r.id, r.n]));
}

export type DependencyStatus = "waiting_merge" | "waiting_release" | "bump_queued" | "bumped" | "abandoned" | "timed_out" | "failed";
export interface PrDependencyRow {
  id: string; session_id: string; downstream_pr_id: string; upstream_pr_id: string;
  ecosystem: string; package: string; status: DependencyStatus; merge_sha: string | null;
  merged_at: string | null; release_tag: string | null; released_version: string | null;
  feedback_id: string | null; created_at: string; updated_at: string; detail: string | null;
}
export function insertPrDependency(sessionId: string, downstream: string, upstream: string, ecosystem: string, pkg: string): void {
  const now = nowIso();
  getDb().prepare(`INSERT OR IGNORE INTO pr_dependencies (id, session_id, downstream_pr_id, upstream_pr_id, ecosystem, package, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(shortId("dep"), sessionId, downstream, upstream, ecosystem, pkg, now, now);
}
export function listPrDependencies(sessionId: string): PrDependencyRow[] {
  return getDb().prepare(`SELECT * FROM pr_dependencies WHERE session_id = ? ORDER BY created_at`).all(sessionId) as PrDependencyRow[];
}
export function updatePrDependency(id: string, values: Partial<Pick<PrDependencyRow, "status" | "merge_sha" | "merged_at" | "release_tag" | "released_version" | "feedback_id" | "detail">>): void {
  const entries = Object.entries(values); if (!entries.length) return;
  getDb().prepare(`UPDATE pr_dependencies SET ${entries.map(([k]) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...entries.map(([,v]) => v), nowIso(), id);
}
export function resetPrDependency(id: string): void {
  getDb().prepare(`UPDATE pr_dependencies SET status = 'waiting_merge', merge_sha = NULL, merged_at = NULL, release_tag = NULL,
    released_version = NULL, feedback_id = NULL, detail = NULL, updated_at = ? WHERE id = ?`).run(nowIso(), id);
}
export function hasUnresolvedDependencies(sessionId: string): boolean {
  return listPrDependencies(sessionId).some(d => ["waiting_merge", "waiting_release", "bump_queued"].includes(d.status));
}

export interface BootLink {
  lock: string; session_id: string; agent_id: string | null; project_name: string;
  worktree_path: string | null; pid: number | null; worker_pids: string | null; plan_path: string | null; log_path: string | null;
  status: string; error: string | null; started_at: string | null; updated_at: string | null;
}
export function getBootLink(lock: string): BootLink | null {
  return getDb().query("SELECT * FROM boot_links WHERE lock = ?").get(lock) as BootLink | null;
}
export function listBootLinks(sessionId: string): BootLink[] {
  return getDb().query("SELECT * FROM boot_links WHERE session_id = ? ORDER BY project_name").all(sessionId) as BootLink[];
}
export function listBootLinksBySession(ids: readonly string[]): Map<string, BootLink[]> {
  const result = new Map<string, BootLink[]>();
  if (!ids.length) return result;
  const rows = getDb().query(`SELECT * FROM boot_links WHERE session_id IN (${ids.map(() => "?").join(",")}) ORDER BY project_name`).all(...ids) as BootLink[];
  for (const row of rows) result.set(row.session_id, [...(result.get(row.session_id) ?? []), row]);
  return result;
}
export function deleteBootLink(lock: string): void { getDb().query("DELETE FROM boot_links WHERE lock = ?").run(lock); }
export function putBootLink(row: BootLink): void {
  const result = getDb().query(`INSERT INTO boot_links (lock, session_id, agent_id, project_name, worktree_path, pid, worker_pids, plan_path, log_path, status, error, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(lock) DO UPDATE SET agent_id=excluded.agent_id, worktree_path=excluded.worktree_path, pid=excluded.pid, worker_pids=excluded.worker_pids, plan_path=excluded.plan_path, log_path=excluded.log_path, status=excluded.status, error=excluded.error, started_at=excluded.started_at, updated_at=excluded.updated_at
    WHERE boot_links.session_id=excluded.session_id AND boot_links.project_name=excluded.project_name`)
    .run(row.lock, row.session_id, row.agent_id, row.project_name, row.worktree_path, row.pid, row.worker_pids, row.plan_path, row.log_path, row.status, row.error, row.started_at, row.updated_at);
  if (!result.changes) throw new Error(`Boot lock ${row.lock} was claimed by another session.`);
}

/** Read all visible boot badges in the dashboard's existing snapshot tick. */
export function listBootProjectsBySession(ids: readonly string[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (!ids.length) return result;
  const rows = getDb().query(`SELECT session_id, project_name FROM boot_links WHERE status IN ('running', 'booted') AND session_id IN (${ids.map(() => "?").join(",")}) ORDER BY project_name`).all(...ids) as { session_id: string; project_name: string }[];
  for (const row of rows) result.set(row.session_id, [...(result.get(row.session_id) ?? []), row.project_name]);
  return result;
}

/** Reserve ownership with a short immediate transaction. The primary key and the
 * write lock make the check and replacement atomic across Tack processes. */
export function claimBootLink(row: BootLink, steal: boolean): { claimed: true; previous: BootLink | null } | { claimed: false; holder: string } {
  const db = getDb();
  return db.transaction(() => {
    const previous = db.query("SELECT * FROM boot_links WHERE lock = ?").get(row.lock) as BootLink | null;
    // A crashed launcher cannot keep a booting claim forever; active claims get
    // fifteen minutes before another session may recover them without --steal.
    const stale = previous?.status === "booting" && !!previous.updated_at && Date.parse(previous.updated_at) < Date.now() - 15 * 60_000;
    if (previous && previous.session_id !== row.session_id && !steal && !stale)
      return { claimed: false as const, holder: previous.session_id };
    db.query(`INSERT INTO boot_links (lock, session_id, agent_id, project_name, worktree_path, pid, worker_pids, plan_path, log_path, status, error, started_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(lock) DO UPDATE SET session_id=excluded.session_id, agent_id=excluded.agent_id, project_name=excluded.project_name, worktree_path=excluded.worktree_path, pid=excluded.pid, worker_pids=excluded.worker_pids, plan_path=excluded.plan_path, log_path=excluded.log_path, status=excluded.status, error=excluded.error, started_at=excluded.started_at, updated_at=excluded.updated_at`)
      .run(row.lock, row.session_id, row.agent_id, row.project_name, row.worktree_path, row.pid, row.worker_pids, row.plan_path, row.log_path, row.status, row.error, row.started_at, row.updated_at);
    return { claimed: true as const, previous };
  }).immediate();
}

/** The unique plan path also identifies an attempt, protecting same-session reboots. */
export function finalizeBootLink(row: BootLink): boolean {
  return getDb().query(`UPDATE boot_links SET pid = ?, worker_pids = ?, status = ?, error = ?, updated_at = ?
    WHERE lock = ? AND session_id = ? AND plan_path = ? AND status = 'booting'`)
    .run(row.pid, row.worker_pids, row.status, row.error, row.updated_at, row.lock, row.session_id, row.plan_path).changes > 0;
}
export function deleteOwnedBootLink(row: BootLink): boolean {
  return getDb().query(`DELETE FROM boot_links WHERE lock = ? AND session_id = ? AND plan_path IS ?`)
    .run(row.lock, row.session_id, row.plan_path).changes > 0;
}

export function claimJiraCheck(sessionId: string, now = new Date()): boolean {
  const stale = new Date(now.getTime() - 15 * 60_000).toISOString();
  return getDb().prepare(`UPDATE sessions SET jira_check_claimed_at = ? WHERE id = ? AND (jira_check_claimed_at IS NULL OR jira_check_claimed_at < ?)`).run(now.toISOString(), sessionId, stale).changes > 0;
}

export function releaseJiraCheck(sessionId: string, claimedAt: string): void {
  getDb().prepare(`UPDATE sessions SET jira_check_claimed_at = NULL WHERE id = ? AND jira_check_claimed_at = ?`).run(sessionId, claimedAt);
}

export function setJiraStartResult(sessionId: string, key: string, result: string, reason: string): void {
  getDb().prepare(`UPDATE session_jira_tickets SET start_result = ?, start_reason = ?, start_at = ? WHERE session_id = ? AND key = ?`).run(result, reason.slice(0, 500), nowIso(), sessionId, key);
}

export function setJiraCheckResult(sessionId: string, key: string, result: string, reason: string, ref: string | null, marker: string | null): void {
  getDb().prepare(`UPDATE session_jira_tickets SET check_name = 'completion', check_at = ?, check_result = ?, check_reason = ?, check_ref = ?, check_marker = ? WHERE session_id = ? AND key = ?`).run(nowIso(), result, reason.slice(0, 500), ref, marker, sessionId, key);
}

// ---------------------------------------------------------------------------
// Operational cost: LLM spend running Tack itself, never added to session cost.
// ---------------------------------------------------------------------------

export type OperationalKind = "title" | "inbox_summary" | "project_summary" | "jira_check" | "projection" | "publish" | "ops";
export interface OperationalUsage { input: number; output: number; cacheRead: number; cacheWrite: number }

export function recordOperationalRun(run: {
  kind: OperationalKind;
  sessionId?: string | null;
  model?: string | null;
  usage?: OperationalUsage | null;
  usd: number;
  source?: CostSource | null;
  ok: boolean;
}, db: Database = getDb()): string {
  const id = shortId("opr");
  const now = nowIso();
  const u = run.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  db.prepare(
    `INSERT INTO operational_runs (id, kind, session_id, ref, model, cost, cost_source, tokens_input, tokens_output, cache_read, cache_write, ok, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, run.kind, run.sessionId ?? null, run.model ?? null, run.usd, run.source ?? null, u.input, u.output, u.cacheRead, u.cacheWrite, run.ok ? 1 : 0, now, now);
  return id;
}

/** Interactive conversations report cumulative figures, so each recovery overwrites
 * the one row for (kind, ref) instead of adding to it. */
export function upsertOperationalConversation(
  kind: OperationalKind,
  ref: string,
  model: string | null,
  usage: OperationalUsage,
  usd: number,
  source: CostSource | null,
  db: Database = getDb(),
): void {
  const now = nowIso();
  db.prepare(
    `INSERT INTO operational_runs (id, kind, session_id, ref, model, cost, cost_source, tokens_input, tokens_output, cache_read, cache_write, ok, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (kind, ref) WHERE ref IS NOT NULL DO UPDATE SET
       model = excluded.model, cost = excluded.cost, cost_source = excluded.cost_source,
       tokens_input = excluded.tokens_input, tokens_output = excluded.tokens_output,
       cache_read = excluded.cache_read, cache_write = excluded.cache_write, updated_at = excluded.updated_at`,
  ).run(shortId("opr"), kind, ref, model, usd, source, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, now, now);
}

export interface OperationalKindSummary { kind: string; runs: number; tokens: number; cost: number }
export interface OperationalCostSummary { total: number; tokens: number; runs: number; byKind: OperationalKindSummary[] }

export function operationalCostSummary(sinceIso?: string, db: Database = getDb()): OperationalCostSummary {
  const byKind = db.query(
    `SELECT CASE kind WHEN 'readme' THEN 'projection' ELSE kind END AS kind, COUNT(*) AS runs, COALESCE(SUM(tokens_input + tokens_output + cache_read + cache_write), 0) AS tokens, COALESCE(SUM(cost), 0) AS cost
     FROM operational_runs WHERE created_at >= ? GROUP BY 1 ORDER BY cost DESC, 1`,
  ).all(sinceIso ?? "") as OperationalKindSummary[];
  return {
    total: byKind.reduce((n, k) => n + k.cost, 0),
    tokens: byKind.reduce((n, k) => n + k.tokens, 0),
    runs: byKind.reduce((n, k) => n + k.runs, 0),
    byKind,
  };
}

export interface SessionWorkCost { total: number; supervisor: number; agents: number; connectors: number }

/** Session work (supervisor + agents) by row creation time, for comparison with operational cost. */
export function sessionWorkCost(sinceIso?: string, db: Database = getDb()): SessionWorkCost {
  const since = sinceIso ?? "";
  const supervisor = (db.query(`SELECT COALESCE(SUM(cost), 0) AS c FROM sessions WHERE created_at >= ?`).get(since) as { c: number }).c;
  const agents = (db.query(`SELECT COALESCE(SUM(cost), 0) AS c FROM agents WHERE created_at >= ?`).get(since) as { c: number }).c;
  const connectors = (db.query(`SELECT COALESCE(SUM(cost), 0) AS c FROM connector_runs WHERE created_at >= ?`).get(since) as { c: number }).c;
  return { total: supervisor + agents + connectors, supervisor, agents, connectors };
}


export interface ConnectorRunRow {
  id: string; session_id: string; connector: string; mode: "read" | "write";
  status: "running" | "done" | "failed"; model: string | null; runtime: string | null;
  task_ref: string | null; output_ref: string | null; transcript_ref: string | null;
  cost: number; cost_source: string | null; tokens_input: number; tokens_output: number;
  cache_read: number; cache_write: number; error: string | null;
  created_at: string; updated_at: string; finished_at: string | null;
}
export function insertConnectorRun(row: { id: string; sessionId: string; connector: string; mode: string; model: string; taskRef: string; transcriptRef: string }): void {
  const now = nowIso();
  getDb().query(`INSERT INTO connector_runs (id, session_id, connector, mode, status, model, runtime, task_ref, transcript_ref, created_at, updated_at) VALUES (?, ?, ?, ?, 'running', ?, 'claude', ?, ?, ?, ?)`).run(row.id, row.sessionId, row.connector, row.mode, row.model, row.taskRef, row.transcriptRef, now, now);
}
export function finishConnectorRun(id: string, row: { status: "done" | "failed"; outputRef: string; cost: number; costSource: string | null; input: number; output: number; cacheRead: number; cacheWrite: number; error?: string }): void {
  const now = nowIso();
  getDb().query(`UPDATE connector_runs SET status=?, output_ref=?, cost=?, cost_source=?, tokens_input=?, tokens_output=?, cache_read=?, cache_write=?, error=?, updated_at=?, finished_at=? WHERE id=?`).run(row.status, row.outputRef, row.cost, row.costSource, row.input, row.output, row.cacheRead, row.cacheWrite, row.error ?? null, now, now, id);
}
export function listConnectorRuns(sessionId: string): ConnectorRunRow[] {
  return getDb().query(`SELECT * FROM connector_runs WHERE session_id=? ORDER BY created_at`).all(sessionId) as ConnectorRunRow[];
}
export function listConnectorRunsBySession(ids: readonly string[]): Map<string, ConnectorRunRow[]> {
  return groupBySession(getDb().prepare(`SELECT * FROM connector_runs WHERE session_id ${IN_IDS} ORDER BY created_at, rowid`).all(JSON.stringify(ids)) as ConnectorRunRow[]);
}
export function connectorCostBySession(ids: readonly string[]): Map<string, number> {
  const rows = getDb().prepare(`SELECT session_id, COALESCE(SUM(cost), 0) AS c FROM connector_runs WHERE session_id ${IN_IDS} GROUP BY session_id`).all(JSON.stringify(ids)) as { session_id: string; c: number }[];
  return new Map(rows.map(row => [row.session_id, row.c]));
}
export function setSessionPlanRef(id: string, ref: string): void { getDb().query(`UPDATE sessions SET plan_ref=? WHERE id=?`).run(ref, id); }
export function failInterruptedConnectorRuns(sessionId: string): void {
  const now = nowIso();
  getDb().query(`UPDATE connector_runs SET status='failed', error='interrupted', updated_at=?, finished_at=? WHERE session_id=? AND status='running'`).run(now, now, sessionId);
}

export type TodoReason = "manual" | "session_prs_merged" | "session_archived" | "session_deleted";
export interface TodoRow {
  id: string; title: string; body_ref: string; position: number; session_id: string | null;
  promoted_at: string | null; completed_at: string | null; completed_reason: TodoReason | null;
  created_at: string; updated_at: string;
}
export function getTodo(id: string): TodoRow | null {
  return getDb().query("SELECT * FROM todos WHERE id = ?").get(id) as TodoRow | null;
}
export function listTodos(options: { includeDone?: boolean } = {}): TodoRow[] {
  return getDb().query(options.includeDone
    ? "SELECT * FROM todos ORDER BY completed_at IS NOT NULL, CASE WHEN completed_at IS NULL THEN position END, completed_at DESC"
    : "SELECT * FROM todos WHERE completed_at IS NULL ORDER BY position").all() as TodoRow[];
}
function renumberTodos(ids: string[]): void {
  const q = getDb().query("UPDATE todos SET position = ?, updated_at = ? WHERE id = ?");
  const now = nowIso(); ids.forEach((id, i) => q.run(i + 1, now, id));
}
export function createTodo(body: string): TodoRow {
  const title = body.split(/\r?\n/).map(s => s.trim()).find(Boolean)?.slice(0, 120);
  if (!title) throw new Error("To-do text cannot be empty");
  const id = shortId("td"), ref = writeTodoBody(id, body), now = nowIso(), db = getDb();
  db.transaction(() => {
    const ids = listTodos().map(t => t.id);
    db.query("INSERT INTO todos (id, title, body_ref, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, title, ref, ids.length + 1, now, now);
    renumberTodos([...ids, id]);
  })();
  return getTodo(id)!;
}
export function moveTodo(id: string, toPosition: number): TodoRow {
  const db = getDb();
  db.transaction(() => {
    const ids = listTodos().map(t => t.id), index = ids.indexOf(id);
    if (index < 0) throw new Error(`Unknown open to-do: ${id}`);
    if (!Number.isFinite(toPosition)) throw new Error("Position must be a number");
    ids.splice(index, 1); ids.splice(Math.max(0, Math.min(ids.length, Math.trunc(toPosition) - 1)), 0, id); renumberTodos(ids);
  })();
  return getTodo(id)!;
}
export function completeTodo(id: string, reason: TodoReason): TodoRow {
  const db = getDb();
  db.transaction(() => {
    const now = nowIso();
    if (!db.query("UPDATE todos SET completed_at = ?, completed_reason = ?, updated_at = ? WHERE id = ? AND completed_at IS NULL").run(now, reason, now, id).changes) throw new Error(`Unknown open to-do: ${id}`);
    renumberTodos(listTodos().map(t => t.id));
  })();
  return getTodo(id)!;
}
export function linkTodoSession(id: string, sessionId: string): TodoRow {
  const now = nowIso();
  if (!getDb().query("UPDATE todos SET session_id = ?, promoted_at = ?, updated_at = ? WHERE id = ? AND completed_at IS NULL AND session_id IS NULL").run(sessionId, now, now, id).changes) throw new Error(`To-do is already promoted or done: ${id}`);
  return getTodo(id)!;
}

// ---------------------------------------------------------------------------
// Session projections: a session's content published to third-party locations.
// ---------------------------------------------------------------------------

export interface ProjectionRow {
  id: string;
  session_id: string;
  connection: string;
  kind: PublisherKind;
  format: "html" | "markdown";
  title: string | null;
  source_ref: string | null;
  url: string | null;
  hand_edited: number;
  content_hash: string | null;
  error: string | null;
  generated_at: string | null;
  edited_at: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

type ProjectionFields = Omit<ProjectionRow, "id" | "session_id" | "created_at" | "updated_at">;

export function insertProjection(row: Pick<ProjectionRow, "id" | "session_id" | "connection" | "kind" | "format"> & Partial<ProjectionFields>): void {
  const now = nowIso();
  const full: Record<string, string | number | null> = { ...row, created_at: now, updated_at: now };
  const columns = Object.keys(full);
  getDb().prepare(`INSERT INTO session_projections (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((c) => full[c] ?? null));
}

export function updateProjection(id: string, patch: Partial<ProjectionFields>): void {
  const full: Record<string, string | number | null> = { ...patch, updated_at: nowIso() };
  const columns = Object.keys(full);
  getDb().prepare(`UPDATE session_projections SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...columns.map((c) => full[c] ?? null), id);
}

export function getProjection(id: string): ProjectionRow | null {
  return (getDb().prepare(`SELECT * FROM session_projections WHERE id = ?`).get(id) as ProjectionRow | null) ?? null;
}

export function listSessionProjections(sessionId: string): ProjectionRow[] {
  return getDb().prepare(`SELECT * FROM session_projections WHERE session_id = ? ORDER BY created_at, rowid`).all(sessionId) as ProjectionRow[];
}

export function listProjectionsBySession(ids: string[]): Map<string, ProjectionRow[]> {
  const by = new Map<string, ProjectionRow[]>();
  if (!ids.length) return by;
  const rows = getDb().prepare(`SELECT * FROM session_projections WHERE session_id IN (${ids.map(() => "?").join(", ")}) ORDER BY created_at, rowid`).all(...ids) as ProjectionRow[];
  for (const row of rows) by.set(row.session_id, [...(by.get(row.session_id) ?? []), row]);
  return by;
}

export function findSessionProjectionByUrl(sessionId: string, url: string): ProjectionRow | null {
  return (getDb().prepare(`SELECT * FROM session_projections WHERE session_id = ? AND url = ?`).get(sessionId, url) as ProjectionRow | null) ?? null;
}

export function deleteProjection(id: string): void {
  getDb().prepare(`DELETE FROM session_projections WHERE id = ?`).run(id);
}

// ---------------------------------------------------------------------------
// Remote mirror: a read-only cache of other hosts, keyed by (origin_host, id)
// ---------------------------------------------------------------------------

export interface RemoteHostRow {
  name: string;
  status: "connecting" | "ok" | "version-mismatch" | "unreachable";
  /** Last successful sync; kept while the host is down. */
  last_seen_at: string | null;
  sync_error: string | null;
  tack_version: string | null;
  protocol_version: number | null;
  remote_host_name: string | null;
  remote_tack_home: string | null;
  updated_at: string;
}

interface MirrorOrigin {
  origin_host: string;
  mirror: 1;
}

export type MirrorSessionRow = MirrorOrigin & Omit<RemoteSession, "live" | "working"> & {
  live: number;
  working: number;
  last_seen_at: string;
  sync_error: string | null;
  /** Set when a successful sync no longer lists the session. Rows are never deleted. */
  orphaned_at: string | null;
  children_version: string | null;
};
export type MirrorAgentRow = MirrorOrigin & RemoteAgent & { session_id: string };
export type MirrorPrRow = MirrorOrigin & RemotePr & { session_id: string };

export function saveRemoteHost(input: {
  name: string;
  status: RemoteHostRow["status"];
  error: string | null;
  info: ServerInfo | null;
  seenAt: string | null;
}): void {
  getDb().prepare(
    `INSERT INTO remote_hosts (name, status, last_seen_at, sync_error, tack_version, protocol_version, remote_host_name, remote_tack_home, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET status = excluded.status, sync_error = excluded.sync_error,
       last_seen_at = COALESCE(excluded.last_seen_at, last_seen_at),
       tack_version = COALESCE(excluded.tack_version, tack_version),
       protocol_version = COALESCE(excluded.protocol_version, protocol_version),
       remote_host_name = COALESCE(excluded.remote_host_name, remote_host_name),
       remote_tack_home = COALESCE(excluded.remote_tack_home, remote_tack_home),
       updated_at = excluded.updated_at`,
  ).run(input.name, input.status, input.seenAt, input.error, input.info?.tackVersion ?? null,
    input.info?.protocolVersion ?? null, input.info?.hostName ?? null, input.info?.tackHome ?? null, nowIso());
}

export function listRemoteHosts(): RemoteHostRow[] {
  return getDb().prepare(`SELECT * FROM remote_hosts ORDER BY name`).all() as RemoteHostRow[];
}

/** `children` null keeps the mirrored agents and PRs as they are. */
export function upsertMirrorSession(
  host: string,
  s: RemoteSession,
  children: { agents: RemoteAgent[]; prs: RemotePr[] } | null,
  seenAt: string,
  error: string | null = null,
): void {
  const db = getDb();
  const insert = (table: string, row: Record<string, string | number | null>) => {
    const columns = Object.keys(row);
    db.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
      .run(...Object.values(row));
  };
  db.transaction(() => {
    db.prepare(
      `INSERT INTO mirror_sessions (origin_host, id, title, status, runtime, supervisor_model, cost, live, working,
         awaiting_reason, created_at, updated_at, archived_at, last_seen_at, sync_error, orphaned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (origin_host, id) DO UPDATE SET title = excluded.title, status = excluded.status,
         runtime = excluded.runtime, supervisor_model = excluded.supervisor_model, cost = excluded.cost,
         live = excluded.live, working = excluded.working, awaiting_reason = excluded.awaiting_reason,
         created_at = excluded.created_at, updated_at = excluded.updated_at, archived_at = excluded.archived_at,
         last_seen_at = excluded.last_seen_at, sync_error = excluded.sync_error, orphaned_at = NULL`,
    ).run(host, s.id, s.title, s.status, s.runtime, s.supervisor_model, s.cost, s.live ? 1 : 0, s.working ? 1 : 0,
      s.awaiting_reason, s.created_at, s.updated_at, s.archived_at, seenAt, error);
    if (!children) return;
    const key = { origin_host: host, session_id: s.id };
    db.prepare(`DELETE FROM mirror_agents WHERE origin_host = ? AND session_id = ?`).run(host, s.id);
    db.prepare(`DELETE FROM mirror_prs WHERE origin_host = ? AND session_id = ?`).run(host, s.id);
    for (const agent of children.agents) insert("mirror_agents", { ...agent, ...key });
    for (const pr of children.prs) insert("mirror_prs", { ...pr, ...key });
    db.prepare(`UPDATE mirror_sessions SET children_version = ? WHERE origin_host = ? AND id = ?`).run(s.updated_at, host, s.id);
  })();
}

export function markMirrorOrphans(host: string, presentIds: string[], at: string): void {
  getDb().prepare(
    `UPDATE mirror_sessions SET orphaned_at = ?, live = 0, working = 0, sync_error = NULL
     WHERE origin_host = ? AND orphaned_at IS NULL AND id NOT IN (SELECT value FROM json_each(?))`,
  ).run(at, host, JSON.stringify(presentIds));
}

export function markMirrorHostError(host: string, error: string | null): void {
  getDb().prepare(`UPDATE mirror_sessions SET sync_error = ? WHERE origin_host = ?`).run(error, host);
}

export function listMirrorSessions(): MirrorSessionRow[] {
  return getDb().prepare(`SELECT * FROM mirror_sessions ORDER BY created_at DESC, origin_host`).all() as MirrorSessionRow[];
}

export function listMirrorAgents(host: string, sessionId: string): MirrorAgentRow[] {
  return getDb().prepare(`SELECT * FROM mirror_agents WHERE origin_host = ? AND session_id = ? ORDER BY created_at`)
    .all(host, sessionId) as MirrorAgentRow[];
}

export function listMirrorPrs(host: string, sessionId: string): MirrorPrRow[] {
  return getDb().prepare(`SELECT * FROM mirror_prs WHERE origin_host = ? AND session_id = ? ORDER BY created_at`)
    .all(host, sessionId) as MirrorPrRow[];
}

export interface RunFlagRow {
  id: string;
  session_id: string;
  agent_id: string;
  reason: string;
  severity: string;
  status: "pending" | "approved" | "rejected" | "dismissed";
  /** Short transcript excerpt of the flagged run's recent events, for the inbox. */
  excerpt_ref: string | null;
  created_at: string;
  resolved_at: string | null;
}

/** `agent_id` is the literal "supervisor" when the monitor flags the supervisor. */
export const SUPERVISOR_FLAG_TARGET = "supervisor";

export function createRunFlag(input: { sessionId: string; agentId: string; reason: string; severity: string; excerptRef?: string | null }): RunFlagRow {
  const id = shortId("flag");
  const db = getDb();
  db.prepare(`INSERT INTO run_flags (id, session_id, agent_id, reason, severity, excerpt_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, input.sessionId, input.agentId, input.reason, input.severity, input.excerptRef ?? null, nowIso());
  return db.prepare(`SELECT * FROM run_flags WHERE id = ?`).get(id) as RunFlagRow;
}

export function setRunFlagExcerpt(id: string, ref: string): void {
  getDb().prepare(`UPDATE run_flags SET excerpt_ref = ? WHERE id = ?`).run(ref, id);
}

export function getRunFlag(id: string): RunFlagRow | null {
  return (getDb().prepare(`SELECT * FROM run_flags WHERE id = ?`).get(id) as RunFlagRow | null) ?? null;
}

export function listPendingRunFlagsBySession(sessionIds: readonly string[]): Map<string, RunFlagRow[]> {
  const out = new Map<string, RunFlagRow[]>();
  if (!sessionIds.length) return out;
  const rows = getDb().prepare(`SELECT * FROM run_flags WHERE status = 'pending' AND session_id IN (${sessionIds.map(() => "?").join(", ")}) ORDER BY created_at, rowid`)
    .all(...sessionIds) as RunFlagRow[];
  for (const row of rows) out.set(row.session_id, [...(out.get(row.session_id) ?? []), row]);
  return out;
}

export function listPendingRunFlags(sessionId: string): RunFlagRow[] {
  return getDb().prepare(`SELECT * FROM run_flags WHERE session_id = ? AND status = 'pending' ORDER BY created_at, rowid`)
    .all(sessionId) as RunFlagRow[];
}

export function resolveRunFlag(id: string, status: "approved" | "rejected" | "dismissed"): boolean {
  return getDb().prepare(`UPDATE run_flags SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`)
    .run(status, nowIso(), id).changes > 0;
}
