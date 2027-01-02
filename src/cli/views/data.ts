import {
  agentCostBySession,
  connectorCostBySession, listConnectorRunsBySession,
  countOpenPrFeedbackByPr,
  countPrFixRunsBySessionPr,
  listAgentsBySession,
  listBootLinksBySession,
  listPendingAmendmentsBySession,
  listPendingRunFlagsBySession,
  listSessionJiraTicketsBySession,
  listSessionDocumentsBySession, listProjectionsBySession,
  listPrDependencies,
  listSessionPrsBySession,
  listSessions,
  type AgentRow,
  type AmendmentRow,
  type RunFlagRow,
  type SessionJiraTicketRow,
  type SessionDocumentRow, type ProjectionRow,
  type SessionPrRow,
  type SessionRow,
} from "../../db";
import { isPrFixAgent } from "../../db";
import type { TackConfig } from "../../config/schema";
import { sessionServersFromRows, type SessionServer } from "../../boot";
import { isAlive } from "../../process/self";
import { staleSessionIds } from "../../session/refresh";
import { tmuxListSessions } from "../../session/tmux";
import { boxWatchStatus, sessionActive, sessionLive, sessionNeedsInput, sessionUnread, sessionWorking, workingAgentCount } from "../liveness";

export interface View {
  session: SessionRow;
  agents: AgentRow[];
  /** `agents` as listed in the session tree and agents panel: one pr-fix line per PR. */
  shownAgents: AgentRow[];
  /** Total fix runs per session PR id, across all of that PR's fix records. */
  fixRuns: Record<string, number>;
  /** Total cost per session PR id, across that PR's fix records that reported a cost; absent when none has. */
  fixCosts: Record<string, number>;
  boots: string[];
  servers: SessionServer[];
  prs: SessionPrRow[];
  /** Jira tickets the supervisor linked to this session. */
  tickets: SessionJiraTicketRow[];
  documents: SessionDocumentRow[];
  projections: ProjectionRow[];
  cost: number;
  supervisorCost: number;
  connectorCost: number;
  /** Supervisor cost > 0 or any agent has a cost_source; until then `cost` is just column defaults. */
  costReported: boolean;
  live: boolean;
  active: boolean;
  working: boolean;
  supervisorWorking: boolean;
  agentsWorking: number;
  /** Set while a box owns this session's PR and Jira watching. */
  boxWatch?: { host: string; reachable: boolean } | null;
  stale: boolean;
  needsInput: boolean;
  unread: boolean;
  /** Pending amendment proposals awaiting the human's adjudication. */
  amendments: AmendmentRow[];
  /** Pending monitor flags; each is its own inbox item. */
  flags: RunFlagRow[];
  /** PR-watch state per session PR id: comments Tack hasn't finished with yet, and
   * whether a pr_fix agent is currently working on the PR. */
  prWatch: Record<string, { openFeedback: number; fixing: boolean; dependency?: string }>;
}

/** Sort weight: sessions waiting on the human float to the top, then live ones, so
 * the state that actually needs you is never scrolled off. Equal weights keep the
 * `listSessions` order (created_at DESC), which `Array.prototype.sort` preserves. */
export function rank(v: View): number {
  return (v.needsInput ? 4 : 0) + (v.unread ? 2 : 0) + (v.active ? 1 : 0);
}

/** One read per table for every listed session (not N+1 per session), and one
 * stale-probe set per tick — this runs every second, so per-session subprocesses
 * or queries add up fast once archived sessions are shown. */
export function snapshot(showArchived: boolean, config: TackConfig | null, { probes = true }: { probes?: boolean } = {}): View[] {
  const sessions = listSessions(showArchived);
  if (!sessions.length) return [];
  const ids = sessions.map((s) => s.id);
  const agentsBy = listAgentsBySession(ids);
  const bootsBy = listBootLinksBySession(ids);
  const prsBy = listSessionPrsBySession(ids);
  const ticketsBy = listSessionJiraTicketsBySession(ids);
  const documentsBy = listSessionDocumentsBySession(ids);
  const projectionsBy = listProjectionsBySession(ids);
  const amendmentsBy = listPendingAmendmentsBySession(ids);
  const flagsBy = listPendingRunFlagsBySession(ids);
  const agentCost = agentCostBySession(ids);
  const connectorCosts = connectorCostBySession(ids);
  const connectorRuns = listConnectorRunsBySession(ids);
  const openFeedback = countOpenPrFeedbackByPr(ids);
  const fixRuns = countPrFixRunsBySessionPr(ids);
  const tmux = probes && sessions.some((s) => s.status !== "archived") ? tmuxListSessions() : new Set<string>();
  const stale = probes ? staleSessionIds(sessions, undefined, tmux) : new Set<string>();
  return sessions
    .map((session) => {
      const agents = agentsBy.get(session.id) ?? [];
      const prs = prsBy.get(session.id) ?? [];
      const servers = sessionServersFromRows(config, session.id, bootsBy.get(session.id) ?? [], agents);
      const supervisorWorking = sessionWorking(session, tmux) || (connectorRuns.get(session.id) ?? []).some(r => r.status === "running");
      const agentsWorking = workingAgentCount(agents);
      return {
        session,
        agents,
        shownAgents: collapsePrFixAgents(agents),
        fixRuns: Object.fromEntries(prs.map((pr) => [pr.id, fixRuns.get(pr.id) ?? 0])),
        fixCosts: prFixCosts(agents),
        boots: servers.filter(s => s.state === "running").map(s => s.project),
        servers,
        prs,
        tickets: ticketsBy.get(session.id) ?? [],
        documents: documentsBy.get(session.id) ?? [],
        projections: projectionsBy.get(session.id) ?? [],
        // Same sum as `sessionTotalCost`: the supervisor's own cost plus its agents'.
        cost: (session.cost ?? 0) + (agentCost.get(session.id) ?? 0) + (connectorCosts.get(session.id) ?? 0),
        supervisorCost: session.cost ?? 0,
        connectorCost: connectorCosts.get(session.id) ?? 0,
        costReported: (session.cost ?? 0) > 0 || agents.some((a) => a.cost_source != null) || (connectorRuns.get(session.id) ?? []).some(r => r.cost_source != null),
        live: sessionLive(session, tmux),
        active: sessionActive(session, agents, tmux) || (connectorRuns.get(session.id) ?? []).some(r => r.status === "running"),
        working: supervisorWorking || agentsWorking > 0,
        supervisorWorking,
        agentsWorking,
        boxWatch: boxWatchStatus(session.id),
        stale: stale.has(session.id),
        needsInput: sessionNeedsInput(session),
        unread: sessionUnread(session, agents),
        amendments: amendmentsBy.get(session.id) ?? [],
        flags: flagsBy.get(session.id) ?? [],
        prWatch: Object.fromEntries(
          prs.map((pr) => [
            pr.id,
            {
              openFeedback: openFeedback.get(pr.id) ?? 0,
              dependency: listPrDependencies(session.id).find(d => d.downstream_pr_id === pr.id && ["waiting_merge", "waiting_release", "bump_queued"].includes(d.status))?.package,
              fixing: agents.some(
                (a) =>
                  isPrFixAgent(a) &&
                  a.session_pr_id === pr.id &&
                  (a.status === "pending" || a.status === "running" || (a.status === "done" && !a.post_fixed_at)),
              ),
            },
          ]),
        ),
      };
    })
    .sort(compareViews);
}

export function group(v: View): number {
  return v.session.status === "archived" ? 2 : v.session.status === "on_hold" ? 1 : 0;
}

/** Active, then on hold (both by `rank`), then archived, most recently archived first. */
export function compareViews(a: View, b: View): number {
  const g = group(a) - group(b);
  if (g) return g;
  if (group(a) < 2) return rank(b) - rank(a);
  const aa = a.session.archived_at, ba = b.session.archived_at;
  if (aa !== ba) return aa == null ? 1 : ba == null ? -1 : aa < ba ? 1 : -1;
  return a.session.created_at < b.session.created_at ? 1 : a.session.created_at > b.session.created_at ? -1 : 0;
}

/** Keeps only the newest `pr_fix` record per session PR (legacy sessions have one
 * per attempt); every other agent passes through in order. */
export function collapsePrFixAgents(agents: readonly AgentRow[]): AgentRow[] {
  const newest = new Map<string, string>();
  for (const a of agents) if (isPrFixAgent(a) && a.session_pr_id) newest.set(a.session_pr_id, a.id);
  return agents.filter((a) => !isPrFixAgent(a) || !a.session_pr_id || newest.get(a.session_pr_id) === a.id);
}

export function prFixCosts(agents: readonly AgentRow[]): Record<string, number> {
  const costs: Record<string, number> = {};
  for (const a of agents) if (isPrFixAgent(a) && a.session_pr_id && a.cost_source != null) costs[a.session_pr_id] = (costs[a.session_pr_id] ?? 0) + a.cost;
  return costs;
}

/** A cheap content fingerprint of the whole view, so the 1s poll only re-renders
 * when something a human would see actually changed — not every tick regardless. */
export function signature(views: View[]): string {
  return views
    .map(
      (v) =>
        `${v.session.id}:${v.boxWatch ? `@${v.boxWatch.host}/${v.boxWatch.reachable}` : ""}:${v.session.pr_watch_pid}/${isAlive(v.session.pr_watch_pid)}:${v.session.jira_watch_pid}/${isAlive(v.session.jira_watch_pid)}:${v.servers.map(s => `${s.project}/${s.state}/${s.url}`).join(",")}:${v.session.pr_fix_enabled}:${v.session.supervisor_routed_model ?? ""}:${v.stale}:${v.session.status}:${v.session.title ?? ""}:${v.projections.map(p => `${p.id}/${p.connection}/${p.title ?? ""}/${p.url ?? ""}/${p.hand_edited}/${p.error ?? ""}`).join(",")}:${v.session.runtime ?? ""}:${v.session.supervisor_model ?? ""}:${v.cost}:${v.supervisorCost}:${v.connectorCost}:${v.costReported ? 1 : 0}:${v.live ? 1 : 0}:${v.active ? 1 : 0}:${v.supervisorWorking ? 1 : 0}:${v.agentsWorking}:${v.session.supervisor_turn_started_at ?? ""}:${v.session.awaiting_input_at ?? ""}:${v.session.awaiting_reason ?? ""}:${v.session.awaiting_detail ?? ""}:${v.needsInput ? 1 : 0}:${v.unread ? 1 : 0}:${v.amendments.length}:` +
        v.agents
          .map((a) => `${a.id}/${a.status}/${a.post_fixed_at ?? ""}/${a.fix_outcome ?? ""}/${a.cost}/${a.cost_source ?? ""}/${a.activity ?? ""}/${a.error ?? ""}/${a.runtime ?? ""}/${a.model ?? ""}/${a.routed_model ?? ""}/${a.placement ?? ""}/${a.placement_host ?? ""}/${a.placement_reason ?? ""}`)
          .join(",") +
        ";" +
        Object.entries(v.fixRuns).map(([pr, n]) => `${pr}=${n}`).join(",") +
        ";" +
        Object.entries(v.fixCosts).map(([pr, c]) => `${pr}=${c}`).join(",") +
        ";" +
        v.prs
          .map((p) => {
            const w = v.prWatch[p.id];
            return `${p.number}/${p.state}/${p.mergeable ?? ""}/${p.ci_status ?? ""}/${p.review_status ?? ""}/${p.pr_fix_enabled}/${w?.openFeedback ?? 0}/${w?.fixing ? 1 : 0}/${w?.dependency ?? ""}`;
          })
          .join(",") +
        ";" +
        v.tickets.map((t) => `${t.key}/${t.status ?? ""}/${t.title ?? ""}/${t.check_result ?? ""}/${t.check_reason ?? ""}`).join(",") +
        ";" +
        v.documents.map((d) => `${d.id}/${d.title ?? ""}/${d.local_ref ?? ""}`).join(","),
    )
    .join("|");
}

