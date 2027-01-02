import type { Project, TackConfig } from "../config/schema";
import {
  getSession, listSessionPrs, setSessionPrBodyRef, upsertSessionPr, type AgentRow, type SessionPrRow, type SessionRow,
} from "../db";
import { writeSessionPrBody } from "../artifacts/store";
import { triggerJiraWatch } from "../jirawatch/watch";
import { isWatchablePr, prFixBusy, prFixCapReached, spawnPrFixAgent, spawnPrWatcher } from "../prwatch/watch";
import { refreshSessionSummary } from "./summary";

export interface OpenedPr {
  url: string;
  number: number | null;
  headBranch: string;
  title: string;
  body: string;
  draft: boolean;
  baseSync?: { status: string; base?: string | null };
}

export type AppliedBaseSync = NonNullable<OpenedPr["baseSync"]> & { prFixAgentId?: string; prFixSkipped?: string; [key: string]: unknown };

/** What Tack records once a session PR exists, however it was opened: the row, its body, the session summary, the Jira nudge, a base-conflict fixer and the PR watcher. Shared by `open_pr` and the runner's `pr_result`. */
export async function applyOpenedPr(input: { config: TackConfig; session: SessionRow; agent: AgentRow; project: Project; pr: OpenedPr; baseSync?: AppliedBaseSync; beforeSummary?: (row: SessionPrRow | undefined) => void }): Promise<{ baseSync: AppliedBaseSync | undefined }> {
  const { config, session, agent, project, pr } = input;
  const sessionId = session.id;
  upsertSessionPr({
    sessionId, url: pr.url, agentId: agent.id, projectName: agent.project_name, number: pr.number, title: pr.title,
    state: pr.draft ? "draft" : "open", headBranch: pr.headBranch,
  });
  try { triggerJiraWatch(sessionId, config); } catch {}
  input.beforeSummary?.(listSessionPrs(sessionId).find((r) => r.url === pr.url));
  // Keep the PR description and (re)write the session summary so it covers every
  // PR so far — the record `search_past_sessions` / `read_past_session` serve to
  // later sessions. Best-effort: the PR is already open, so this must never turn
  // it into a tool error.
  try {
    const row = listSessionPrs(sessionId).find((r) => r.url === pr.url);
    if (row) setSessionPrBodyRef(row.id, writeSessionPrBody(sessionId, row.id, pr.body));
    refreshSessionSummary(sessionId);
  } catch {
    /* the next open_pr rewrites it; readers compose one on the fly meanwhile */
  }
  const baseSync = input.baseSync ?? (pr.baseSync as AppliedBaseSync | undefined);
  // A known local conflict needn't wait for GitHub's mergeability calculation
  // or the next watcher tick. Share its guards so retries cannot double-spawn
  // or bypass the per-PR budget; once open, repair failures are best-effort.
  if (baseSync?.status === "conflict") {
    const prRow = listSessionPrs(sessionId).find((row) => row.url === pr.url);
    if (!getSession(sessionId)?.pr_fix_enabled) baseSync.prFixSkipped = "PR auto-fix is off for this session";
    else if (prRow && !prRow.pr_fix_enabled) baseSync.prFixSkipped = "PR auto-fix is off for this PR";
    else if (!config.prWatch.enabled) baseSync.prFixSkipped = "PR watch is disabled";
    else if (!session.plan_approved_at) baseSync.prFixSkipped = "Session plan is not approved";
    else if (!prRow || !isWatchablePr(prRow) || prRow.number === null || !prRow.head_branch)
      baseSync.prFixSkipped = "PR is not watchable or lacks its number/head branch";
    else if (prFixBusy(prRow.id)) baseSync.prFixSkipped = "A PR fix is already running or awaiting post-fix";
    else if (prFixCapReached(prRow.id, config).reached) baseSync.prFixSkipped = "PR fix daily cap reached";
    else {
      try {
        const { agent: fixer } = await spawnPrFixAgent(session, prRow, project, config, {
          origin: "auto", conflict: true, baseBranch: baseSync.base ?? null, title: pr.title,
        });
        baseSync.prFixAgentId = fixer.id;
      } catch (err) {
        baseSync.prFixSkipped = `Could not start PR fix: ${(err as Error).message}`;
      }
    }
  }
  // Start (or keep) the session's PR watcher so review feedback and merge
  // conflicts on this PR get picked up automatically. Best-effort.
  try {
    spawnPrWatcher(sessionId, config); // no-op when disabled or already running
  } catch {
    /* the dashboard's refresh will retry starting it */
  }
  return { baseSync };
}
