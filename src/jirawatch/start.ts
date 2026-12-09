import type { TackConfig } from "../config/schema";
import { setJiraStartResult, upsertSessionJiraTicket, type SessionJiraTicketRow, type SessionPrRow } from "../db";
import { startJiraIssue } from "../projects/jira";

export function startDue(ticket: SessionJiraTicketRow, _prs: SessionPrRow[], options: { config: TackConfig; dryRun?: boolean }): boolean {
  return options.config.jira?.watch.mode === "update" && options.config.jira.watch.start && !options.dryRun && ticket.status_category !== "done" && (!ticket.start_result || ticket.start_result === "error");
}

const startDeps = { start: startJiraIssue };

export async function runStart(config: TackConfig, sessionId: string, ticket: SessionJiraTicketRow, options: { deps?: typeof startDeps; signal?: AbortSignal } = {}): Promise<void> {
  if (options.signal?.aborted) return;
  try {
    const outcome = await (options.deps ?? startDeps).start(config, ticket.key);
    if (outcome.transitioned) upsertSessionJiraTicket({ sessionId, key: ticket.key, status: outcome.status, statusCategory: outcome.statusCategory });
    const result = outcome.transitioned || outcome.assignment === "assigned" ? "updated" : outcome.noTransition ? "no_transition" : "no_change";
    const status = outcome.transitioned ? `Moved to ${outcome.transitioned}` : outcome.noTransition ? "No In Progress transition available" : `Already ${outcome.status ?? "in current status"}`;
    const assignment = outcome.assignment === "assigned" ? "assigned to you" : outcome.assignment === "already_self" ? "already assigned to you" : "assigned to someone else, left as is";
    setJiraStartResult(sessionId, ticket.key, result, `${status}; ${assignment}`);
  } catch (err) {
    if (options.signal?.aborted) return;
    setJiraStartResult(sessionId, ticket.key, "error", err instanceof Error ? err.message : String(err));
  }
}
