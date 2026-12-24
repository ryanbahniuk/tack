import { TodosPanel } from "./todos";
import { hostStatusColor, hostStatusLine, RemotePanel, useRemoteMirror } from "./remote-panel";
import type { HostClientOptions } from "../remote/client";
import { bootPickGroups } from "../boot/pick";
import { boardFocusMove, boardTileHeights, orderBoardPrs, type BoardFocus } from "./board";
import { Inbox, inboxAnsweredAt, inboxAnsweredIds, inboxItems, inboxDetail, waitingScreenshot, nextLayout, pruneInboxAnswered, type InboxAnswered, type Layout } from "./inbox";
import { answerSession, type SessionAnswer } from "../session/answer";
import { tmuxCapturePane, tmuxPaneNavKeys, installDashboardPaneNav, setDashboardPaneMarker, uninstallDashboardPaneNav } from "../session/tmux";
import { dashboardFooterHint, boardFooterHint, PR_ACTIONS, paneNavInput, prefixToInk } from "./dashboard-focus";
import { describeJiraCheckOutcome, jiraWatchFinished, jiraWatchPass, spawnJiraWatcher } from "../jirawatch/watch";
import { isSessionOpen } from "../db";
import { spawnProjectionRun, type ProjectionRun } from "../projection/runner";
import { hasHandEdits, hasLocalContent } from "../projection/content";
import { unlinkProjection } from "../projection";
import { connectionFor, connectionsOf, defaultConnection, publisherFor } from "../publish";
import { hasUnresolvedDependencies, listPrDependencies } from "../db";
import { worktreeEditSummary } from "../session/edit";
import { startBaseCacheRefresher } from "../worktree/base-cache";
import { startRemoteReview } from "../session/review";
import { setPrFix } from "../session/pr-fix";
import { openUrl } from "./open-url";
import { documentLabel, documentLocation, linkSessionDocument, unlinkSessionDocument } from "../session/documents";
import { bootedFrontends, sessionServersFromRows, type SessionServer } from "../boot";
import { copyToClipboard } from "./clipboard";
import React, { useEffect, useRef, useState } from "react";
import { existsSync } from "node:fs";
import { Box, Text, render, useApp, useInput, useStdout } from "ink";
import {
  agentCostBySession,
  connectorCostBySession, listConnectorRunsBySession,
  countOpenPrFeedbackByPr,
  getSession,
  listAgents,
  listAgentsBySession,
  countPrFixRunsBySessionPr,
  listBootLinksBySession,
  listInterruptedAgents,
  listAllSessionJiraTickets,
  listPendingAmendmentsBySession,
  listSessionJiraTickets,
  listSessionJiraTicketsBySession,
  listSessionDocumentsBySession, listProjectionsBySession,
  listSessionPrs,
  getAgent,
  getProjection,
  getPrimaryLock,
  releasePrimaryLock,
  listSessionPrsBySession,
  listSessions,
  type AgentRow,
  type AmendmentRow,
  type JiraTicketWithSessionRow,
  type SessionJiraTicketRow,
  type SessionDocumentRow, type ProjectionRow,
  type PrCiStatus,
  type PrReviewStatus,
  type SessionPrRow,
  type SessionRow,
} from "../db";
import { agentDisplayStatus, sessionActive, sessionLive, sessionNeedsInput, sessionUnread, sessionWorking, workingAgentCount } from "./liveness";
import { refreshAllStaleSessions, staleSessionIds } from "../session/refresh";
import { tmuxAvailable, tmuxClientEnv, tmuxListSessions, tmuxRunCommandArgs, tmuxSessionName } from "../session/tmux";
import { describeRestart, parkRestartedSupervisor, restartSession, selectAgentsToRevive } from "../session/restart";
import { stopScreenshot } from "../session/screenshot";
import { archiveSession, closableSessionPrs, closeSessionPrs, deleteSession, holdSession, stopSession, unarchiveSession, unholdSession } from "../session/lifecycle";
import { CONFIG_PATH, collapseHome } from "../paths";
import { configEditorInvocation, editorInvocation } from "../util/editor";
import { quietRuntimeDriftWarnings, withoutQuietRuntimeDrift } from "../runtimes/resolve";
import { editWorkspaceCandidates, resolveEditTarget } from "../session/edit";
import { createManualWorkspace, describeWorkspaceRisk, discardManualWorkspace, manualWorkspaceRisk, openManualPrimary, workspaceAtRisk } from "../session/manual";
import { optionWorkspace, runWorkspaceShell, shellExitNotice, shellPickerOptions, workspaceLabel, workspaceMarker, type ShellOption } from "../session/shell";
import { selfCommand } from "../process/self";
import { isTerminalAgentStatus } from "./follow";
import { agentArtifactPath, readArtifact } from "../artifacts/store";
import { refreshSessionPrs, fetchPrBody } from "../projects/prs";
import { primaryWorktreePath, remoteDefaultBranch, squashCommitMessage, squashPrBranch } from "../worktree/worktree";
import { isWatchablePr, prFixBusy, spawnPrWatcher, triggerPrWatch } from "../prwatch/watch";
import { isAlive } from "../process/self";
import { closeJiraClient, refreshSessionJiraTickets, resolveTicketUrl, type JiraRefreshResult } from "../projects/jira";
import { ensureConfigExists } from "../config/ensure";
import { currentConfigVersion } from "../process/version";
import { loadConfig } from "../config/load";
import { formatConfigFile } from "../config/format";
import type { TackConfig } from "../config/schema";
import { readInsights, RANGES, type InsightRange } from "./stats";
import { Insights, insightChartWidth } from "./insights";
import { SPINNER_FRAMES, clearExpired, clearStatus, hasBusyStatus, renderStatus, setStatus, statusExpired, statusLabel, type RowStatus, type StatusKind } from "./dashboard-status";

interface View {
  session: SessionRow;
  agents: AgentRow[];
  /** `agents` as listed in the session tree and agents panel: one pr-fix line per PR. */
  shownAgents: AgentRow[];
  /** Total fix runs per session PR id, across all of that PR's fix records. */
  fixRuns: Record<string, number>;
  boots: string[];
  servers: SessionServer[];
  prs: SessionPrRow[];
  /** Jira tickets the supervisor linked to this session. */
  tickets: SessionJiraTicketRow[];
  documents: SessionDocumentRow[];
  projections: ProjectionRow[];
  cost: number;
  /** Supervisor cost > 0 or any agent has a cost_source; until then `cost` is just column defaults. */
  costReported: boolean;
  live: boolean;
  active: boolean;
  working: boolean;
  supervisorWorking: boolean;
  agentsWorking: number;
  stale: boolean;
  needsInput: boolean;
  unread: boolean;
  /** Pending amendment proposals awaiting the human's adjudication. */
  amendments: AmendmentRow[];
  /** PR-watch state per session PR id: comments Tack hasn't finished with yet, and
   * whether a pr_fix agent is currently working on the PR. */
  prWatch: Record<string, { openFeedback: number; fixing: boolean; dependency?: string }>;
}

function PrBadges({ pr, watch }: { pr: SessionPrRow; watch?: View["prWatch"][string] }) {
  const { glyph, color, label } = prStateDisplay(pr.state);
  const live = pr.state === "open" || pr.state === "draft";
  const ci = live ? prCiDisplay(pr.ci_status) : null;
  const review = live ? prReviewDisplay(pr.review_status) : null;
  return <>
    <Text color={color}>{glyph} {label}</Text>
    {ci ? <Text color={ci.color} dimColor={ci.dim}>{" CI "}{ci.glyph} {ci.label}</Text> : null}
    {review ? <Text color={review.color} dimColor={review.dim}>{" "}{review.glyph} {review.label}</Text> : null}
    {pr.linked_at ? <Text dimColor> linked</Text> : null}
    {prHasConflicts(pr) ? <Text color="red"> ⚠ conflicts</Text> : null}
    {watch && watch.openFeedback > 0 ? <Text color="yellow"> {watch.openFeedback} comment{watch.openFeedback === 1 ? "" : "s"}</Text> : null}
    {watch?.dependency ? <Text color="yellow"> ⏳ {watch.dependency} release</Text> : null}
    {watch?.fixing ? <Text color="cyan"> fixing…</Text> : null}
    {!pr.pr_fix_enabled ? <Text color="yellow"> pr-fix off</Text> : null}
  </>;
}

/** Sort weight: sessions waiting on the human float to the top, then live ones, so
 * the state that actually needs you is never scrolled off. Equal weights keep the
 * `listSessions` order (created_at DESC), which `Array.prototype.sort` preserves. */
function rank(v: View): number {
  return (v.needsInput ? 4 : 0) + (v.unread ? 2 : 0) + (v.active ? 1 : 0);
}

/** One read per table for every listed session (not N+1 per session), and one
 * stale-probe set per tick — this runs every second, so per-session subprocesses
 * or queries add up fast once archived sessions are shown. */
function snapshot(showArchived: boolean, config: TackConfig | null): View[] {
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
  const agentCost = agentCostBySession(ids);
  const connectorCosts = connectorCostBySession(ids);
  const connectorRuns = listConnectorRunsBySession(ids);
  const openFeedback = countOpenPrFeedbackByPr(ids);
  const fixRuns = countPrFixRunsBySessionPr(ids);
  const tmux = sessions.some((s) => s.status !== "archived") ? tmuxListSessions() : new Set<string>();
  const stale = staleSessionIds(sessions, undefined, tmux);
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
        boots: servers.filter(s => s.state === "running").map(s => s.project),
        servers,
        prs,
        tickets: ticketsBy.get(session.id) ?? [],
        documents: documentsBy.get(session.id) ?? [],
        projections: projectionsBy.get(session.id) ?? [],
        // Same sum as `sessionTotalCost`: the supervisor's own cost plus its agents'.
        cost: (session.cost ?? 0) + (agentCost.get(session.id) ?? 0) + (connectorCosts.get(session.id) ?? 0),
        costReported: (session.cost ?? 0) > 0 || agents.some((a) => a.cost_source != null) || (connectorRuns.get(session.id) ?? []).some(r => r.cost_source != null),
        live: sessionLive(session, tmux),
        active: sessionActive(session, agents, tmux) || (connectorRuns.get(session.id) ?? []).some(r => r.status === "running"),
        working: supervisorWorking || agentsWorking > 0,
        supervisorWorking,
        agentsWorking,
        stale: stale.has(session.id),
        needsInput: sessionNeedsInput(session),
        unread: sessionUnread(session, agents),
        amendments: amendmentsBy.get(session.id) ?? [],
        prWatch: Object.fromEntries(
          prs.map((pr) => [
            pr.id,
            {
              openFeedback: openFeedback.get(pr.id) ?? 0,
              dependency: listPrDependencies(session.id).find(d => d.downstream_pr_id === pr.id && ["waiting_merge", "waiting_release", "bump_queued"].includes(d.status))?.package,
              fixing: agents.some(
                (a) =>
                  a.kind === "pr_fix" &&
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

function group(v: View): number {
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
  for (const a of agents) if (a.kind === "pr_fix" && a.session_pr_id) newest.set(a.session_pr_id, a.id);
  return agents.filter((a) => a.kind !== "pr_fix" || !a.session_pr_id || newest.get(a.session_pr_id) === a.id);
}

/** Background polls (gh, Jira) cover only active sessions, even while archived
 * ones are shown: archived work has no watcher to feed and rarely changes. */
function activeSessionIds(views: readonly View[]): string[] {
  return views.filter((v) => v.session.status !== "archived").map((v) => v.session.id);
}

/** A cheap content fingerprint of the whole view, so the 1s poll only re-renders
 * when something a human would see actually changed — not every tick regardless. */
function signature(views: View[]): string {
  return views
    .map(
      (v) =>
        `${v.session.id}:${v.session.pr_watch_pid}/${isAlive(v.session.pr_watch_pid)}:${v.session.jira_watch_pid}/${isAlive(v.session.jira_watch_pid)}:${v.servers.map(s => `${s.project}/${s.state}/${s.url}`).join(",")}:${v.session.pr_fix_enabled}:${v.session.supervisor_routed_model ?? ""}:${v.stale}:${v.session.status}:${v.session.title ?? ""}:${v.projections.map(p => `${p.id}/${p.connection}/${p.title ?? ""}/${p.url ?? ""}/${p.hand_edited}/${p.error ?? ""}`).join(",")}:${v.cost}:${v.costReported ? 1 : 0}:${v.live ? 1 : 0}:${v.active ? 1 : 0}:${v.supervisorWorking ? 1 : 0}:${v.agentsWorking}:${v.session.supervisor_turn_started_at ?? ""}:${v.session.awaiting_input_at ?? ""}:${v.session.awaiting_reason ?? ""}:${v.session.awaiting_detail ?? ""}:${v.needsInput ? 1 : 0}:${v.unread ? 1 : 0}:${v.amendments.length}:` +
        v.agents
          .map((a) => `${a.id}/${a.status}/${a.post_fixed_at ?? ""}/${a.fix_outcome ?? ""}/${a.cost}/${a.cost_source ?? ""}/${a.activity ?? ""}/${a.error ?? ""}/${a.runtime ?? ""}/${a.model ?? ""}/${a.routed_model ?? ""}`)
          .join(",") +
        ";" +
        Object.entries(v.fixRuns).map(([pr, n]) => `${pr}=${n}`).join(",") +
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

/** Resolve the same view for the picker action and its output hint. */
export function agentViewTarget(a: AgentRow, exists: (path: string) => boolean):
  { kind: "follow" } | { kind: "page"; ref: string } | { kind: "none" } {
  if (a.kind === "manual") return { kind: "none" };
  if (!isTerminalAgentStatus(a.status)) return { kind: "follow" };
  const refs = [a.output_ref, agentArtifactPath(a.session_id, a.id, "output"), agentArtifactPath(a.session_id, a.id, "transcript")];
  const ref = refs.find((path): path is string => !!path && exists(path));
  return ref ? { kind: "page", ref } : { kind: "none" };
}

const usd = (n: number) => `$${n.toFixed(4)}`;

const SESSION_ACTIONS = [
  { key: "c", label: "New session" }, { key: "m", label: "View amendments" },
  { key: "D", label: "Projections…" }, { key: "L", label: "Documents…" }, { key: "r", label: "Restart" },
  { key: "b", label: "Servers…" },
  { key: "w", label: "Open app in browser" },
  { key: "h", label: "Hold" }, { key: "f", label: "PR auto-fix" }, { key: "x", label: "Stop" },
  { key: "a", label: "Archive" }, { key: "d", label: "Delete" },
] as const;
type SessionAction = (typeof SESSION_ACTIONS)[number]["key"];
const TICKET_ACTIONS = [
  { key: "o", label: "Open this session's tickets in the browser" },
  { key: "t", label: "Browse all tickets" }, { key: "c", label: "Check tickets now" },
] as const;
type TicketAction = (typeof TICKET_ACTIONS)[number]["key"];

const PROJECTION_KEYS = ["n", "r", "e", "p", "o", "c", "x"] as const;

type PrAction = (typeof PR_ACTIONS)[number]["key"];

/** The `p` menu's state. `target` is "all" or a session PR id; the PR rows
 * themselves are re-read from the live view so flags and states stay current. */
interface PrPick {
  sessionId: string;
  step: "target" | "action";
  target: "all" | string;
  cursor: number;
}

/** What the human asked for by leaving the dashboard: open the highlighted session,
 *  create a new one, page through output, or edit an agent's worktree. */
type Launch =
  | { kind: "resume"; id: string; message?: string; host?: string }
  | { kind: "edit"; path: string; agentId: string }
  /** Banner, then `$SHELL` in the workspace; back to the dashboard on exit. */
  | { kind: "shell"; path: string; agentId: string }
  /** Create a workspace, then take the `shell` or `edit` path. Created after Ink
   * tears down: the worktree fetch can take seconds and must not freeze the UI. */
  | { kind: "manual"; sessionId: string; project: string; prId?: string; primary?: boolean; open: "shell" | "edit" }
  | { kind: "projectionEdit"; projectionId: string }
  | { kind: "ops" }
  | { kind: "create"; host?: string }
  | { kind: "config" }
  | { kind: "output"; ref: string; title: string }
  | { kind: "follow"; agentId: string }
  /** Join a pending or running attended verification session. */
  | { kind: "screenshot"; sessionId: string; agentId: string };

/** A verification session the human can still join from the agent picker. */
export function screenshotAttachable(a: Pick<AgentRow, "kind" | "status">): boolean {
  return a.kind === "screenshot" && (a.status === "pending" || a.status === "running");
}

export function dashboardLaunchCommand(launch: Extract<Launch, { kind: "ops" | "create" | "resume" | "screenshot" | "projectionEdit" }>) {
  if (launch.kind === "projectionEdit") return selfCommand(["projection", "edit", launch.projectionId]);
  if (launch.kind === "ops") return selfCommand(["ops"]);
  if (launch.kind === "screenshot") return selfCommand(["session", "screenshot", launch.sessionId, "--attach", launch.agentId]);
  if (launch.kind === "create") return selfCommand(["session", "create", ...(launch.host ? ["--host", launch.host] : [])]);
  return selfCommand(["session", "resume", launch.id, ...(launch.host ? ["--host", launch.host] : []), ...(launch.message ? ["--message", launch.message] : [])]);
}

export function dashboardChildEnv(kind: Exclude<Launch["kind"], "manual" | "shell">): NodeJS.ProcessEnv {
  return kind === "config" || kind === "edit" || kind === "output" || kind === "projectionEdit" ? withoutQuietRuntimeDrift() : process.env;
}

/** A pending yes/no confirmation for stopping, deleting, or restoring work. */
type Confirm =
  | { action: "squash"; sessionId: string; prId: string; label: string; base: string }
  | { action: "stop"; id: string }
  | { action: "archive" | "delete"; id: string; count: number }
  | { action: "edit"; agentId: string; path: string }
  | { action: "stopScreenshot"; sessionId: string; agentId: string }
  | { action: "discard"; sessionId: string; agentId: string; label: string; risk: string[] }
  | { action: "unarchive"; id: string; count: number }
  | { action: "restart"; id: string; count: number; planPending: boolean; stale: boolean; midTurn: boolean }
  | { action: "projection"; run: ProjectionRun; prompt: string }
  | { action: "unlinkProjection"; sessionId: string; projectionId: string }
  | { action: "unboot"; id: string; projects: string[] }
  | { action: "document"; sessionId: string; docId: string; label: string }
  | { action: "steal"; id: string; projects: string[]; agents: Record<string, string>; holders: string[]; operation: "boot" | "restart" };


/** Render the same wrapped rows we count, including wide characters in confirm prompts.
 * Explicit rows avoid a mismatch between footer wrapping and the body budget. */
export function wrapFooter(line: string, columns: number): string[] {
  const width = Math.max(1, columns);
  return line.split("\n").flatMap(part => {
    const lines: string[] = [];
    let current = "";
    for (const word of part.split(/ +/)) {
      const joined = current ? `${current} ${word}` : word;
      if (Bun.stringWidth(joined) <= width) {
        current = joined;
        continue;
      }
      if (current) lines.push(current);
      current = "";
      for (const char of word) {
        if (current && Bun.stringWidth(current + char) > width) {
          lines.push(current);
          current = "";
        }
        current += char;
      }
    }
    lines.push(current);
    return lines;
  });
}

/** Reserve one header row, the footer margin and one spare terminal row. */
export function dashboardBodyHeight(rows: number, columns: number, footer: readonly string[]): number {
  return Math.max(0, rows - 1 - 1 - footer.reduce((n, line) => n + wrapFooter(line, columns).length, 0) - 1);
}

/** Flatten only structural Boxes; each Text is a line unit, including expanded
 * agent activity/errors, PRs and tickets. Truncation keeps these units one row. */
function flattenSessionLines(node: React.ReactNode): React.ReactElement<React.ComponentProps<typeof Text>>[] {
  return React.Children.toArray(node).flatMap(child => {
    if (!React.isValidElement<{ children?: React.ReactNode }>(child)) return [];
    return child.type === Text ? [child as React.ReactElement<React.ComponentProps<typeof Text>>] : flattenSessionLines(child.props.children);
  });
}

/** Prefer the selected session's row and details, then fill spare space with
 * preceding sessions. Indicators count hidden sessions (not expanded lines). */
export function windowSessionLines(counts: readonly number[], cursor: number, height: number) {
  const total = counts.reduce((a, b) => a + b, 0);
  const selected = Math.max(0, Math.min(cursor, counts.length - 1));
  const anchor = counts.slice(0, selected).reduce((a, b) => a + b, 0);
  if (total <= height) return { start: 0, end: total, above: 0, below: 0 };
  if (height <= 0) return { start: anchor, end: anchor, above: 0, below: 0 };
  // Reserve indicators only when there is room alongside the cursor row.
  const aboveRoom = selected > 0 && height >= 2 ? 1 : 0;
  const belowRoom = selected < counts.length - 1 && height >= 2 + aboveRoom ? 1 : 0;
  const room = height - aboveRoom - belowRoom;
  const start = Math.max(0, anchor - Math.max(0, room - (counts[selected] ?? 1)));
  const end = Math.min(total, start + room);
  let offset = 0, above = 0, below = 0;
  counts.forEach((count, i) => {
    if (offset < start && i !== selected) above++;
    if (offset >= end && i !== selected) below++;
    offset += count;
  });
  return { start, end, above: aboveRoom ? above : 0, below: belowRoom ? below : 0 };
}

export function wrapTitle(title: string, columns: number, maxLines = 3): string[] {
  const text = title.replace(/\s+/g, " ").trim();
  if (!text) return [];
  const width = Math.max(1, columns);
  const lines = wrapFooter(text, width);
  if (lines.length <= maxLines) return lines;
  let last = lines[maxLines - 1]!;
  while (last && Bun.stringWidth(`${last}…`) > width) last = [...last].slice(0, -1).join("");
  return [...lines.slice(0, maxLines - 1), `${last.trimEnd()}…`];
}

const TITLE_INDENT = "    ";

/** One session's line units: its summary row, plus title/agent/PR/ticket detail
 * when selected. Rendering is windowed, so only visible sessions (and the
 * cursor's expanded block) ever pay for building these. */
function sessionRowLines(v: View, selected: boolean, frame: number, config: TackConfig | null, width: number, status?: RowStatus) {
  const titleLines = selected ? wrapTitle(v.session.title ?? "", width - TITLE_INDENT.length) : [];
  const dot = sessionDot(v);
  return flattenSessionLines(
    <Box key={v.session.id} flexDirection="column">
      <Text>
        <Text color={selected ? "cyan" : undefined}>{selected ? "❯ " : "  "}</Text>
        <Text dimColor={v.session.status === "on_hold"}>
        <Text color={dot.color}>{dot.glyph} </Text>
        <Text bold>{v.session.id}</Text>
        <Text dimColor> {v.session.status === "on_hold" ? "on hold" : v.session.status}</Text>
        {v.costReported ? <Text color="green"> {usd(v.cost)}</Text> : null}
        {v.session.supervisor_routed_model ? <Text dimColor> {v.session.supervisor_model} → {v.session.supervisor_routed_model}</Text> : null}
        {v.needsInput ? <Text color="yellow"> ◆ needs input</Text> : v.unread ? <Text color="blue"> ✦ unread</Text> : null}
        {v.working ? <Text color="cyan"> {SPINNER_FRAMES[frame]} {workingLabel(v)}</Text> : null}
        {status ? <Text color={renderStatus(status, frame).color}> {statusLabel(status, frame)}</Text> : null}
        {v.prs.some(prHasConflicts) ? <Text color="red"> ⚠ conflicts</Text> : null}
        {!selected ? <Text dimColor> {oneLine(v.session.title ?? "", Number.MAX_SAFE_INTEGER)}</Text> : null}
        {v.boots.length > 0 ? <Text color="green"> booted: {v.boots.join(", ")}</Text> : null}
        {v.servers.some(s => s.state === "down" || s.state === "failed") ? <Text color="red"> ⚠ server down: {v.servers.filter(s => s.state === "down" || s.state === "failed").map(s => s.project).join(", ")}</Text> : null}
        {v.prs.length > 0 ? <Text> {prRollup(v.prs)}</Text> : null}
        {v.tickets.length > 0 ? <Text> {ticketRollup(v.tickets)}</Text> : null}
        {v.documents.length > 0 ? <Text> 📄 {v.documents.length} doc{v.documents.length === 1 ? "" : "s"}</Text> : null}
        {v.amendments.length > 0 ? (
          <Text color="yellow"> ✎ {v.amendments.length} amendment{v.amendments.length === 1 ? "" : "s"}</Text>
        ) : null}
        {!v.session.pr_fix_enabled ? <Text color="yellow"> pr-fix off</Text> : null}
        {isAlive(v.session.pr_watch_pid) ? <Text color="green"> PR watcher live</Text> : null}
        {isAlive(v.session.jira_watch_pid) ? <Text color="green"> Jira watcher live</Text> : null}
        {v.stale ? <Text color="yellow"> stale</Text> : null}
        </Text>
      </Text>
      {titleLines.map((line, i) => <Text key={`title-${i}`} dimColor>{TITLE_INDENT}{line}</Text>)}
      {selected && v.projections.map(p => <Text key={p.id}>    {p.connection}: {p.url ?? "(not published)"}{p.hand_edited ? " ✎" : ""}</Text>)}
      {selected &&
        v.shownAgents.map((a) => {
          const display = agentDisplayStatus(a);
          const runs = fixRunCount(a, v);
          const terminal = a.status === "done" || a.status === "failed" || a.status === "stopped";
          return (
            <Box key={a.id} flexDirection="column">
              <Text>
                {`    ├─ ${agentLabel(a, v.prs)} `}
                <Text color={display.color}>{display.label.padEnd(8)}</Text>
                {a.runtime ? (
                  <Text dimColor>
                    {" "}
                    {a.runtime}:{a.model}{a.routed_model ? ` → ${a.routed_model}` : ""}
                  </Text>
                ) : null}
                {a.cost_source != null ? <Text color="green"> {usd(a.cost)}{a.cost_source === "routed" ? <Text dimColor> (routed rates)</Text> : null}</Text> : null}
                {runs > 1 ? <Text color="yellow" dimColor> ×{runs} runs</Text> : null}
                {a.attempt > 0 ? <Text color="yellow"> ↻{a.attempt}</Text> : null}
              </Text>
              {/* Live "what it's doing now" for a non-terminal agent (#4). */}
              {!terminal && a.activity ? (
                <Text dimColor>
                  {"    │    ↳ "}
                  {oneLine(a.activity, Number.MAX_SAFE_INTEGER)}
                  {a.activity_at ? ` · ${relativeTime(a.activity_at)}` : ""}
                </Text>
              ) : null}
              {/* Why it failed, inline, without opening the output file (#8). */}
              {a.status === "failed" && a.error ? (
                <Text color="red">
                  {"    │    ✖ "}
                  {oneLine(a.error, 100)}
                </Text>
              ) : null}
            </Box>
          );
        })}
      {selected &&
        v.prs.map((pr) => (
          <Text key={pr.id}>
            {"    └─ PR "}{pr.number ?? "?"}{" "}
            <PrBadges pr={pr} watch={v.prWatch[pr.id]} />{" "}
            <Text underline>{pr.url}</Text>
          </Text>
        ))}
      {selected &&
        v.tickets.map((t) => {
          const { glyph, color } = ticketStatusDisplay(t.status_category);
          const url = resolveTicketUrl(config, t);
          return (
            <Text key={t.id}>
              {"    └─ JIRA "}
              {t.key}{" "}
              <Text color={color}>
                {glyph} {t.status ?? "?"}
              </Text>
              {t.check_result === "updated" ? <Text color="green"> ✔ updated</Text> : t.check_result === "would_update" ? <Text> ≈ looks done</Text> : t.check_result === "not_done" ? <Text dimColor> ✗ not done: {oneLine(t.check_reason ?? "", 50)}</Text> : t.check_result === "error" ? <Text color="yellow"> ⚠ check failed</Text> : null}
              {t.title ? <Text dimColor>{"  "}{oneLine(t.title, 60)}</Text> : null}
              {url ? (
                <>
                  {"  "}
                  <Text underline>{url}</Text>
                </>
              ) : null}
            </Text>
          );
        })}
      {selected &&
        v.documents.map((d) => (
          <Text key={d.id}>
            {"    └─ DOC "}{d.kind}{" "}{documentLabel(d)}{"  "}
            <Text dimColor underline={d.kind !== "file"}>{documentLocation(d)}</Text>
          </Text>
        ))}
      {selected && v.servers.filter(s => s.state !== "stopped").map(s => <Text key={`srv-${s.project}`}>{"    └─ SRV "}{s.project} <Text color={serverColor(s.state)}>{serverGlyph(s.state)} {s.state}</Text>{s.workers.map(w => ` ${w.name} ${w.alive ? "●" : "⚠"}`)}{s.url ? ` ${s.url}` : ""}{s.state === "failed" && s.error ? <Text dimColor> · {oneLine(s.error, 60)}</Text> : null}</Text>)}
    </Box>
  );
}
const serverGlyph = (state: SessionServer["state"]) => ({ running: "●", booting: "◌", failed: "✖", down: "⚠", stopped: "○" })[state];
const serverColor = (state: SessionServer["state"]) => ({ running: "green", booting: "cyan", failed: "red", down: "red", stopped: "gray" } as const)[state];

export function Dashboard({ config, onLaunch, initialNotice = "", remoteOptions }: { config: TackConfig | null; onLaunch: (l: Launch) => void; initialNotice?: string; remoteOptions?: HostClientOptions }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [size, setSize] = useState(() => ({ columns: stdout.columns || 80, rows: stdout.rows || 24 }));
  useEffect(() => {
    const resize = () => setSize({ columns: stdout.columns || 80, rows: stdout.rows || 24 });
    stdout.on("resize", resize);
    return () => {
      stdout.off("resize", resize);
    };
  }, [stdout]);
  const [layout, setLayout] = useState<Layout>(() => (stdout.columns || 80) >= 140 ? "board" : "list");
  const effectiveLayout = layout === "split" && size.columns < 140 ? "list" : layout;
  const boardWide = effectiveLayout === "board" && size.columns >= 140;
  const inboxSplit = effectiveLayout === "inbox" && size.columns >= 140;
  const listWidth = effectiveLayout === "split" || inboxSplit || boardWide ? Math.floor(size.columns * 0.55) : size.columns;
  const insightWidth = effectiveLayout === "split" || inboxSplit || boardWide ? size.columns - listWidth : size.columns;
  const insightInner = Math.max(1, insightWidth - 2);
  const [range, setRange] = useState<InsightRange>("30d");
  const [stats, setStats] = useState(() => readInsights(range, new Date(), insightChartWidth(insightInner)));
  const statsSig = useRef(JSON.stringify(stats));
  // A slow read also catches archived-only changes that the active list's
  // fingerprint can't see. Equal results never schedule an idle repaint.
  useEffect(() => {
    const tick = () => {
      const chartWidth = effectiveLayout === "insights" && insightInner >= 70
        ? insightChartWidth(Math.floor(insightInner / 2))
        : insightChartWidth(insightInner);
      const next = readInsights(range, new Date(), chartWidth);
      const sig = JSON.stringify(next);
      if (sig !== statsSig.current) {
        statsSig.current = sig;
        setStats(next);
      }
    };
    tick();
    const timer = setInterval(tick, 5000);
    return () => clearInterval(timer);
  }, [range, insightInner, effectiveLayout]);
  const [showArchived, setShowArchived] = useState(false);
  const [rows, setRows] = useState<View[]>(() => snapshot(false, config));
  const remote = useRemoteMirror(config?.hosts, remoteOptions);
  const [frame, setFrame] = useState(0);
  const [inboxFocus, setInboxFocus] = useState(false);
  const [boardFocus, setBoardFocus] = useState<BoardFocus>("sessions");
  const lastLeft = useRef<Exclude<BoardFocus, "inbox">>("sessions");
  const [boardPrId, setBoardPrId] = useState<string | null>(null);
  const boardPrIndex = useRef(0);
  const [navKeys] = useState(() => tmuxPaneNavKeys());
  const pendingPrefix = useRef(0);
  const navInstalled = useRef(false);
  useEffect(() => {
    navInstalled.current = installDashboardPaneNav(navKeys);
    const cleanup = () => uninstallDashboardPaneNav();
    const signal = (name: "SIGINT" | "SIGTERM") => { cleanup(); process.removeListener(name, handlers[name]); if (process.listenerCount(name) === 0) process.kill(process.pid, name); };
    const handlers = { SIGINT: () => signal("SIGINT"), SIGTERM: () => signal("SIGTERM") };
    process.on("exit", cleanup); process.on("SIGINT", handlers.SIGINT); process.on("SIGTERM", handlers.SIGTERM);
    return () => { process.off("exit", cleanup); process.off("SIGINT", handlers.SIGINT); process.off("SIGTERM", handlers.SIGTERM); cleanup(); };
  }, [navKeys]);
  useEffect(() => { if (navInstalled.current) setDashboardPaneMarker({ horizontal: inboxSplit || boardWide, vertical: effectiveLayout === "board" }); setInboxFocus(false); if (!inboxSplit && effectiveLayout !== "board") pendingPrefix.current = 0; }, [inboxSplit, effectiveLayout, boardWide]);
  const [inboxId, setInboxId] = useState<string | null>(null);
  const [inboxTyping, setInboxTyping] = useState<"feedback" | "reply" | null>(null);
  const [inboxText, setInboxText] = useState("");
  const [inboxStatus, setInboxStatus] = useState<{ id: string; text: string; at: number } | null>(null);
  const [inboxAnswered, setInboxAnswered] = useState<InboxAnswered>(() => new Map());
  const [, setInboxAnsweredTick] = useState(0);
  const lastInboxAnswerAt = Math.max(0, ...[...inboxAnswered.values()].map(entry => entry.at));
  useEffect(() => { if (!lastInboxAnswerAt) return; const timer = setTimeout(() => setInboxAnsweredTick(n => n + 1), Math.max(0, lastInboxAnswerAt + 3000 - Date.now())); return () => clearTimeout(timer); }, [lastInboxAnswerAt]);
  const recordInboxAnswer = (id: string, awaitingAt: string, result: ReturnType<typeof answerSession>) => {
    if (!result.ok) { setInboxStatus({ id, text: result.reason, at: Date.now() }); return; }
    setInboxStatus(v => v?.id === id ? null : v);
    setInboxAnswered(prev => new Map(prev).set(id, { awaitingAt, at: Date.now() }));
  };
  const [inboxScroll, setInboxScroll] = useState(0);
  const [sessionExpandedId, setSessionExpandedId] = useState<string | null>(null);
  const [sessionScroll, setSessionScroll] = useState(0);
  const [inboxExpandedId, setInboxExpandedId] = useState<string | null>(null);
  const [inboxCapture, setInboxCapture] = useState("");
  const [, setInboxClock] = useState(0);
  useEffect(() => { if (layout !== "inbox" && layout !== "board") return; const timer = setInterval(() => setInboxClock(v => v + 1), 60000); return () => clearInterval(timer); }, [layout]);
  const pendingInbox = inboxItems(rows);
  const inboxSelected = pendingInbox.find(v => v.session.id === inboxId) ?? pendingInbox[0];
  const inboxAnsweredIdSet = inboxAnsweredIds(inboxAnswered, pendingInbox.map(v => v.session));
  const inboxSelectedAnsweredAt = inboxSelected ? inboxAnsweredAt(inboxAnswered, inboxSelected.session) : null;
  useEffect(() => { setInboxAnswered(prev => pruneInboxAnswered(prev, pendingInbox.map(v => v.session))); }, [rows]);
  useEffect(() => { if ((layout !== "inbox" && layout !== "board") || (inboxExpandedId && !pendingInbox.some(v => v.session.id === inboxExpandedId))) { setInboxExpandedId(null); setInboxScroll(0); } }, [layout, inboxExpandedId, rows]);
  useEffect(() => { if (layout === "inbox" && (inboxFocus || !inboxSplit) && inboxSelected) setCursorId(inboxSelected.session.id); }, [layout, inboxFocus, inboxSplit, inboxSelected?.session.id]);
  useEffect(() => {
    const session = inboxSelected?.session;
    if ((layout !== "inbox" && layout !== "board") || !session || session.awaiting_reason === "error" || (inboxDetail(session) && inboxDetail(session)?.kind !== "permission")) { setInboxCapture(""); return; }
    const capture = () => setInboxCapture(tmuxCapturePane(session.id, 15).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n").slice(-15).join("\n"));
    capture(); const timer = setInterval(capture, 5000); return () => clearInterval(timer);
  }, [layout, inboxSelected?.session.id, inboxSelected?.session.awaiting_detail]);

  const workingCount = rows.filter((v) => v.working).length;
  // Selection is pinned to a session *id*, not a row index, so re-sorting (sessions
  // float as they start needing input) and deletions never move the highlight onto
  // the wrong session under the human's cursor.
  const [cursorId, setCursorId] = useState<string | null>(null);
  const [mode, setMode] = useState<"list" | "agents" | "amendments" | "tickets" | "todos" | "remote">("list");
  const [pickerId, setPickerId] = useState<string | null>(null);
  const [agentCursor, setAgentCursor] = useState(0);
  const [amendmentCursor, setAmendmentCursor] = useState(0);
  /** Tickets-view selection, pinned to a (session, ticket) id like `cursorId` so a
   * status change that re-sorts the list keeps the highlight; `index` is the
   * fallback when that ticket disappears (unlinked), clamping to a neighbor. */
  const [ticketSel, setTicketSel] = useState<{ id: string | null; index: number }>({ id: null, index: 0 });
  /** Tickets-view filters, reset each time `t` opens the view. */
  const [ticketFilter, setTicketFilter] = useState<TicketFilter>(DEFAULT_TICKET_FILTER);
  /** `/` text entry in progress: keystrokes edit `ticketFilter.text` instead of
   * running the panel's shortcuts, until enter (keep) or esc (clear). */
  const [ticketTyping, setTicketTyping] = useState(false);
  /** Every linked ticket, archived sessions included — independent of `z` and only
   * read while the tickets view is open (see the tick below). */
  const [allTickets, setAllTickets] = useState<JiraTicketWithSessionRow[]>([]);
  const ticketsSigRef = useRef("");
  /** Persona chooser for the selected session. */
  const [createHostPick, setCreateHostPick] = useState<number | null>(null);
  const [personaPick, setPersonaPick] = useState<{ options: string[]; cursor: number; sessionId: string; prId?: string } | null>(null);
  /** The `p` PR actions menu; null when closed. */
  const [prPick, setPrPick] = useState<PrPick | null>(null);
  const [sessionPick, setSessionPick] = useState<{ sessionId: string; cursor: number } | null>(null);
  const [ticketPick, setTicketPick] = useState<{ cursor: number } | null>(null);
  const [serverPick, setServerPick] = useState<{ sessionId: string; cursor: number; health: Record<string, boolean | null>; logCursor?: number } | null>(null);
  const healthBusy = useRef(false);
  const [docPick, setDocPick] = useState<{ sessionId: string; cursor: number; adding: string | null } | null>(null);
  const [projPick, setProjPick] = useState<{ sessionId: string; cursor: number; step: "list" | "connection" } | null>(null);
  /** The `T` shell picker (also `v` → `n`); null when closed. */
  const [shellPick, setShellPick] = useState<{ sessionId: string; options: ShellOption[]; cursor: number } | null>(null);
  const [frontendPick, setFrontendPick] = useState<{ sessionId: string; apps: { project: string; url: string }[]; cursor: number } | null>(null);
  const [bootPick, setBootPick] = useState<{ session: string; groups: { project: string; agents: AgentRow[] }[]; choices: Record<string, string>; cursor: number; projects?: string[]; action: "boot" | "restart" } | null>(null);
  const [bootBusy, setBootBusy] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [sessionRefreshing, setSessionRefreshing] = useState(false);
  const [sessionStatus, setSessionStatus] = useState<ReadonlyMap<string, RowStatus>>(() => new Map());
  const [globalStatus, setGlobalStatus] = useState<RowStatus | null>(() => initialNotice ? { kind: "info", text: initialNotice, at: Date.now() } : null);
  const setRowStatus = (id: string, kind: StatusKind, text: string) => setSessionStatus((m) => setStatus(m, id, { kind, text, at: Date.now() }));
  const clearRowStatus = (id: string) => setSessionStatus((m) => clearStatus(m, id));
  const setGlobal = (kind: StatusKind, text: string) => setGlobalStatus({ kind, text, at: Date.now() });
  const [ghMissing, setGhMissing] = useState(false);
  const [jiraUnavailable, setJiraUnavailable] = useState(false);

  const animating = workingCount > 0 || hasBusyStatus(sessionStatus, globalStatus);
  // Animate only while something is in progress; idle boards don't repaint.
  useEffect(() => {
    if (!animating) return;
    const timer = setInterval(() => setFrame((f) => (f + 1) % SPINNER_FRAMES.length), 120);
    return () => clearInterval(timer);
  }, [animating]);

  const tileRows = effectiveLayout === "board" && (boardFocus === "sessions" || boardFocus === "hold") ? rows.filter(v => (v.session.status === "on_hold") === (boardFocus === "hold")) : rows;
  const cursor = Math.max(0, tileRows.findIndex((r) => r.session.id === cursorId));
  const selected = tileRows[cursor] as View | undefined;
  useEffect(() => { setSessionExpandedId(null); setSessionScroll(0); }, [selected?.session.id, layout, effectiveLayout, boardFocus, inboxFocus]);
  const boardPrs = orderBoardPrs(rows.flatMap(view => view.prs.map(pr => ({ view, pr }))), x => prHasConflicts(x.pr) || x.pr.ci_status === "failing" || (x.view.prWatch[x.pr.id]?.openFeedback ?? 0) > 0);
  const foundPr = boardPrs.findIndex(x => x.pr.id === boardPrId);
  const prCursor = foundPr >= 0 ? foundPr : Math.min(boardPrIndex.current, Math.max(0, boardPrs.length - 1));
  boardPrIndex.current = prCursor;
  const boardPr = boardPrs[prCursor];
  useEffect(() => { if (effectiveLayout === "board" && (boardFocus === "sessions" || boardFocus === "hold") && selected && selected.session.id !== cursorId) setCursorId(selected.session.id); }, [effectiveLayout, boardFocus, selected?.session.id, cursorId]);
  const pickerView = rows.find((r) => r.session.id === pickerId);

  // Entries the tickets view shows: the full ticket history joined with live views
  // for the sessions on screen, then narrowed by the view's filters.
  const shownTickets = mode === "tickets" ? filterTicketEntries(ticketEntries(allTickets, rows), ticketFilter) : [];

  /** Re-read the whole ticket history; re-renders only when its fingerprint moved. */
  const refreshTickets = () => {
    const next = listAllSessionJiraTickets();
    const sig = ticketsSignature(next);
    if (sig !== ticketsSigRef.current) {
      ticketsSigRef.current = sig;
      setAllTickets(next);
    }
  };

  const sigRef = useRef("");
  const refresh = () => {
    const next = snapshot(showArchived, config);
    sigRef.current = signature(next);
    setRows(next);
    if (mode === "tickets") refreshTickets();
  };

  // The dashboard only observes — it never marks a session seen. The "unread work"
  // badge clears when the human actually opens the session (`tack session resume`,
  // which attaches/resumes the supervisor and stamps `last_seen_at`), not just by
  // highlighting it here. Poll every second but only re-render when the fingerprint
  // changes, so an idle board doesn't repaint 60×/minute.
  useEffect(() => {
    const tick = () => {
      const next = snapshot(showArchived, config);
      const sig = signature(next);
      if (sig !== sigRef.current) {
        sigRef.current = sig;
        setRows(next);
      }
      const now = Date.now();
      setSessionStatus((m) => clearExpired(m, now));
      setGlobalStatus((g) => (g && statusExpired(g, now) ? null : g));
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [showArchived]);

  // The tickets view's history query rides the same 1s cadence, but only while the
  // view is open: the main list never needs archived sessions' tickets.
  useEffect(() => {
    if (mode !== "tickets") return;
    refreshTickets();
    const t = setInterval(refreshTickets, 1000);
    return () => clearInterval(t);
  }, [mode]);

  // Kept fresh so the refresh effect below (which fires on mount + every
  // `prWatch.intervalSeconds`, like the PR watcher, not on every 1s snapshot)
  // always sees the sessions currently on screen.
  const rowsRef = useRef(rows);
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  // Refreshing PR status is automatic, so opening the dashboard is itself the "check
  // now" gesture — and the same tick (re)starts any missing PR watchers (see
  // `ensurePrWatchers`) — refresh once on mount (merge status should be right away, not
  // after a full interval), then every `prWatch.intervalSeconds`, like the PR watcher.
  // `refreshing` guards against a slow `gh` call stacking with the next tick.
  // Never touches `setRows`: it only writes to SQLite, and the 1s snapshot poll
  // above already re-reads `listSessionPrs`.
  useEffect(() => config ? startBaseCacheRefresher(config) : undefined, [config]);

  const refreshing = useRef(false);
  useEffect(() => {
    if (!config) return;
    const run = () => {
      if (refreshing.current) return;
      refreshing.current = true;
      const ids = activeSessionIds(rowsRef.current);
      refreshSessionPrs(config, ids)
        .then((res) => {
          setGhMissing(res.ghMissing);
          if (!res.ghMissing) ensurePrWatchers(config, ids);
        })
        .catch(() => {})
        .finally(() => {
          ensureJiraWatchers(config, ids);
          refreshing.current = false;
        });
    };
    run();
    const t = setInterval(run, config.prWatch.intervalSeconds * 1000);
    return () => clearInterval(t);
  }, [config]);

  // Same shape for JIRA ticket status, on its own guard and a slower 2-minute
  // cadence: ticket status moves on human timescales, and each tick is MCP round
  // trips through the Atlassian server rather than one local `gh` call. The client
  // (and its server subprocess) is long-lived inside `projects/jira.ts` — the first
  // tick pays the slow `uvx` start, later ticks reuse it — so cleanup closes it.
  // Only a configured `jira` block can be "unavailable"; without one the feature is
  // simply off and stays silent. Like PRs, never touches `setRows`.
  const refreshingJira = useRef(false);
  /** One Jira poll, shared by the 2-minute tick, the on-demand `P` and the ticket
   * menu's `c` so all sit behind the same `refreshingJira` guard and can never
   * overlap. The background tick stays silent; on demand it reports progress/results in the global status and
   * re-snapshots so new statuses show immediately instead of on the next 1s poll. */
  const pollJira = (cfg: TackConfig, ids: string[], onDemand: boolean): Promise<JiraRefreshResult | undefined> => {
    if (refreshingJira.current) {
      if (onDemand) setGlobal("info", "Jira poll already in progress");
      return Promise.resolve(undefined);
    }
    refreshingJira.current = true;
    if (onDemand) setGlobal("busy", "polling Jira");
    return refreshSessionJiraTickets(cfg, ids)
      .then((res) => {
        setJiraUnavailable(Boolean(cfg.jira) && res.unavailable);
        if (onDemand) setGlobal(res.unavailable ? "error" : "ok", describeJiraPoll(cfg, res));
        return res;
      })
      .catch((err) => {
        if (onDemand) setGlobal("error", `Jira poll failed: ${(err as Error).message}`);
        return undefined;
      })
      .finally(() => {
        refreshingJira.current = false;
        if (onDemand) refresh();
      });
  };
  useEffect(() => {
    if (!config) return;
    // The background tick skips archived sessions (see `activeSessionIds`); the
    // on-demand `P` still polls whatever the human is looking at.
    const run = () => pollJira(config, activeSessionIds(rowsRef.current), false);
    run();
    const t = setInterval(run, 120_000);
    return () => {
      clearInterval(t);
      void closeJiraClient();
    };
  }, [config]);

  const runBootWorker = (session: string, action: "boot" | "unboot" | "restart", agents: Record<string, string> = {}, projects?: string[], steal = false) => {
    if (!config) return;
    if (bootBusy) return setRowStatus(session, "info", "boot operation already running");
    setBootBusy(true);
    setRowStatus(session, "busy", action === "boot" ? "booting" : action === "restart" ? "restarting" : "unbooting");
    const worker = new Worker(new URL("../boot/worker.ts", import.meta.url));
    worker.onmessage = (event: MessageEvent<{ progress?: string; error?: string; results?: import("../boot").BootOutcome[] }>) => {
      if (event.data.progress) { setRowStatus(session, "busy", event.data.progress); return; }
      worker.terminate(); setBootBusy(false); refresh();
      if (event.data.error) { setRowStatus(session, "error", `${action} failed: ${event.data.error}`); return; }
      const results = event.data.results ?? [];
      const locked = results.filter(r => r.status === "locked");
      const failed = results.some(r => r.error || r.status === "locked" || r.status === "failed");
      setRowStatus(session, results.length ? (failed ? "error" : "ok") : "info", results.map(r => `${r.project}: ${r.status}${r.error ? `: ${r.error}` : ""}`).join(" · ") || "no configured worktrees");
      if (locked.length) setConfirm({ action: "steal", id: session, projects: locked.map(r => r.project), holders: locked.map(r => r.holder ?? "unknown"), agents, operation: action === "restart" ? "restart" : "boot" });
    };
    worker.onerror = event => { worker.terminate(); setBootBusy(false); setRowStatus(session, "error", `${action} failed: ${event.message}`); };
    worker.postMessage({ config, session, action, agents, projects, steal });
  };

  const refreshServerHealth = (session: string) => {
    if (!config || healthBusy.current) return;
    healthBusy.current = true;
    const worker = new Worker(new URL("../boot/worker.ts", import.meta.url));
    worker.onmessage = (event: MessageEvent<{ servers?: SessionServer[]; error?: string }>) => {
      worker.terminate(); healthBusy.current = false;
      if (event.data.error) return setRowStatus(session, "error", event.data.error);
      setServerPick(current => current?.sessionId === session ? { ...current, health: Object.fromEntries((event.data.servers ?? []).map(s => [s.project, s.healthy])) } : current);
    };
    worker.onerror = event => { worker.terminate(); healthBusy.current = false; setRowStatus(session, "error", event.message); };
    worker.postMessage({ config, session, action: "status" });
  };

  /** Run one `p` menu action on all of a session's PRs or on one of them. Statuses
   * land on the session's row and name `#N` when the target is a single PR. */
  const runPrAction = (view: View, target: "all" | string, action: PrAction) => {
    const id = view.session.id;
    const pr = target === "all" ? null : view.prs.find((p) => p.id === target);
    const row = (kind: StatusKind, text: string) => setRowStatus(id, kind, text);
    if (target !== "all" && !pr) return row("info", "that PR is no longer in this session");
    const label = pr ? `#${pr.number ?? "?"}` : "all PRs";
    switch (action) {
      case "s": {
        if (!pr) return row("info", "pick a single PR to squash");
        if (pr.state !== "open" && pr.state !== "draft") return row("info", `${label} is not open`);
        if (!pr.head_branch) return row("error", `${label} has no head branch`);
        const project = config?.projects.find(p => p.name === pr.project_name);
        if (!project) return row("error", `project for ${label} is not configured`);
        if (prFixBusy(pr.id)) return row("info", `a PR fix is running on ${label} · try again when it finishes`);
        const base = pr.base_branch || remoteDefaultBranch(project.path)?.replace(/^origin\//, "");
        if (!base) return row("error", `cannot determine the base branch for ${label}`);
        return setConfirm({ action: "squash", sessionId: id, prId: pr.id, label, base });
      }
      case "o": {
        const urls = pr ? [pr.url] : view.prs.map((p) => p.url);
        for (const url of urls) openUrl(url);
        return row("ok", pr ? `opened ${label} in browser` : `opened ${urls.length} PR${urls.length === 1 ? "" : "s"} in browser`);
      }
      case "c":
        if (!pr) return row("info", "pick a single PR to copy its link");
        void copyToClipboard(pr.url).then((ok) => ok ? row("ok", `copied link for ${label}`) : row("error", `no clipboard tool found · ${pr.url}`));
        return;
      case "p":
        if (!config) return setGlobal("error", "config is unavailable");
        row("busy", `polling PRs ${label}`);
        void triggerPrWatch(id, config, undefined, { prId: pr?.id }).then((result) => {
          switch (result.kind) {
            case "disabled": row("info", "PR watch is disabled"); break;
            case "inactive": row("info", "session is not active · PR poll skipped"); break;
            case "no-open-prs": row("info", pr ? `${label} is not open · status refreshed` : "no open PRs · statuses refreshed"); break;
            case "signalled": row("ok", `PR poll queued ${label}`); break;
            case "started": row("ok", `PR watcher started ${label}`); break;
          }
        }).catch((err) => {
          row("error", `PR poll failed: ${(err as Error).message}`);
        }).finally(refresh);
        return;
      case "R":
        if (!config) return setGlobal("error", "config is unavailable");
        if (!config.personas.length) return setGlobal("info", "no personas configured");
        return setPersonaPick({ options: config.personas.map((p) => p.name), cursor: 0, sessionId: id, prId: pr?.id });
      case "f": {
        if (!config) return setGlobal("error", "config is unavailable");
        // "All PRs" is the session switch (today's semantics); a single PR flips
        // only its own flag, which still needs the session's on to take effect.
        const enabled = pr ? !pr.pr_fix_enabled : !view.session.pr_fix_enabled;
        const partial = pr && enabled && !view.session.pr_fix_enabled;
        const done = partial
          ? `PR auto-fix on for ${label}, but session auto-fix is off · toggle from All PRs`
          : `PR auto-fix ${enabled ? "on" : "off"} for ${label}`;
        void setPrFix(id, enabled, config, { prId: pr?.id }).then(() => row(partial ? "info" : "ok", done))
          .catch((err) => row("error", `PR auto-fix failed: ${(err as Error).message}`)).finally(refresh);
        return;
      }
    }
  };

  const buildShellPick = (sessionId: string, cursor = 0) => {
    const agents = listAgents(sessionId);
    const prs = listSessionPrs(sessionId);
    const markers: Record<string, string> = {};
    for (const a of agents) {
      if (a.kind !== "manual" || !a.worktree_path || !existsSync(a.worktree_path)) continue;
      try { markers[a.id] = workspaceMarker(manualWorkspaceRisk(a, prs)); } catch { /* marker is cosmetic */ }
    }
    const options = shellPickerOptions({ projects: config?.projects.map(p => p.name) ?? [], agents: agents.filter(a => a.kind !== "manual" || a.worktree_path !== primaryWorktreePath(sessionId, a.project_name)), prs, exists: existsSync, markers });
    const primaries: ShellOption[] = editWorkspaceCandidates(agents, existsSync).filter(a => a.worktree_path === primaryWorktreePath(sessionId, a.project_name)).map(a => {
      const lock = getPrimaryLock(sessionId, a.project_name);
      const pr = prs.find(p => p.id === a.session_pr_id);
      return { kind: "workspace", label: `primary · ${a.project_name}${pr ? ` · PR #${pr.number}` : ""} · ${lock ? `${lock.kind}: ${lock.holder_agent_id}` : "unlocked"}`, project: a.project_name, workspace: a };
    });
    options.unshift(...primaries);
    return { sessionId, options, cursor: Math.max(0, Math.min(cursor, options.length - 1)) };
  };
  const openShellPick = (sessionId: string) => {
    if (!config) return setGlobal("error", "config is unavailable");
    const pick = buildShellPick(sessionId);
    if (!pick.options.length) return setGlobal("info", "no projects configured");
    setShellPick(pick);
  };

  const runSessionAction = (view: View | undefined, action: SessionAction) => {
    if (action === "c") { if (config?.hosts?.length) setCreateHostPick(0); else { onLaunch({ kind: "create" }); exit(); } return; }
    if (!view) return;
    switch (action) {
    case "D": setProjPick({ sessionId: view.session.id, cursor: 0, step: "list" }); break;
    case "L": setDocPick({ sessionId: view.session.id, cursor: 0, adding: null }); break;
    case "b":
      setServerPick({ sessionId: view.session.id, cursor: 0, health: {} });
      refreshServerHealth(view.session.id);
      break;
    case "w": {
      if (!config) return setGlobal("error", "config is unavailable");
      const apps = bootedFrontends(config, view.session.id);
      if (!apps.length) return setRowStatus(view.session.id, "info", view.agents.some(a => config.projects.some(p => p.name === a.project_name && p.frontend)) ? "no booted frontend apps · S → b to boot" : "no frontend projects in this session");
      if (apps.length > 1) setFrontendPick({ sessionId: view.session.id, apps, cursor: 0 });
      else { const app = apps[0]!; openUrl(app.url); setRowStatus(view.session.id, "ok", `opened ${app.project} in browser · ${app.url}`); }
      break; }
    case "m":
      if (view.amendments.length === 0) {
        setRowStatus(view.session.id, "info", "no pending amendments");
        return;
      }
      setPickerId(view.session.id);
      setAmendmentCursor(0);
      setMode("amendments");
      break;
    case "r": {
      const s = view.session;
      if (s.status === "archived") return setRowStatus(s.id, "info", "archived · a to unarchive");
      setConfirm({ action: "restart", id: s.id, count: selectAgentsToRevive(listAgents(s.id)).length,
        stale: view.stale, midTurn: Boolean(s.supervisor_turn_started_at),
        planPending: Boolean(s.awaiting_input_at && s.awaiting_reason === "plan") });
      break; }
    case "x":
      setConfirm({ action: "stop", id: view.session.id });
      break;
    case "h": {
      const s = view.session;
      if (s.status === "archived") return setRowStatus(s.id, "info", "archived · a to unarchive");
      if (s.status === "on_hold") {
        setRowStatus(s.id, "busy", "taking off hold");
        void unholdSession(s.id, config ?? undefined).then(() => setRowStatus(s.id, "ok", "off hold · PR auto-fix on"))
          .catch(err => setRowStatus(s.id, "error", `unhold failed: ${(err as Error).message}`)).finally(refresh);
      } else {
        holdSession(s.id); setRowStatus(s.id, "ok", "on hold · PR auto-fix off · h to resume");
        refresh();
      }
      break; }
    case "f": {
      const id = view.session.id;
      if (view.session.status === "archived") return setRowStatus(id, "info", "archived · a to unarchive");
      if (!config) return setGlobal("error", "config is unavailable");
      const enabled = !view.session.pr_fix_enabled;
      void setPrFix(id, enabled, config).then(() => setRowStatus(id, "ok", `PR auto-fix ${enabled ? "on" : "off"}`))
        .catch(err => setRowStatus(id, "error", `PR auto-fix failed: ${(err as Error).message}`)).finally(refresh);
      break; }
    case "a":
      if (view.session.status === "archived") {
        setConfirm({ action: "unarchive", id: view.session.id, count: listInterruptedAgents(view.session.id).length });
      } else if (closableSessionPrs(view.session.id).length > 0) {
        setConfirm({ action: "archive", id: view.session.id, count: closableSessionPrs(view.session.id).length });
      } else {
        archiveSession(view.session.id);
        clearRowStatus(view.session.id);
        setGlobal("ok", `archived ${view.session.id} · z to show archived, a to restore`);
        refresh();
      }
      break;
    case "d":
      setConfirm({ action: "delete", id: view.session.id, count: closableSessionPrs(view.session.id).length });
      break;
    }
  };
  const checkTickets = (view: View | undefined) => {
    const cfg = config;
    if (!cfg) return setGlobal("error", "config is unavailable");
    const blocker = !view ? "select a session"
      : !cfg.jira ? "Jira is not configured"
      : cfg.jira.watch.mode === "off" ? "Jira watch is off"
      : !isSessionOpen(view.session) ? "session is not open"
      : !view.tickets.length ? "no linked tickets"
      : undefined;
    if (blocker && view) setRowStatus(view.session.id, "info", blocker);
    else if (blocker) setGlobal("info", blocker);
    void pollJira(cfg, rows.map((v) => v.session.id), true).then((res) => {
      if (!res || res.unavailable || blocker || !view) return;
      const id = view.session.id;
      setRowStatus(id, "busy", "checking tickets");
      jiraWatchPass(id, cfg, { recheck: true, refresh: async () => res })
        .then(claimed => setRowStatus(id, claimed ? "ok" : "info", describeJiraCheckOutcome({ claimed, prs: listSessionPrs(id), tickets: listSessionJiraTickets(id) })))
        .catch(error => setRowStatus(id, "error", describeJiraCheckOutcome({ error })))
        .finally(refresh);
    });
  };
  const runTicketAction = (view: View | undefined, action: TicketAction) => {
    if (action === "c") return checkTickets(view);
    if (action === "t") {
      setTicketSel({ id: null, index: 0 }); setTicketFilter(DEFAULT_TICKET_FILTER);
      setTicketTyping(false); refreshTickets(); setMode("tickets"); return;
    }
    if (!view) return setGlobal("info", "select a session to open its tickets");

      const id = view.session.id;
      const total = view.tickets.length;
      if (total === 0) return setRowStatus(id, "info", "no tickets yet");
      // Without a stored url or a `jira` siteUrl a ticket has nowhere to link.
      const urls = view.tickets.map((t) => resolveTicketUrl(config, t)).filter((u): u is string => Boolean(u));
      if (urls.length === 0) {
        return setRowStatus(id, "error", `${total} ticket${total === 1 ? "" : "s"} but no Jira site is configured — add a \`jira\` block (siteUrl) to your Tack config`);
      }
      for (const url of urls) openUrl(url);
      const skipped = total - urls.length;
      setRowStatus(id, "ok", `opened ${urls.length} ticket${urls.length === 1 ? "" : "s"} in browser${skipped ? ` · ${skipped} without a link (no jira siteUrl)` : ""}`);
  };

  const restartFromDashboard = (id: string, inbox = false) => {
    if (!config) {
      if (inbox) setInboxStatus({ id, text: "config is unavailable", at: Date.now() });
      else setGlobal("error", "config is unavailable");
      return;
    }
    const report = (kind: StatusKind, text: string) => {
      setRowStatus(id, kind, text);
      if (inbox) setInboxStatus({ id, text, at: Date.now() });
    };
    setSessionRefreshing(true);
    report("busy", "restarting");
    void (async () => {
      const result = await restartSession(id, config);
      const park = await parkRestartedSupervisor(id, config);
      const summary = describeRestart(result);
      const kind = result.failedAgents.length ? "error" : "ok";
      if (park.parked) report(kind, `${summary} · parked in tmux · enter to attach`);
      else if (park.reason === "no-resume-ref") report(kind, `${summary} · no resume handle yet — it never got far enough to follow up on`);
      else if (park.reason === "no-tmux") report(kind, `${summary} · tmux unavailable, supervisor stopped · enter to resume`);
      else report("error", `${summary} · could not park in tmux · enter to resume`);
    })().catch(err => report("error", `restart failed: ${err.message}`)).finally(() => { setSessionRefreshing(false); refresh(); });
  };

  useInput((input, key) => {
    // Quit is the one gesture that works from everywhere.
    if (key.ctrl && input === "c" && !(layout === "inbox" && inboxTyping) && !(inboxSplit && prefixToInk(navKeys.prefix)?.input === "c")) return exit();
    if (mode === "todos" || mode === "remote") return;

    if (createHostPick !== null) {
      const hosts = ["local", ...(config?.hosts ?? []).map((h) => h.name)];
      if (key.escape || input === "q") { setCreateHostPick(null); return; }
      if (key.downArrow || input === "j") { setCreateHostPick(Math.min(createHostPick + 1, hosts.length - 1)); return; }
      if (key.upArrow || input === "k") { setCreateHostPick(Math.max(createHostPick - 1, 0)); return; }
      if (key.return) { onLaunch({ kind: "create", ...(createHostPick ? { host: hosts[createHostPick] } : {}) }); exit(); }
      return;
    }
    if (sessionRefreshing) return;
    if (frontendPick) {
      if (input === "q" || key.escape) { setFrontendPick(null); setGlobal("info", "cancelled"); return; }
      if (key.downArrow || input === "j") return setFrontendPick({ ...frontendPick, cursor: Math.min(frontendPick.cursor + 1, frontendPick.apps.length - 1) });
      if (key.upArrow || input === "k") return setFrontendPick({ ...frontendPick, cursor: Math.max(frontendPick.cursor - 1, 0) });
      if (input === "a") { for (const app of frontendPick.apps) openUrl(app.url); setRowStatus(frontendPick.sessionId, "ok", `opened ${frontendPick.apps.length} apps in browser`); setFrontendPick(null); }
      else if (key.return) { const app = frontendPick.apps[frontendPick.cursor]!; openUrl(app.url); setRowStatus(frontendPick.sessionId, "ok", `opened ${app.project} in browser · ${app.url}`); setFrontendPick(null); }
      return;
    }
    if (bootPick) {
      const group = bootPick.groups[0]!;
      if (input === "q" || key.escape) { setBootPick(null); setGlobal("info", "cancelled"); return; }
      if (key.downArrow || input === "j") { setBootPick({ ...bootPick, cursor: Math.min(bootPick.cursor + 1, group.agents.length - 1) }); return; }
      if (key.upArrow || input === "k") { setBootPick({ ...bootPick, cursor: Math.max(bootPick.cursor - 1, 0) }); return; }
      if (key.return) {
        const choices = { ...bootPick.choices, [group.project]: group.agents[bootPick.cursor]!.id };
        if (bootPick.groups.length > 1) setBootPick({ ...bootPick, groups: bootPick.groups.slice(1), choices, cursor: 0 });
        else { setBootPick(null); runBootWorker(bootPick.session, bootPick.action, choices, bootPick.projects); }
      }
      return;
    }

    // A pending confirmation swallows the next keypress: y commits, anything
    // else cancels (stop/delete also accept enter). Keeps a stray `d` from deleting a session's
    // worktrees and artifacts irreversibly.
    if (confirm) {
      if (input === "y" || input === "Y" || (key.return && (confirm.action === "delete" || confirm.action === "stop"))) {
        if (confirm.action === "squash") {
          const pending = confirm;
          setConfirm(null);
          const pr = listSessionPrs(pending.sessionId).find(p => p.id === pending.prId);
          const project = config?.projects.find(p => p.name === pr?.project_name);
          if (!config || !pr || !project || !pr.head_branch || !pr.number) return setRowStatus(pending.sessionId, "error", "PR or project is no longer available");
          if (prFixBusy(pr.id)) return setRowStatus(pending.sessionId, "info", `a PR fix is running on ${pending.label} · try again when it finishes`);
          const row = (kind: StatusKind, text: string) => setRowStatus(pending.sessionId, kind, text);
          row("busy", `squashing ${pending.label}`);
          void (async () => {
            const body = await fetchPrBody(project.path, pr.number!);
            const result = await squashPrBranch(project.path, { headBranch: pr.head_branch!, baseBranch: pending.base, message: subjects => squashCommitMessage({ title: pr.title ?? pending.label, body, commitSubjects: subjects }) });
            if (result.status === "squashed") row("ok", `squashed ${pending.label} into 1 signed commit (${result.sha.slice(0, 7)}) on ${result.base}`);
            else if (result.status === "unchanged") row("info", `${pending.label} is already one signed commit on ${pending.base}`);
            else if (result.status === "conflict") row("error", `squash failed for ${pending.label}: conflicts with ${pending.base} in ${result.files.join(", ")}`);
            else row("error", `squash failed for ${pending.label}: ${result.error}`);
          })().catch(err => row("error", `squash failed for ${pending.label}: ${String(err.message ?? err).split("\n")[0]}`)).finally(() => { refresh(); void triggerPrWatch(pending.sessionId, config, undefined, { prId: pending.prId }).catch(() => {}); });
          return;
        } else if (confirm.action === "document") {
          const { sessionId, docId, label } = confirm;
          setConfirm(null);
          try {
            unlinkSessionDocument(sessionId, docId);
            setRowStatus(sessionId, "ok", `removed document ${label}`);
          } catch (err) { setRowStatus(sessionId, "error", (err as Error).message); }
          refresh();
          return;
        } else if (confirm.action === "projection") {
          spawnProjectionRun(confirm.run);
          setRowStatus(confirm.run.sessionId, "ok", `${confirm.run.action === "publish" ? "publishing" : "generating projection"} in the background · S → D to see it`);
        } else if (confirm.action === "unlinkProjection") {
          const { sessionId, projectionId } = confirm;
          setConfirm(null);
          try {
            unlinkProjection(projectionId);
            setRowStatus(sessionId, "ok", `unlinked projection ${projectionId}`);
          } catch (err) { setRowStatus(sessionId, "error", (err as Error).message); }
          refresh();
          return;
        } else if (confirm.action === "unboot" || confirm.action === "steal") {
          const pending = confirm; setConfirm(null);
          if (pending.action === "unboot") runBootWorker(pending.id, "unboot", {}, pending.projects);
          else runBootWorker(pending.id, pending.operation, pending.agents, pending.projects, true);
          return;
        } else if (confirm.action === "discard") {
          const { sessionId, agentId, label, risk } = confirm;
          setConfirm(null);
          if (!config) return setGlobal("error", "config is unavailable");
          const result = discardManualWorkspace(config, sessionId, agentId, { force: risk.length > 0 });
          setRowStatus(sessionId, result.ok ? "ok" : "error", result.ok ? `discarded ${label} · removed its worktree and local branch` : result.message);
          if (shellPick) setShellPick(buildShellPick(sessionId, shellPick.cursor));
          refresh();
          return;
        } else if (confirm.action === "stopScreenshot") {
          const { sessionId, agentId } = confirm;
          setConfirm(null);
          try {
            const r = stopScreenshot(sessionId, agentId);
            setRowStatus(sessionId, "ok", "alreadyStopped" in r ? `${agentId} already ${r.status}` : `stopped ${agentId} · ${r.attachedScreenshots} attachment(s) carry over`);
          } catch (e) { setRowStatus(sessionId, "info", (e as Error).message); }
          refresh();
          return;
        } else if (confirm.action === "edit") {
          onLaunch({ kind: "edit", path: confirm.path, agentId: confirm.agentId });
          setConfirm(null);
          return exit();
        } else if (confirm.action === "restart") {
          const id = confirm.id;
          setConfirm(null);
          restartFromDashboard(id);
          return;
        } else if (confirm.action === "archive" || confirm.action === "delete") {
          const { action, id, count } = confirm;
          setConfirm(null);
          const finish = (prs?: string, failed = false) => {
            const suffix = prs ? ` · ${prs}` : "";
            clearRowStatus(id);
            if (action === "archive") {
              archiveSession(id);
              setGlobal(failed ? "error" : "ok", `archived ${id}${suffix} · z to show archived, a to restore`);
            } else {
              deleteSession(id, config);
              setGlobal(failed ? "error" : "ok", `deleted ${id}${suffix}`);
            }
          };
          if (count === 0) { finish(); refresh(); return; }
          if (!config) { finish("config unavailable, PRs left open", true); refresh(); return; }
          setSessionRefreshing(true);
          setRowStatus(id, "busy", `closing ${count} PR(s)`);
          void (async () => {
            const { closed, failed } = await closeSessionPrs(id, config, action === "archive" ? "archived" : "deleted");
            finish(`closed ${closed.length} PR(s)${failed.length ? ` · ${failed.length} failed: ${failed.map(f => `${f.pr.url} (${f.error})`).join(", ")}` : ""}`, failed.length > 0);
          })().catch(err => setRowStatus(id, "error", `${action} failed: ${err.message}`)).finally(() => { setSessionRefreshing(false); refresh(); });
          return;
        } else if (confirm.action === "unarchive") {
          const { resumedAgents } = unarchiveSession(confirm.id);
          setCursorId(confirm.id);
          setRowStatus(confirm.id, "ok", `unarchived · resumed ${resumedAgents.length} agent(s) · enter to rejoin supervisor`);
        } else {
          stopSession(confirm.id);
          setRowStatus(confirm.id, "ok", "stopped");
        }
        refresh();
      } else {
        setGlobal("info", "cancelled");
      }
      setConfirm(null);
      return;
    }

    // Amendments panel: read-only. Adjudication is the supervisor's job — it's
    // surfaced the pending amendment through `wait_for_agents` and resolves it with
    // `resolve_amendment`. The dashboard only lets you SEE what was proposed.
    if (mode === "amendments") {
      const pending = pickerView?.amendments ?? [];
      if (input === "q" || key.escape || !pickerView) return setMode("list");
      if (key.downArrow || input === "j")
        return setAmendmentCursor((c) => Math.min(c + 1, Math.max(0, pending.length - 1)));
      if (key.upArrow || input === "k") return setAmendmentCursor((c) => Math.max(c - 1, 0));
      return;
    }

    // Cross-session tickets view: read-only, like the rest of the Jira surface. `q`
    // backs out here rather than quitting (ctrl+c above still quits).
    if (mode === "tickets") {
      // Typing a `/` filter captures every key — `q`, `j`, `g`… are text here — so
      // a search for "quality" can't quit the view or jump to a session.
      if (ticketTyping) {
        if (key.escape) {
          setTicketFilter((f) => ({ ...f, text: "" }));
          return setTicketTyping(false);
        }
        if (key.return) return setTicketTyping(false);
        if (key.backspace || key.delete) return setTicketFilter((f) => ({ ...f, text: f.text.slice(0, -1) }));
        // Printable only (a paste may arrive as several characters at once).
        const text = key.ctrl || key.meta ? "" : input.replace(/[\u0000-\u001f\u007f]/g, "");
        if (text) setTicketFilter((f) => ({ ...f, text: f.text + text }));
        return;
      }
      const entries = shownTickets;
      const index = ticketCursorIndex(entries, ticketSel);
      const entry = entries[index];
      const move = (next: number) => {
        const target = entries[Math.max(0, Math.min(next, entries.length - 1))];
        if (target) setTicketSel({ id: ticketEntryId(target), index: Math.max(0, Math.min(next, entries.length - 1)) });
      };
      if (input === "q" || key.escape) return setMode("list");
      if (key.downArrow || input === "j") return move(index + 1);
      if (key.upArrow || input === "k") return move(index - 1);
      if (input === "/") return setTicketTyping(true);
      if (input === "f") return setTicketFilter((f) => ({ ...f, status: nextTicketStatusFilter(f.status) }));
      if (input === "a") return setTicketFilter((f) => ({ ...f, hideArchived: !f.hideArchived }));
      // Polls what the view is showing (archived sessions included), not just the
      // main list's rows; same guard as the background tick, so they never overlap.
      if (input === "P") {
        if (!config) return setGlobal("error", "config is unavailable");
        if (entries.length === 0) return setGlobal("info", "no tickets match the filters — nothing to poll");
        return pollJira(config, [...new Set(entries.map((e) => e.session.id))], true);
      }
      if (!entry) return;
      if (key.return || input === "o") {
        const url = resolveTicketUrl(config, entry.ticket);
        if (!url) return setGlobal("error", `can't open ${entry.ticket.key}: no Jira site is configured — add a \`jira\` block (siteUrl) to your Tack config`);
        openUrl(url);
        return setGlobal("ok", `opened ${entry.ticket.key} in browser`);
      }
      if (input === "g") {
        // An archived session only has a row in the main list with `z` on, so turn
        // it on first or the cursor would fall back to the top row.
        if (entry.session.status === "archived" && !showArchived) setShowArchived(true);
        setCursorId(entry.session.id);
        return setMode("list");
      }
      return;
    }

    if (personaPick) {
      if (input === "q" || key.escape) { setPersonaPick(null); setGlobal("info", "cancelled"); return; }
      if (key.downArrow || input === "j") return setPersonaPick({ ...personaPick, cursor: Math.min(personaPick.cursor + 1, personaPick.options.length - 1) });
      if (key.upArrow || input === "k") return setPersonaPick({ ...personaPick, cursor: Math.max(personaPick.cursor - 1, 0) });
      if (key.return && config) {
        try {
          const review = startRemoteReview(config, personaPick.sessionId, { persona: personaPick.options[personaPick.cursor]!, prId: personaPick.prId });
          setRowStatus(personaPick.sessionId, "ok", `started ${review.reviews.length} review(s)`); refresh();
        } catch (err) { setRowStatus(personaPick.sessionId, "error", `review failed: ${(err as Error).message}`); }
        setPersonaPick(null);
      }
      return;
    }

    if (sessionPick) {
      const view = rows.find(r => r.session.id === sessionPick.sessionId);
      if (input === "q" || key.escape || !view) { setSessionPick(null); setGlobal("info", "cancelled"); return; }
      if (key.downArrow || input === "j") return setSessionPick({ ...sessionPick, cursor: Math.min(sessionPick.cursor + 1, SESSION_ACTIONS.length - 1) });
      if (key.upArrow || input === "k") return setSessionPick({ ...sessionPick, cursor: Math.max(sessionPick.cursor - 1, 0) });
      const action = key.return ? SESSION_ACTIONS[sessionPick.cursor]!.key : SESSION_ACTIONS.find(a => a.key === input)?.key;
      if (action) { setSessionPick(null); runSessionAction(view, action); }
      return;
    }
    if (ticketPick) {
      if (input === "q" || key.escape) { setTicketPick(null); setGlobal("info", "cancelled"); return; }
      if (key.downArrow || input === "j") return setTicketPick({ cursor: Math.min(ticketPick.cursor + 1, TICKET_ACTIONS.length - 1) });
      if (key.upArrow || input === "k") return setTicketPick({ cursor: Math.max(ticketPick.cursor - 1, 0) });
      const action = key.return ? TICKET_ACTIONS[ticketPick.cursor]!.key : TICKET_ACTIONS.find(a => a.key === input)?.key;
      if (action) { setTicketPick(null); runTicketAction(selected, action); }
      return;
    }

    if (serverPick) {
      const view = rows.find(r => r.session.id === serverPick.sessionId);
      if (!view) return setServerPick(null);
      const servers = view.servers;
      const cursor = Math.max(0, Math.min(serverPick.cursor, servers.length - 1));
      const server = servers[cursor];
      const id = serverPick.sessionId;
      if (serverPick.logCursor !== undefined && server) {
        const logs = [{ name: "main", logPath: server.logPath }, ...server.workers];
        if (key.escape || input === "q") return setServerPick({ ...serverPick, logCursor: undefined });
        if (key.downArrow || input === "j") return setServerPick({ ...serverPick, logCursor: Math.min(serverPick.logCursor + 1, logs.length - 1) });
        if (key.upArrow || input === "k") return setServerPick({ ...serverPick, logCursor: Math.max(0, serverPick.logCursor - 1) });
        if (key.return) { const log = logs[serverPick.logCursor]!; if (!log.logPath || !existsSync(log.logPath)) return setRowStatus(id, "info", "server log is missing"); onLaunch({ kind: "output", ref: log.logPath, title: `${server.project} ${log.name} boot log` }); exit(); }
        return;
      }
      if (input === "q" || key.escape) return setServerPick(null);
      if (key.downArrow || input === "j") return setServerPick({ ...serverPick, cursor: Math.min(cursor + 1, Math.max(0, servers.length - 1)) });
      if (key.upArrow || input === "k") return setServerPick({ ...serverPick, cursor: Math.max(0, cursor - 1) });
      if (input === "p") return refreshServerHealth(id);
      if (input === "b" || input === "B") {
        if (!config || (input === "b" && !server)) return;
        if (bootBusy) return setRowStatus(id, "info", "boot operation already running");
        const projects = input === "b" ? [server!.project] : servers.filter(s => s.state === "stopped" || s.state === "failed" || s.state === "down").map(s => s.project);
        if (!projects.length) return setRowStatus(id, "info", "all servers already running · R to restart");
        const groups = bootPickGroups(config, projects, view.agents, servers.filter(s => s.state === "running").map(s => s.project), existsSync);
        if (groups.length) setBootPick({ session: id, groups, choices: {}, cursor: 0, projects, action: "boot" });
        else if (projects.length) runBootWorker(id, "boot", {}, projects);
        return;
      }
      if (input === "r" || input === "R") {
        if (!config || (input === "r" && !server)) return;
        const projects = input === "r" ? [server!.project] : servers.filter(s => s.state !== "stopped").map(s => s.project);
        const groups = bootPickGroups(config, projects, view.agents, servers.filter(s => s.state === "running" && !projects.includes(s.project)).map(s => s.project), existsSync, projects);
        if (groups.length) return setBootPick({ session: id, groups, choices: {}, cursor: 0, projects, action: "restart" });
        return runBootWorker(id, "restart", {}, projects);
      }
      if (input === "x" || input === "X") { if (input === "x" && !server) return; if (bootBusy) return setRowStatus(id, "info", "boot operation already running"); return setConfirm({ action: "unboot", id, projects: input === "x" ? [server!.project] : [] }); }
      if (!server) return;
      if (input === "o" || key.return) { if (server.state !== "running" || !server.url) return setRowStatus(id, "info", "server is not running or has no URL"); openUrl(server.url); return setRowStatus(id, "ok", `opened ${server.project} · ${server.url}`); }
      if (input === "c") { if (!server.url) return setRowStatus(id, "info", "server has no URL"); const url = server.url; void copyToClipboard(url).then(ok => ok ? setRowStatus(id, "ok", `copied ${server.project} URL`) : setRowStatus(id, "error", `no clipboard tool found · ${url}`)); return; }
      if (input === "l") { if (server.workers.length) return setServerPick({ ...serverPick, logCursor: 0 }); if (!server.logPath || !existsSync(server.logPath)) return setRowStatus(id, "info", "server log is missing"); onLaunch({ kind: "output", ref: server.logPath, title: `${server.project} boot log` }); exit(); }
      return;
    }
    if (docPick) {
      const view = rows.find(r => r.session.id === docPick.sessionId);
      if (!view) { setDocPick(null); return; }
      const id = docPick.sessionId;
      if (docPick.adding !== null) {
        if (key.escape) return setDocPick({ ...docPick, adding: null });
        if (key.backspace || key.delete) return setDocPick({ ...docPick, adding: docPick.adding.slice(0, -1) });
        if (key.return) {
          const source = docPick.adding.trim();
          if (!source) return setDocPick({ ...docPick, adding: null });
          try {
            const { document, created } = linkSessionDocument({ sessionId: id, input: source, addedBy: "human", config: config ?? undefined });
            setRowStatus(id, "ok", `${created ? "linked" : "already linked"} ${documentLabel(document)}`);
            refresh();
            const index = listSessionDocumentsBySession([id]).get(id)?.findIndex(d => d.id === document.id) ?? 0;
            return setDocPick({ sessionId: id, cursor: Math.max(0, index), adding: null });
          } catch (err) {
            setRowStatus(id, "error", (err as Error).message);
            return setDocPick({ ...docPick, adding: null });
          }
        }
        const text = key.ctrl || key.meta ? "" : input.replace(/[\u0000-\u001f\u007f]/g, "");
        if (text) setDocPick({ ...docPick, adding: docPick.adding + text });
        return;
      }
      const docs = view.documents;
      const cursor = Math.max(0, Math.min(docPick.cursor, docs.length - 1));
      const doc = docs[cursor];
      if (input === "q" || key.escape) { setDocPick(null); return; }
      if (key.downArrow || input === "j") return setDocPick({ ...docPick, cursor: Math.min(cursor + 1, Math.max(0, docs.length - 1)) });
      if (key.upArrow || input === "k") return setDocPick({ ...docPick, cursor: Math.max(cursor - 1, 0) });
      if (input === "a") return setDocPick({ ...docPick, adding: "" });
      if (input === "o" || key.return) {
        if (!doc) return setRowStatus(id, "info", "no documents · a to add one");
        openUrl(documentLocation(doc));
        return setRowStatus(id, "ok", `opened ${documentLabel(doc)}`);
      }
      if (input === "x") {
        if (!doc) return setRowStatus(id, "info", "no documents to remove");
        return setConfirm({ action: "document", sessionId: id, docId: doc.id, label: documentLabel(doc) });
      }
      return;
    }

    // Projections menu: swallows every key while open and closes after any action
    // (including a refused one), so it never lingers behind a notice.
    if (projPick) {
      if (input === "q" || key.escape) { setProjPick(null); setGlobal("info", "cancelled"); return; }
      const id = projPick.sessionId;
      const projections = rows.find(r => r.session.id === id)?.projections ?? [];
      const connections = config ? connectionsOf(config) : [];
      const count = projPick.step === "connection" ? connections.length : projections.length;
      if (key.downArrow || input === "j") return setProjPick({ ...projPick, cursor: Math.max(0, Math.min(projPick.cursor + 1, count - 1)) });
      if (key.upArrow || input === "k") return setProjPick({ ...projPick, cursor: Math.max(projPick.cursor - 1, 0) });
      if (projPick.step === "connection") {
        const connection = key.return ? connections[projPick.cursor] : connections[Number(input) - 1];
        if (!connection || !config) return;
        setProjPick(null);
        const publisher = publisherFor(config, connection);
        const target = connection.kind === "local" ? "save it locally" : `publish it to ${publisher.label} (private)`;
        return setConfirm({ action: "projection", run: { action: "create", sessionId: id, connection: connection.name }, prompt: `Generate a projection of ${id} and ${target}? (y/N)` });
      }
      const action = PROJECTION_KEYS.find(k => k === input);
      if (!action) return;
      if (action === "n") {
        if (!config) return setGlobal("error", "config is unavailable");
        return setProjPick({ sessionId: id, cursor: Math.max(0, connections.findIndex(c => c.name === defaultConnection(config).name)), step: "connection" });
      }
      const projection = projections[Math.min(projPick.cursor, projections.length - 1)];
      setProjPick(null);
      if (!projection) return setRowStatus(id, "info", "no projections yet · S → D → n to create one");
      if (action === "o" || action === "c") {
        const url = projection.url;
        if (!url) return setRowStatus(id, "info", `${projection.id} is not published yet · S → D → p to publish`);
        if (action === "o") { openUrl(url); return setRowStatus(id, "ok", "opened projection in browser"); }
        void copyToClipboard(url).then(ok => ok ? setRowStatus(id, "ok", "copied projection link") : setRowStatus(id, "error", `no clipboard tool found · ${url}`));
        return;
      }
      if (action === "x") return setConfirm({ action: "unlinkProjection", sessionId: id, projectionId: projection.id });
      if (action !== "r" && !hasLocalContent(projection)) return setRowStatus(id, "info", `${projection.id} has no local content · S → D → r to refresh it first`);
      if (action === "e") { onLaunch({ kind: "projectionEdit", projectionId: projection.id }); exit(); return; }
      if (!config) return setGlobal("error", "config is unavailable");
      let label: string, local: boolean;
      try {
        const connection = connectionFor(config, projection);
        label = publisherFor(config, connection).label;
        local = connection.kind === "local";
      } catch (err) { return setRowStatus(id, "error", (err as Error).message); }
      if (action === "p") {
        const target = local ? "locally" : `to ${label} (private)`;
        return setConfirm({ action: "projection", run: { action: "publish", sessionId: id, projectionId: projection.id }, prompt: `Republish ${projection.id} ${target}? (y/N)` });
      }
      // Regenerating spends tokens and may publish, so keep the y/N confirm.
      const force = hasHandEdits(projection);
      const prompt = force ? `Refresh ${projection.id}: overwrite hand edits? (y/N)` : `Regenerate ${projection.id} and ${local ? "save it locally" : `publish it to ${label} (private)`}? (y/N)`;
      return setConfirm({ action: "projection", run: { action: "refresh", sessionId: id, projectionId: projection.id, ...(force ? { force } : {}) }, prompt });
    }

    // A picker whose session vanished (deleted elsewhere) closes without eating the key.
    const shellPickLive = shellPick && rows.some(r => r.session.id === shellPick.sessionId) ? shellPick : null;
    if (shellPick && !shellPickLive) setShellPick(null);
    if (shellPickLive) {
      const shellPick = shellPickLive;
      const last = shellPick.options.length - 1;
      if (input === "q" || key.escape) { setShellPick(null); return; }
      if (key.downArrow || input === "j") return setShellPick({ ...shellPick, cursor: Math.min(shellPick.cursor + 1, last) });
      if (key.upArrow || input === "k") return setShellPick({ ...shellPick, cursor: Math.max(shellPick.cursor - 1, 0) });
      const option = shellPick.options[Math.min(shellPick.cursor, last)];
      if (!option) return;
      const workspace = optionWorkspace(option);
      if (key.return || input === "e") {
        const open = key.return ? "shell" : "edit";
        setShellPick(null);
        if (option.kind === "pr") onLaunch({ kind: "manual", sessionId: shellPick.sessionId, project: option.project, prId: option.pr.id, primary: true, open });
        else if (workspace && workspace.worktree_path === primaryWorktreePath(shellPick.sessionId, option.project)) onLaunch({ kind: "manual", sessionId: shellPick.sessionId, project: option.project, primary: true, open });
        else if (workspace) onLaunch({ kind: open, path: workspace.worktree_path!, agentId: workspace.id });
        else onLaunch({ kind: "manual", sessionId: shellPick.sessionId, project: option.project, open });
        return exit();
      }
      if (input === "D") {
        if (!workspace) return;
        const prs = listSessionPrs(shellPick.sessionId);
        const authored = prs.find(p => p.agent_id === workspace.id && (p.state === "open" || p.state === "draft"));
        if (authored) return setRowStatus(shellPick.sessionId, "info", `PR #${authored.number ?? "?"} was opened from ${workspace.id}; close it first`);
        const repo = config?.projects.find(p => p.name === workspace.project_name)?.path;
        const risk = manualWorkspaceRisk(workspace, prs, repo);
        return setConfirm({ action: "discard", sessionId: shellPick.sessionId, agentId: workspace.id,
          label: `${workspaceLabel(workspace, prs)}${workspace.session_pr_id ? ` workspace ${workspace.id}` : ""}`,
          risk: workspaceAtRisk(risk) ? describeWorkspaceRisk(risk) : [] });
      }
      return;
    }

    // PR actions menu: a target step (skipped for a single PR), then an action step.
    // Like the README menu it swallows every key and closes after any action,
    // including a refused one, so it never lingers behind a notice.
    if (prPick) {
      const view = rows.find((r) => r.session.id === prPick.sessionId);
      if (input === "q" || key.escape || !view) { setPrPick(null); setGlobal("info", "cancelled"); return; }
      if (prPick.step === "target") {
        const last = view.prs.length; // row 0 is "All PRs"
        if (key.downArrow || input === "j") return setPrPick({ ...prPick, cursor: Math.min(prPick.cursor + 1, last) });
        if (key.upArrow || input === "k") return setPrPick({ ...prPick, cursor: Math.max(prPick.cursor - 1, 0) });
        if (key.return) {
          const pr = view.prs[prPick.cursor - 1];
          setPrPick({ ...prPick, step: "action", target: pr ? pr.id : "all", cursor: 0 });
        }
        return;
      }
      if (key.downArrow || input === "j") return setPrPick({ ...prPick, cursor: Math.min(prPick.cursor + 1, PR_ACTIONS.length - 1) });
      if (key.upArrow || input === "k") return setPrPick({ ...prPick, cursor: Math.max(prPick.cursor - 1, 0) });
      const action: PrAction | undefined = key.return ? PR_ACTIONS[prPick.cursor]!.key
        : PR_ACTIONS.find((a) => a.key === input)?.key;
      if (!action) return;
      setPrPick(null);
      runPrAction(view, prPick.target, action);
      return;
    }

    // Agent picker: output and editing both hand the terminal to a child process.
    if (mode === "agents") {
      const agents = pickerView?.shownAgents ?? [];
      if (input === "q" || key.escape || !pickerView) return setMode("list");
      if (input === "n") return openShellPick(pickerView.session.id);
      if (key.downArrow || input === "j") return setAgentCursor((c) => Math.min(c + 1, Math.max(0, agents.length - 1)));
      if (key.upArrow || input === "k") return setAgentCursor((c) => Math.max(c - 1, 0));
      if (input === "e") {
        const a = agents[Math.min(agentCursor, agents.length - 1)];
        if (!a) return;
        const target = resolveEditTarget(pickerView.agents, a.id, existsSync, {});
        if (!target.ok) {
          if (target.reason === "running") setConfirm({ action: "edit", agentId: a.id, path: a.worktree_path! });
          else setRowStatus(pickerView.session.id, "info", target.message);
          return;
        }
        onLaunch({ kind: "edit", path: target.path, agentId: a.id });
        return exit();
      }
      if (input === "a" || key.return) {
        const a = agents[Math.min(agentCursor, agents.length - 1)];
        if (a && screenshotAttachable(a)) {
          onLaunch({ kind: "screenshot", sessionId: a.session_id, agentId: a.id });
          return exit();
        }
        if (input === "a") return setRowStatus(pickerView.session.id, "info", a ? `${a.id} is not a pending or running verification session` : "no agent selected");
      }
      if (input === "x") {
        const a = agents[Math.min(agentCursor, agents.length - 1)];
        if (a && screenshotAttachable(a)) return setConfirm({ action: "stopScreenshot", sessionId: a.session_id, agentId: a.id });
        return setRowStatus(pickerView.session.id, "info", a ? `${a.id} is not a pending or running verification session` : "no agent selected");
      }
      if (key.return || input === "o" || input === "v") {
        const a = agents[Math.min(agentCursor, agents.length - 1)];
        if (!a) return;
        const target = agentViewTarget(a, existsSync);
        if (target.kind === "none") {
          setRowStatus(pickerView.session.id, "info", a.kind === "manual" ? `${a.id} is a workspace with no agent output · e to edit · T for a shell` : `agent ${a.id} has no output yet`);
          return;
        }
        if (target.kind === "follow") {
          onLaunch({ kind: "follow", agentId: a.id });
          return exit();
        }
        onLaunch({ kind: "output", ref: target.ref, title: `${a.id} (${a.runtime}:${a.model})` });
        return exit();
      }
      return;
    }

    if (layout === "inbox" && inboxTyping) {
      pendingPrefix.current = 0;
      if (key.escape) { setInboxTyping(null); setInboxText(""); return; }
      if (key.return) {
        if (inboxSelected?.session.awaiting_input_at) {
          const session = inboxSelected.session;
          const answer: SessionAnswer = inboxTyping === "feedback" ? { kind: "plan", accept: false, feedback: inboxText } : { kind: "text", text: inboxText };
          const result = answerSession(session.id, { reason: session.awaiting_reason!, awaitingAt: session.awaiting_input_at! }, answer);
          recordInboxAnswer(session.id, session.awaiting_input_at!, result);
        }
        setInboxTyping(null); setInboxText(""); return;
      }
      if (key.backspace || key.delete) { setInboxText(t => t.slice(0, -1)); return; }
      if (!key.ctrl && !key.meta && input) setInboxText(t => t + input.replace(/[\r\n]/g, " "));
      return;
    }
    if (inboxSplit || effectiveLayout === "board") {
      const chord = paneNavInput(input, key, navKeys, pendingPrefix.current, Date.now());
      pendingPrefix.current = chord.pendingAt;
      if (effectiveLayout === "board" && chord.focus) {
        const next = boardFocusMove(boardFocus, chord.focus, boardWide, lastLeft.current);
        if (next !== "inbox") lastLeft.current = next;
        setBoardFocus(next);
      } else if (chord.focus === "left" || chord.focus === "right") setInboxFocus(chord.focus === "right");
      if (chord.consumed && (effectiveLayout === "board" || !chord.focus || chord.focus === "left" || chord.focus === "right")) return;
    }
    if (effectiveLayout === "board" && key.tab) {
      const tiles: BoardFocus[] = boardWide ? ["sessions", "prs", "hold", "inbox"] : ["sessions", "prs", "hold"];
      const next = tiles[(tiles.indexOf(boardFocus) + (key.shift ? tiles.length - 1 : 1)) % tiles.length]!;
      if (next !== "inbox") lastLeft.current = next;
      setBoardFocus(next); return;
    }
    if (layout === "inbox" && key.tab) { if (inboxSplit) setInboxFocus(v => !v); return; }
    if (input === "l") return setMode("todos");
    if (input === "H" && remote.hosts.length) return setMode("remote");
    if ((layout === "inbox" && (inboxFocus || !inboxSplit) || effectiveLayout === "board" && boardFocus === "inbox") && input !== "s" && input !== "q") {
      const session = inboxSelected?.session;
      if (input === "j" || key.downArrow || input === "k" || key.upArrow) {
        const index = Math.max(0, pendingInbox.findIndex(v => v.session.id === session?.id));
        const next = pendingInbox[Math.max(0, Math.min(pendingInbox.length - 1, index + (input === "j" || key.downArrow ? 1 : -1)))];
        if (next) { setInboxId(next.session.id); setCursorId(next.session.id); setInboxScroll(0); setInboxExpandedId(null); } return;
      }
      if (!session?.awaiting_input_at) return;
      const detail = inboxDetail(session);
      const screenshot = detail?.kind === "screenshot" ? detail : waitingScreenshot(inboxSelected!);
      if (screenshot && (input === "a" || detail?.kind === "screenshot" && (input === "o" || key.return))) { onLaunch({ kind: "screenshot", sessionId: session.id, agentId: screenshot.agentId }); exit(); return; }
      if (input === "o" || key.return) { onLaunch({ kind: "resume", id: session.id }); exit(); return; }
      if (input === " ") { setInboxExpandedId(v => v === session.id ? null : session.id); setInboxScroll(0); return; }
      if (key.ctrl && (input === "d" || input === "u")) { if (inboxExpandedId === session.id) setInboxScroll(v => Math.max(0, v + (input === "d" ? 5 : -5))); return; }
      if (detail?.kind === "screenshot") return;
      if (input === "n" && session.awaiting_reason === "plan") { setInboxTyping("feedback"); return; }
      if (input === "r" && (session.awaiting_reason === "error" || detail?.kind === "error")) { restartFromDashboard(session.id, true); return; }
      if (input === "r" && detail?.kind === "text") { setInboxTyping("reply"); return; }
      let answer: SessionAnswer | null = null;
      if (input === "y" && session.awaiting_reason === "plan") answer = { kind: "plan", accept: true };
      if (/^[1-9]$/.test(input) && session.awaiting_reason === "permission") answer = { kind: "permission", option: Number(input) };
      if (/^[1-9]$/.test(input) && detail?.kind === "ask") answer = { kind: "ask", option: Number(input) };
      if (answer) { const result = answerSession(session.id, { reason: session.awaiting_reason!, awaitingAt: session.awaiting_input_at }, answer); recordInboxAnswer(session.id, session.awaiting_input_at, result); }
      return;
    }
    if (effectiveLayout === "board" && boardFocus === "prs" && input !== "s" && input !== "q") {
      if (input === "j" || key.downArrow || input === "k" || key.upArrow) { const next = boardPrs[Math.max(0, Math.min(boardPrs.length - 1, prCursor + (input === "j" || key.downArrow ? 1 : -1)))]; if (next) setBoardPrId(next.pr.id); return; }
      if (!boardPr) return;
      if (input === "g") { setCursorId(boardPr.view.session.id); lastLeft.current = "sessions"; setBoardFocus("sessions"); return; }
      if (key.return) { setPrPick({ sessionId: boardPr.view.session.id, step: "action", target: boardPr.pr.id, cursor: 0 }); return; }
      if (["o", "c", "p", "R", "f", "S"].includes(input)) runPrAction(boardPr.view, boardPr.pr.id, (input === "S" ? "s" : input) as PrAction);
      return;
    }
    // Layout/range navigation is independent of the selected session.
    if (input === "s") {
      setInboxFocus(false); return setLayout(nextLayout(layout));
    }
    if (input === "[" || input === "]") {
      return setRange(current => {
        const index = RANGES.indexOf(current) + (input === "]" ? 1 : -1);
        return RANGES[Math.max(0, Math.min(RANGES.length - 1, index))]!;
      });
    }
    if (input === "t") return setTicketPick({ cursor: 0 });
    if (input === "q") return exit();
    if (input === "C") {
      onLaunch({ kind: "config" });
      exit();
      return;
    }
    if (effectiveLayout === "insights") return;
    // List mode.
    if (key.downArrow || input === "j") {
      const next = tileRows[Math.min(cursor + 1, tileRows.length - 1)];
      if (next) setCursorId(next.session.id);
    } else if (key.upArrow || input === "k") {
      const prev = tileRows[Math.max(cursor - 1, 0)];
      if (prev) setCursorId(prev.session.id);
    } else if (input === "z") {
      setShowArchived((v) => !v);
    } else if (input === "c") {
      runSessionAction(selected, "c");
    } else if (input === "O") {
      onLaunch({ kind: "ops" });
      exit();
    } else if (input === "S") {
      if (!selected) return setGlobal("info", "no session selected · c to create one");
      setSessionPick({ sessionId: selected.session.id, cursor: 0 });
    } else if (!selected) {
      return;
    } else if (input === " ") {
      setSessionExpandedId(v => v === selected.session.id ? null : selected.session.id); setSessionScroll(0);
    } else if (key.ctrl && (input === "d" || input === "u")) {
      if (sessionExpandedId === selected.session.id) setSessionScroll(v => Math.max(0, v + (input === "d" ? 5 : -5)));
    } else if (input === "o" || key.return) {
      // Hand the terminal to the interactive supervisor. Tearing down Ink and
      // launching the session happens in `runDashboard` once this unmounts — we just
      // record which session and exit.
      onLaunch({ kind: "resume", id: selected.session.id });
      exit();
    } else if (input === "T") {
      openShellPick(selected.session.id);
    } else if (input === "v") {
      // Opens even with no agents: `n` there opens the shell picker.
      setPickerId(selected.session.id);
      setAgentCursor(0);
      setMode("agents");
    } else if (input === "p") {
      if (selected.prs.length === 0) return setRowStatus(selected.session.id, "info", "no PRs yet");
      const only = selected.prs.length === 1 ? selected.prs[0]! : null;
      setPrPick({ sessionId: selected.session.id, step: only ? "action" : "target", target: only ? only.id : "all", cursor: 0 });
    } else if (input === "h" || input === "a" || input === "d" || input === "w") {
      runSessionAction(selected, input);

    }
  });

  const confirmText = confirm ? (confirm.action === "squash"
    ? `Squash ${confirm.label} onto ${confirm.base} and force-push? (y/n)`
    : confirm.action === "projection"
    ? confirm.prompt
    : confirm.action === "unlinkProjection"
    ? `Unlink ${confirm.projectionId}? The published page and local file are kept. (y/N)`
    : confirm.action === "discard"
    ? `Discard ${confirm.label}? ${confirm.risk.length ? `Loses ${confirm.risk.join(", ")}.` : "Nothing uncommitted or unpushed."} Removes its worktree and local branch; remote branches are kept. (y/N)`
    : confirm.action === "stopScreenshot"
    ? `Stop verification session ${confirm.agentId}? Unpublished attachments carry over to the next one. (y/N)`
    : confirm.action === "edit"
    ? `Agent ${confirm.agentId} is still running. Edit its worktree anyway? (y/N)`
    : confirm.action === "unboot"
      ? `Stop servers ${confirm.projects.join(", ") || "all"} in ${confirm.id}? (y/N)`
    : confirm.action === "steal"
      ? `Steal ${confirm.projects.join(", ")} from ${[...new Set(confirm.holders)].join(", ")}? (y/N)`
    : confirm.action === "document"
    ? `Remove document ${confirm.label} from ${confirm.sessionId}? (y/N)`
    : confirm.action === "delete"
    ? `Delete ${confirm.id} and its worktrees + artifacts${confirm.count ? `, and close ${confirm.count} open PR(s)` : ""}? This can't be undone. (y/N)`
    : confirm.action === "archive"
    ? `Archive ${confirm.id} and close ${confirm.count} open PR(s)? (y/N)`
    : confirm.action === "restart"
      ? `Restart ${confirm.id}? Restarts the supervisor detached in tmux${confirm.count ? `, revives ${confirm.count} dropped agent(s)` : ""}${confirm.stale ? " · onto new Tack code (stale)" : ""}${confirm.midTurn ? " · interrupts the current turn" : ""}${confirm.planPending ? " · pending plan will be re-presented" : ""}. (y/N)`
    : confirm.action === "unarchive"
      ? `Unarchive ${confirm.id}${confirm.count ? ` and resume ${confirm.count} interrupted agent(s)` : ""}? (y/N)`
      : `Stop ${confirm.id} and its agents? (y/N)`) : null;

  if (createHostPick !== null) return <Picker hint="j/k move · enter choose · esc/q cancel"><Text bold>Create session · choose host</Text>{["local", ...(config?.hosts ?? []).map(h => h.name)].map((host, i) => <Text key={host} color={i === createHostPick ? "cyan" : undefined}>{i === createHostPick ? "❯ " : "  "}{host}</Text>)}</Picker>;
  if (frontendPick) return <Picker hint="j/k move · enter open · a open all · esc/q cancel"><Text bold>Open app · {frontendPick.sessionId}</Text>{frontendPick.apps.map((app, i) => <Text key={app.project} color={i === frontendPick.cursor ? "cyan" : undefined}>{i === frontendPick.cursor ? "❯ " : "  "}{app.project} · {app.url}</Text>)}</Picker>;

  if (bootPick) return <Picker hint="j/k move · enter choose · esc/q cancel"><Text bold>Boot {bootPick.session} · choose a worktree for {bootPick.groups[0]!.project}</Text>{bootPick.groups[0]!.agents.map((a, i) => { const prs = rows.find(r => r.session.id === bootPick.session)?.prs ?? []; const number = (prs.find(p => p.id === a.session_pr_id) ?? prs.find(p => p.agent_id === a.id))?.number; return <Text key={a.id} color={i === bootPick.cursor ? "cyan" : undefined}>{i === bootPick.cursor ? "❯ " : "  "}{a.id} · {a.kind ?? "worker"} · {a.branch ?? "unknown branch"}{number != null ? ` · #${number}` : ""} · {a.worktree_path}</Text>; })}</Picker>;

  if (personaPick) return <Picker hint="j/k move · enter review · esc/q cancel"><Text bold>Review {personaPick.sessionId}{personaPick.prId ? ` · #${rows.find(r => r.session.id === personaPick.sessionId)?.prs.find(p => p.id === personaPick.prId)?.number ?? "?"}` : ""} · choose a persona</Text>{personaPick.options.map((p, i) => <Text key={p} color={i === personaPick.cursor ? "cyan" : undefined}>{i === personaPick.cursor ? "❯ " : "  "}{p}</Text>)}</Picker>;

  const sessionPickView = sessionPick ? rows.find(r => r.session.id === sessionPick.sessionId) : undefined;
  const frontendCount = config && sessionPickView ? bootedFrontends(config, sessionPickView.session.id).length : 0;
  if (sessionPick && sessionPickView) return <Picker hint="j/k move · enter select · c/m/D/L/r/b/w/h/f/x/a/d · esc/q cancel"><Text bold>Session actions · {sessionPickView.session.id} · {sessionPickView.session.status}</Text>{SESSION_ACTIONS.map((a, i) => {
    const current = i === sessionPick.cursor;
    const label = a.key === "b" ? `Servers… (${sessionPickView.boots.length} running)` : a.key === "L" ? `Documents… (${sessionPickView.documents.length})` : a.key === "w" && frontendCount > 1 ? `Open app in browser (${frontendCount})` : a.key === "m" ? `View amendments (${sessionPickView.amendments.length})` : a.key === "h" ? (sessionPickView.session.status === "on_hold" ? "Unhold (turns PR auto-fix on)" : "Hold (turns PR auto-fix off)") : a.key === "f" ? `PR auto-fix: ${sessionPickView.session.pr_fix_enabled ? "on → turn off" : "off → turn on"}` : a.key === "a" ? (sessionPickView.session.status === "archived" ? "Unarchive" : "Archive") : a.label;
    const disabled = (a.key === "w" && !frontendCount) || (a.key === "m" && !sessionPickView.amendments.length) || ((a.key === "r" || a.key === "h" || a.key === "f") && sessionPickView.session.status === "archived");
    return <Text key={a.key} color={current ? "cyan" : undefined} dimColor={disabled}>{current ? "❯ " : "  "}{a.key}  {label}</Text>;
  })}</Picker>;
  if (ticketPick) return <Picker hint="j/k move · enter select · o/t/c · esc/q cancel"><Text bold>Ticket actions{selected ? ` · ${selected.session.id}` : ""}</Text>{(selected?.tickets ?? []).slice(0, Math.max(1, size.rows - 10)).map((t) => {
    const { glyph, color } = ticketStatusDisplay(t.status_category);
    return <Text key={t.id} wrap="truncate">{"  "}{t.key} <Text color={color}>{glyph} {t.status ?? "?"}</Text>{t.title ? <Text dimColor>{"  "}{oneLine(t.title, 60)}</Text> : null}</Text>;
  })}{(selected?.tickets.length ?? 0) > Math.max(1, size.rows - 10) ? <Text dimColor>{"  "}+{selected!.tickets.length - Math.max(1, size.rows - 10)} more</Text> : null}{TICKET_ACTIONS.map((a, i) => {
    const current = i === ticketPick.cursor;
    return <Text key={a.key} color={current ? "cyan" : undefined} dimColor={a.key === "o" && !selected?.tickets.length}>{current ? "❯ " : "  "}{a.key}  {a.label}{a.key === "o" ? ` (${selected?.tickets.length ?? 0})` : ""}</Text>;
  })}</Picker>;

  const serverPickView = serverPick ? rows.find(r => r.session.id === serverPick.sessionId) : undefined;
  if (serverPick && serverPickView) {
    const status = sessionStatus.get(serverPick.sessionId);
    const cursor = Math.max(0, Math.min(serverPick.cursor, serverPickView.servers.length - 1));
    if (serverPick.logCursor !== undefined) {
      const server = serverPickView.servers[cursor];
      const logs = server ? ["main", ...server.workers.map(w => w.name)] : [];
      return <Picker hint="j/k move · enter open · esc back"><Text bold>Logs · {server?.project}</Text>{logs.map((name, i) => <Text key={name} color={i === serverPick.logCursor ? "cyan" : undefined}>{i === serverPick.logCursor ? "❯ " : "  "}{name}</Text>)}</Picker>;
    }
    return <Picker hint="j/k move · b/B boot · r/R restart · x/X stop · o open · c copy · l log · p health · esc/q close">
      <Text bold>Servers · {serverPick.sessionId}</Text>
      {!serverPickView.servers.length ? <Text dimColor>No boot-configured projects in this session · add boot to a project in your Tack config</Text> : null}
      {serverPickView.servers.map((s, i) => <Text key={s.project} color={i === cursor ? "cyan" : undefined} wrap="truncate">{i === cursor ? "❯ " : "  "}{s.project}  <Text color={serverColor(s.state)}>{serverGlyph(s.state)} {s.state}</Text>{s.workers.map(w => ` ${w.name} ${w.alive ? "●" : "⚠"}`)}  {serverPick.health[s.project] == null ? "" : serverPick.health[s.project] ? "✓" : "✗"}  {s.url ?? ""}  {s.agentId ?? (s.dependencyCheckout ? "default branch" : "")}  {s.startedAt ? `up ${turnElapsed(s.startedAt)}` : ""}</Text>)}
      {status ? <StatusLine status={status} frame={frame} /> : null}
      {confirmText ? <Text color="yellow">{confirmText}</Text> : null}
    </Picker>;
  }

  const docPickView = docPick ? rows.find(r => r.session.id === docPick.sessionId) : undefined;
  if (docPick && docPickView) {
    const docs = docPickView.documents;
    const cursor = Math.max(0, Math.min(docPick.cursor, docs.length - 1));
    const status = sessionStatus.get(docPick.sessionId);
    return <Picker hint={docPick.adding !== null ? "enter link · esc cancel" : "j/k move · a add · o/enter open · x remove · esc/q close"}>
      <Text bold>Documents · {docPick.sessionId}</Text>
      {docs.length === 0 ? <Text dimColor>No documents linked · a to add a URL or file path</Text> : null}
      {docs.map((d, i) => <Text key={d.id} color={i === cursor ? "cyan" : undefined} wrap="truncate">{i === cursor ? "❯ " : "  "}{d.kind.padEnd(10)} {documentLabel(d)}  <Text dimColor>{documentLocation(d)}</Text></Text>)}
      {docPick.adding !== null ? <Text>Add document (URL or file path): {docPick.adding}<Text inverse> </Text></Text> : null}
      {status ? <StatusLine status={status} frame={frame} /> : null}
      {confirmText ? <Text color="yellow">{confirmText}</Text> : null}
    </Picker>;
  }

  if (projPick?.step === "connection") {
    const fallback = config ? defaultConnection(config).name : "";
    return <Picker hint="j/k move · enter or 1-9 select · esc/q cancel"><Text bold>Projections · {projPick.sessionId} · new · connection</Text>{(config ? connectionsOf(config) : []).map((c, i) => {
      const current = i === projPick.cursor;
      return <Text key={c.name} color={current ? "cyan" : undefined}>{current ? "❯ " : "  "}{i + 1}  {c.name} <Text dimColor>{c.kind}{c.name === fallback ? " · default" : ""}</Text></Text>;
    })}</Picker>;
  }

  if (projPick) {
    const projections = rows.find(r => r.session.id === projPick.sessionId)?.projections ?? [];
    return <Picker hint="j/k move · n new · r refresh · e edit · p republish · o open · c copy · x unlink · esc/q cancel"><Text bold>Projections · {projPick.sessionId}</Text>{projections.length ? projections.map((p, i) => {
      const current = i === Math.min(projPick.cursor, projections.length - 1);
      return <Text key={p.id} color={current ? "cyan" : undefined}>{current ? "❯ " : "  "}{p.connection}  {p.title ?? p.id}{hasHandEdits(p) ? " ✎" : ""}  <Text dimColor>{p.url ?? "(not published)"}</Text>{p.error ? <Text color="red">  {p.error.split("\n")[0]}</Text> : null}</Text>;
    }) : <Text dimColor>(none yet · n to create one)</Text>}</Picker>;
  }

  const warnings = [ghMissing ? "gh not found — PR status not updating" : "", jiraUnavailable ? "jira unavailable — ticket status not updating" : ""].filter(Boolean);
  const shownGlobal: RowStatus | null = globalStatus ?? (warnings.length ? { kind: "error", text: warnings.join(" · "), at: 0 } : null);
  const panelStatus = (sessionId: string): RowStatus | null => {
    const own = sessionStatus.get(sessionId);
    if (!own) return shownGlobal;
    return globalStatus && globalStatus.at > own.at ? globalStatus : own;
  };

  if (shellPick && rows.some(r => r.session.id === shellPick.sessionId)) return <ShellPickPanel pick={shellPick} status={panelStatus(shellPick.sessionId)} frame={frame} confirmText={confirmText} />;

  const prPickView = prPick ? rows.find((r) => r.session.id === prPick.sessionId) : undefined;
  if (prPick && prPickView) {
    if (prPick.step === "target") {
      return <Picker hint="j/k move · enter choose · esc/q cancel"><Text bold>PR actions · {prPickView.session.id} · choose a target</Text>
        <Text color={prPick.cursor === 0 ? "cyan" : undefined} wrap="truncate">{prPick.cursor === 0 ? "❯ " : "  "}All PRs ({prPickView.prs.length})</Text>
        {prPickView.prs.map((pr, i) => {
          const current = i + 1 === prPick.cursor;
          return <Text key={pr.id} color={current ? "cyan" : undefined} wrap="truncate">{current ? "❯ " : "  "}#{pr.number ?? "?"} <PrBadges pr={pr} watch={prPickView.prWatch[pr.id]} /> · {pr.project_name ?? "?"} · {pr.title ?? ""}</Text>;
        })}
      </Picker>;
    }
    const pr = prPick.target === "all" ? null : prPickView.prs.find((p) => p.id === prPick.target) ?? null;
    const fixOn = pr ? !!pr.pr_fix_enabled : !!prPickView.session.pr_fix_enabled;
    return <Picker hint="j/k move · enter select · o/c/p/R/f/s · esc/q cancel">
      <Text bold>{pr ? `PR actions · #${pr.number ?? "?"} · ${pr.title ?? ""}` : `PR actions · ${prPickView.session.id}`}</Text>
      {pr ? <Text>{pr.url}</Text> : null}
      {PR_ACTIONS.map((a, i) => {
        const current = i === prPick.cursor;
        const label = a.key === "f" ? `Auto-fix: ${fixOn ? "on → turn off" : "off → turn on"}` : a.label;
        return <Text key={a.key} color={current ? "cyan" : undefined} dimColor={a.single && !pr}>{current ? "❯ " : "  "}{a.key}  {label}</Text>;
      })}
    </Picker>;
  }

  if (mode === "agents" && pickerView) {
    return <AgentsPanel view={pickerView} cursor={Math.min(agentCursor, Math.max(0, pickerView.shownAgents.length - 1))} status={panelStatus(pickerView.session.id)} frame={frame} confirmText={confirmText} />;
  }

  if (mode === "amendments" && pickerView) {
    return (
      <AmendmentsPanel
        view={pickerView}
        cursor={Math.min(amendmentCursor, Math.max(0, pickerView.amendments.length - 1))}
        status={panelStatus(pickerView.session.id)}
        frame={frame}
      />
    );
  }

  if (mode === "todos") return <TodosPanel config={config} width={size.columns} height={size.rows} tmuxSessions={new Set(rows.filter(v => v.live).map(v => tmuxSessionName(v.session.id)))} onBack={() => setMode("list")} onOpen={id => { onLaunch({ kind: "resume", id }); exit(); }} />;

  if (mode === "remote") return <RemotePanel state={remote} configured={config?.hosts ?? []} options={remoteOptions} width={size.columns} height={size.rows} onBack={() => setMode("list")} onOpen={(id, host) => { onLaunch({ kind: "resume", id, host }); exit(); }} />;

  if (mode === "tickets") {
    return (
      <TicketsPanel
        entries={shownTickets}
        total={allTickets.length}
        filter={ticketFilter}
        typing={ticketTyping}
        cursor={ticketCursorIndex(shownTickets, ticketSel)}
        status={globalStatus ?? (jiraUnavailable ? { kind: "error", text: "jira unavailable — ticket status not updating", at: 0 } : null)}
        frame={frame}
        size={size}
      />
    );
  }

  const statRows = effectiveLayout === "board" ? rows.filter((v) => v.session.status !== "on_hold") : rows;
  const costRows = statRows.filter((v) => v.costReported);
  const totalCost = costRows.reduce((sum, v) => sum + v.cost, 0);
  const liveCount = statRows.filter((v) => v.live).length;
  const headerWorkingCount = statRows.filter((v) => v.working).length;
  const needsCount = statRows.filter((v) => v.needsInput).length;
  const unreadCount = statRows.filter((v) => v.unread).length;

  const keyHint = effectiveLayout === "board" ? boardFooterHint(boardFocus, boardWide, navKeys, Boolean(boardPr?.pr.pr_fix_enabled)) : dashboardFooterHint(layout, inboxSplit, inboxFocus, navKeys);
  const footer = [
    ...remote.hosts.map((h) => hostStatusLine(h, remote.sessions).slice(0, Math.max(1, size.columns - 1))),
    confirmText ?? (remote.hosts.length ? `${keyHint} · H remote` : keyHint),
  ];
  const split = effectiveLayout === "split" || inboxSplit;
  const sessionsPane = effectiveLayout === "list" || split;
  const headerParts = [
    `Tack · ${layout === "inbox" ? "inbox · " : split ? "" : `${effectiveLayout === "list" ? "list-only" : effectiveLayout} · `}${range} ${showArchived ? "(all)" : "(active)"} · ${statRows.length} session${statRows.length === 1 ? "" : "s"} · `,
    `${liveCount} live`, " · ", `${headerWorkingCount} working`, " · ",
    `${needsCount} need input`, " · ", `${unreadCount} unread`,
    ...(costRows.length > 0 ? [" · ", usd(totalCost), " ", "in flight"] : []),
  ];
  // Hard wrapping makes the measured width exact, even when counts/cost grow.
  const contentWidth = Math.max(1, listWidth - 2);
  const headerRows = sessionsPane ? Math.ceil(Bun.stringWidth(headerParts.join("")) / contentWidth) : 1;
  const statusRows = shownGlobal ? 1 : 0;
  const bodyBudget = dashboardBodyHeight(size.rows, size.columns, footer);
  const budget = Math.max(0, bodyBudget - (headerRows - 1) - statusRows - 2);
  const paneHeight = sessionsPane ? Math.min(bodyBudget + 1, budget + headerRows + statusRows + 2) : Math.max(0, bodyBudget - statusRows);
  const header = (
    <Text bold wrap={sessionsPane ? "hard" : "truncate"}>
      {headerParts[0]}<Text color="green">{headerParts[1]}</Text>{headerParts[2]}
      <Text color={headerWorkingCount > 0 ? "cyan" : undefined} dimColor={headerWorkingCount === 0}>{headerParts[3]}</Text>{headerParts[4]}
      <Text color={needsCount > 0 ? "yellow" : undefined} dimColor={needsCount === 0}>{headerParts[5]}</Text>{headerParts[6]}
      <Text color={unreadCount > 0 ? "blue" : undefined} dimColor={unreadCount === 0}>{headerParts[7]}</Text>{headerParts[8]}
      {costRows.length > 0 ? <><Text color="green">{headerParts[9]}</Text>{headerParts[10]}<Text dimColor>{headerParts[11]}</Text></> : null}
    </Text>
  );
  const globalLine = shownGlobal ? <StatusLine status={shownGlobal} frame={frame} /> : null;
  // Unselected sessions are always exactly one line, so only the cursor's expanded
  // block is built to size the window; every other row is built only if visible.
  const card = (v: View, available: number) => {
    const expanded = sessionExpandedId === v.session.id;
    const innerWidth = Math.max(1, contentWidth - 2);
    const full = sessionRowLines(v, true, frame, config, innerWidth, sessionStatus.get(v.session.id));
    const groups = [
      { label: "working", color: "cyan", count: v.shownAgents.filter(a => a.kind !== "manual" && !["done", "failed", "stopped"].includes(a.status)).length },
      { label: "done", color: "green", count: v.shownAgents.filter(a => a.kind !== "manual" && a.status === "done").length },
      { label: "failed", color: "red", count: v.shownAgents.filter(a => a.kind !== "manual" && a.status === "failed").length },
      { label: "stopped", color: "gray", count: v.shownAgents.filter(a => a.kind !== "manual" && a.status === "stopped").length },
      { label: "human", color: "blue", count: v.shownAgents.filter(a => a.kind === "manual").length },
    ];
    const body = expanded ? full.slice(1) : [
      ...wrapTitle(v.session.title ?? "", innerWidth - TITLE_INDENT.length, 2).map((line, i) => <Text key={i} dimColor>{TITLE_INDENT}{line}</Text>),
      <Text key="agents">{TITLE_INDENT}{v.shownAgents.length ? <>agents {v.shownAgents.length}{groups.filter(g => g.count).map(g => <Text key={g.label} color={g.color}> · {g.count} {g.label}</Text>)}</> : "no agents"}</Text>,
      ...(v.prs.length ? [<Text key="prs">{TITLE_INDENT}PRs {v.prs.length}{v.prs.map(pr => {
        const { glyph, color, label } = prStateDisplay(pr.state);
        return <React.Fragment key={pr.id}> · #{pr.number ?? "?"} <Text color={color}>{glyph} {label}</Text>{prHasConflicts(pr) && <Text color="red"> ⚠ conflicts</Text>}</React.Fragment>;
      })}</Text>] : []),
    ];
    const height = Math.min(Math.max(0, available), body.length + 4);
    const room = Math.max(0, height - 4);
    const overflow = body.length > room;
    let start = Math.min(sessionScroll, Math.max(0, body.length - Math.max(1, room - 1)));
    let shown = body;
    let above = 0, below = 0;
    if (overflow) {
      above = room > 0 ? start : 0;
      let capacity = Math.max(0, room - (above ? 1 : 0));
      if (start + capacity < body.length) capacity = Math.max(0, capacity - 1);
      shown = body.slice(start, start + capacity);
      below = room > (above ? 1 : 0) ? body.length - start - shown.length : 0;
    }
    const node = <Box borderStyle="round" borderColor="cyan" flexDirection="column" height={height} overflowY="hidden">
      {full[0] && React.cloneElement(full[0], { wrap: "truncate" })}
      {above > 0 && <Text dimColor wrap="truncate">↑ {above} more</Text>}
      {shown.map((line, i) => React.cloneElement(line, { key: i, wrap: "truncate" }))}
      {below > 0 && <Text dimColor wrap="truncate">↓ {below} more</Text>}
      <Text dimColor wrap="truncate">{TITLE_INDENT}{expanded ? `space collapse · ${overflow ? "ctrl-d/u scroll · " : ""}o open · v agents` : "space expand · o open · v agents"}</Text>
    </Box>;
    return { node, height };
  };
  const renderSessionWindow = (items: View[], index: number, active: View | undefined, available: number) => {
    const indicatorRoom = active && available >= 2 ? (index > 0 ? 1 : 0) + (index < items.length - 1 && available >= 3 ? 1 : 0) : 0;
    const selectedCard = active ? card(active, Math.max(0, available - indicatorRoom)) : null;
    const counts = items.map((_, i) => active && i === index ? selectedCard!.height : 1);
    const window = windowSessionLines(counts, index, Math.max(0, available));
    const lines: React.ReactNode[] = [];
    for (let i = 0, offset = 0; i < items.length && offset < window.end; offset += counts[i]!, i++) {
      if (offset + counts[i]! <= window.start) continue;
      if (active && i === index) lines.push(<React.Fragment key={i}>{selectedCard!.node}</React.Fragment>);
      else lines.push(...sessionRowLines(items[i]!, false, frame, config, contentWidth, sessionStatus.get(items[i]!.session.id)).map(line => React.cloneElement(line, { key: i, wrap: "truncate" })));
    }
    return <>{window.above > 0 && <Text dimColor wrap="truncate">↑ {window.above} more</Text>}{lines}{window.below > 0 && <Text dimColor wrap="truncate">↓ {window.below} more</Text>}</>;
  };
  const visibleLines = renderSessionWindow(rows, cursor, selected, budget);

  if (effectiveLayout === "board") {
    const sessions = rows.filter(v => v.session.status !== "on_hold");
    const hold = rows.filter(v => v.session.status === "on_hold");
    const height = Math.max(9, bodyBudget + 1);
    const holdIndex = Math.max(0, hold.findIndex(v => v.session.id === cursorId));
    const activeHold = boardFocus === "hold" ? hold[holdIndex] : undefined;
    const holdContent = activeHold ? hold.length - 1 + card(activeHold, height).height : hold.length;
    const sessionsChrome = 3 + Math.ceil(Bun.stringWidth(headerParts.join("")) / contentWidth) + statusRows;
    const heights = boardTileHeights(height, boardPrs.length + (boardPr?.pr.url ? 1 : 0) + (boardPr && sessionStatus.has(boardPr.view.session.id) ? 1 : 0), holdContent, boardFocus, sessionsChrome + 1);
    const renderSessions = (items: View[], tile: "sessions" | "hold", available: number) => {
      const index = Math.max(0, items.findIndex(v => v.session.id === cursorId));
      return renderSessionWindow(items, index, boardFocus === tile ? items[index] : undefined, available);
    };
    const prCounts = boardPrs.map((x, i) => i === prCursor ? 1 + (x.pr.url ? 1 : 0) + (sessionStatus.has(x.view.session.id) ? 1 : 0) : 1);
    const prWindow = windowSessionLines(prCounts, prCursor, heights[1] - 3);
    let prOffset = 0;
    const prLines = boardPrs.flatMap((entry, i) => {
      const offset = prOffset; prOffset += prCounts[i]!;
      if (offset >= prWindow.end || prOffset <= prWindow.start) return [];
      const { pr, view } = entry;
      const status = sessionStatus.get(view.session.id);
      const lines = [<Text key={pr.id} wrap="truncate" color={i === prCursor ? "cyan" : undefined}>{i === prCursor ? "› " : "  "}#{pr.number ?? "?"} <PrBadges pr={pr} watch={view.prWatch[pr.id]} /> · {pr.project_name ?? "?"} · {view.session.id} {pr.title ?? ""}</Text>];
      if (i === prCursor && pr.url) lines.push(<Text key={`${pr.id}-url`}>    <Text underline>{pr.url}</Text></Text>);
      if (i === prCursor && status) lines.push(<StatusLine key={`${pr.id}-status`} status={status} frame={frame} />);
      return lines.slice(Math.max(0, prWindow.start - offset), prWindow.end - offset);
    });
    return <Box flexDirection="column" maxHeight={Math.max(0, size.rows - 1)} overflowY="hidden">
      <Box flexDirection="row" height={height} flexShrink={0}>
        <Box flexDirection="column" width={listWidth}>
          <Pane focused={boardFocus === "sessions"} height={heights[0]}>{header}{globalLine}<Text bold>Sessions</Text>{sessions.length ? renderSessions(sessions, "sessions", heights[0] - sessionsChrome) : <Text dimColor>No sessions.</Text>}</Pane>
          <Pane focused={boardFocus === "prs"} height={heights[1]}><Text bold>Open PRs</Text>{boardPrs.length === 0 && <Text dimColor>No open PRs.</Text>}{prWindow.above > 0 && <Text dimColor>↑ {prWindow.above} more</Text>}{prLines}{prWindow.below > 0 && <Text dimColor>↓ {prWindow.below} more</Text>}</Pane>
          <Pane focused={boardFocus === "hold"} height={heights[2]}><Text bold>On hold</Text>{hold.length ? renderSessions(hold, "hold", heights[2] - 3) : <Text dimColor>No sessions on hold.</Text>}</Pane>
        </Box>
        {boardWide && <Pane focused={boardFocus === "inbox"} width={insightWidth} height={height}><Inbox screenshot={inboxSelected && inboxDetail(inboxSelected.session)?.kind !== "screenshot" ? waitingScreenshot(inboxSelected) : undefined} expanded={inboxExpandedId === inboxSelected?.session.id} items={pendingInbox.map(v => v.session)} selectedId={inboxSelected?.session.id ?? null} width={insightInner} height={height - 2} capture={inboxCapture} scroll={inboxScroll} status={inboxStatus && inboxStatus.id === inboxSelected?.session.id ? inboxStatus.text : ""} typing={inboxTyping ? inboxText : null} answeredIds={inboxAnsweredIdSet} /></Pane>}
      </Box>
      <Box marginTop={1} flexDirection="column" flexShrink={0}>{footer.flatMap(line => wrapFooter(line, size.columns)).map((line, i) => <Text key={i} wrap="truncate" color={confirmText ? "yellow" : hostStatusColor(line)} dimColor={!confirmText && !hostStatusColor(line)}>{line}</Text>)}</Box>
    </Box>;
  }

  return (
    <Box flexDirection="column" maxHeight={Math.max(0, size.rows - 1)} overflowY="hidden">
      {!sessionsPane && header}
      {!sessionsPane && globalLine}
      <Box flexDirection="row" height={paneHeight} flexShrink={0} overflowY="hidden">
        {sessionsPane && (
          <Pane focused={!inboxSplit || !inboxFocus} width={listWidth} flexShrink={0}>
            {header}
            {globalLine}
            {rows.length === 0 && <Text dimColor wrap="truncate">No sessions. Press c to create one.</Text>}
            {visibleLines}
          </Pane>
        )}
        {effectiveLayout === "inbox" && <Pane focused={!inboxSplit || inboxFocus} width={insightWidth} height={paneHeight}>
          <Inbox screenshot={inboxSelected && inboxDetail(inboxSelected.session)?.kind !== "screenshot" ? waitingScreenshot(inboxSelected) : undefined} expanded={inboxExpandedId === inboxSelected?.session.id} items={pendingInbox.map(v => v.session)} selectedId={inboxSelected?.session.id ?? null} width={insightInner} height={Math.max(0, paneHeight - 2)} capture={inboxCapture} scroll={inboxScroll} status={inboxSelectedAnsweredAt !== null && Date.now() - inboxSelectedAnsweredAt >= 3000 ? "still waiting · o to open" : inboxStatus && inboxStatus.id === inboxSelected?.session.id ? inboxStatus.text : ""} typing={inboxTyping ? inboxText : null} answeredIds={inboxAnsweredIdSet} />
        </Pane>}
        {(effectiveLayout === "split" || effectiveLayout === "insights") && (
          <Pane focused={effectiveLayout === "insights"} width={insightWidth} height={paneHeight}>
            <Insights stats={stats} width={insightInner} rows={size.rows} height={Math.max(0, paneHeight - 2)} full={effectiveLayout === "insights"} />
          </Pane>
        )}
      </Box>
      <Box marginTop={1} flexDirection="column" flexShrink={0}>
        {footer.flatMap(line => wrapFooter(line, size.columns)).map((line, i) => <Text key={i} wrap="truncate" color={confirmText ? "yellow" : hostStatusColor(line)} dimColor={!confirmText && !hostStatusColor(line)}>{line}</Text>)}
      </Box>
    </Box>
  );
}

function Pane({ focused, ...props }: React.ComponentProps<typeof Box> & { focused: boolean }) {
  return <Box borderStyle="round" borderColor={focused ? "cyan" : undefined} borderDimColor={!focused} flexDirection="column" overflowX="hidden" overflowY="hidden" {...props} />;
}

function Picker({ hint, children }: { hint: string; children: React.ReactNode }) {
  return <Box flexDirection="column"><Pane focused>{children}</Pane><Text dimColor>{hint}</Text></Box>;
}

function StatusLine({ status, frame }: { status: RowStatus; frame: number }) {
  return <Text color={renderStatus(status, frame).color} wrap="truncate">{statusLabel(status, frame)}</Text>;
}

/** The `T` shell picker: PR rows, existing workspaces, then "New scratch" rows. */
function ShellPickPanel({ pick, status, frame, confirmText }: {
  pick: { sessionId: string; options: ShellOption[]; cursor: number }; status: RowStatus | null; frame: number; confirmText: string | null;
}) {
  return (
    <Box flexDirection="column">
      <Pane focused>
        <Text bold>
          Shell in {pick.sessionId} <Text dimColor>choose a workspace</Text>
        </Text>
        {pick.options.map((o, i) => (
          <Text key={o.kind === "new" ? `new:${o.project}` : o.kind === "pr" ? `pr:${o.pr.id}` : o.workspace.id}>
            <Text color={i === pick.cursor ? "cyan" : undefined}>{i === pick.cursor ? "❯ " : "  "}</Text>
            <Text bold={o.kind !== "new"}>{o.label}</Text>
            {o.kind !== "new" && o.detail ? <Text dimColor> · {o.detail}</Text> : null}
          </Text>
        ))}
      </Pane>
      <Box marginTop={1} flexDirection="column">
        {status ? <StatusLine status={status} frame={frame} /> : null}
        {confirmText ? <Text color="yellow">{confirmText}</Text> : null}
        <Text dimColor>j/k move · enter shell · e editor · D discard workspace · esc/q cancel</Text>
      </Box>
    </Box>
  );
}

/** The agent picker shows worktree paths alongside output so the human can inspect or
 * edit; `n` opens the shell picker to start a workspace. */
function AgentsPanel({ view, cursor, status, frame, confirmText }: {
  view: View; cursor: number; status: RowStatus | null; frame: number; confirmText: string | null;
}) {
  return (
    <Box flexDirection="column">
      <Pane focused>
        <Text bold>
          Agents of {view.session.id} <Text dimColor>{view.session.title ?? ""}</Text>
        </Text>
        {view.shownAgents.length === 0 && <Text dimColor>No agents. Press n to open a workspace.</Text>}
        {view.shownAgents.map((a, i) => {
          const display = agentDisplayStatus(a);
          const target = agentViewTarget(a, existsSync);
          const runs = fixRunCount(a, view);
          return (
            <Text key={a.id}>
              <Text color={i === cursor ? "cyan" : undefined}>{i === cursor ? "❯ " : "  "}</Text>
              <Text bold>{a.id}</Text>
              {a.kind ? <Text color="cyan"> {agentLabel(a, view.prs)}</Text> : null}{" "}
              <Text color={display.color}>{display.label.padEnd(8)}</Text>
              {a.runtime ? (
                <Text dimColor>
                  {" "}
                  {a.runtime}:{a.model}{a.routed_model ? ` → ${a.routed_model}` : ""}
                </Text>
              ) : null}
              {a.cost_source != null ? <Text color="green"> {usd(a.cost)}{a.cost_source === "routed" ? <Text dimColor> (routed rates)</Text> : null}</Text> : null}
              {runs > 1 ? <Text color="yellow" dimColor> ×{runs} runs</Text> : null}
              <Text dimColor> {a.project_name}</Text>
              {target.kind !== "none" ? null : <Text dimColor> (no output)</Text>}
              {a.worktree_path ? <Text dimColor> {collapseHome(a.worktree_path)}</Text> : null}
            </Text>
          );
        })}
      </Pane>
      <Box marginTop={1} flexDirection="column">
        {status ? <StatusLine status={status} frame={frame} /> : null}
        {confirmText ? <Text color="yellow">{confirmText}</Text> : null}
        <Text dimColor>j/k move · enter/v view output · a attach verification session · x stop verification session · e edit worktree · n workspace shell · esc/q back</Text>
      </Box>
    </Box>
  );
}

/** The pending-amendments panel for one session: read each proposal, accept/reject. */
function AmendmentsPanel({ view, cursor, status, frame }: { view: View; cursor: number; status: RowStatus | null; frame: number }) {
  const selected = view.amendments[cursor];
  return (
    <Box flexDirection="column">
      <Pane focused>
        <Text bold>
          Amendments of {view.session.id} <Text dimColor>{view.session.title ?? ""}</Text>
        </Text>
        {view.amendments.length === 0 && <Text dimColor>No pending amendments.</Text>}
        {view.amendments.map((am, i) => (
          <Text key={am.id}>
            <Text color={i === cursor ? "cyan" : undefined}>{i === cursor ? "❯ " : "  "}</Text>
            <Text bold>{am.id}</Text>
            <Text dimColor> by {am.proposed_by}</Text>
          </Text>
        ))}
        {selected ? (
          <Box marginTop={1} flexDirection="column">
            <Text dimColor>Proposal {selected.id}:</Text>
            <Text>{readArtifact(selected.proposal_ref).trim() || "(empty proposal)"}</Text>
          </Box>
        ) : null}
      </Pane>
      <Box marginTop={1} flexDirection="column">
        {status ? <StatusLine status={status} frame={frame} /> : null}
        <Text dimColor>the supervisor adjudicates these · j/k move · esc/q back</Text>
      </Box>
    </Box>
  );
}

/** One (session, ticket) pair in the cross-session tickets view. A key linked to
 * several sessions gets one entry per session, since each is separate work.
 * `session` comes from the history query, so every entry has it; `view` is the
 * live dashboard row, present only while that session is on the main list. */
export interface TicketEntry {
  ticket: SessionJiraTicketRow;
  session: { id: string; title: string | null; status: SessionRow["status"]; created_at: string };
  view?: View;
}

/** Stable identity for a tickets-view entry across snapshots. */
function ticketEntryId(e: TicketEntry): string {
  return `${e.session.id}:${e.ticket.id}`;
}

/** Content fingerprint of the ticket history, so the 1s read only re-renders on a
 * visible change (a link, a status refresh, a session archived or retitled). */
function ticketsSignature(tickets: readonly JiraTicketWithSessionRow[]): string {
  return tickets
    .map((t) => `${t.id}/${t.session_status}/${t.session_title ?? ""}/${t.status ?? ""}/${t.status_category ?? ""}/${t.title ?? ""}/${t.url ?? ""}`)
    .join("|");
}

/** Open work first — in progress before to do — then done. */
function ticketSortWeight(category: string | null): number {
  if (category === "indeterminate") return 0;
  if (category === "done") return 2;
  return 1;
}

/** Every ticket in the history as a view entry, open work first and, inside each
 * status group, the newest link first. Sessions on screen get their live `View`
 * (for the needs-input/working/live badge); the rest render from the joined row. */
export function ticketEntries(tickets: readonly JiraTicketWithSessionRow[], rows: readonly View[]): TicketEntry[] {
  const views = new Map(rows.map((v) => [v.session.id, v]));
  return tickets
    .map(({ session_title, session_status, session_created_at, ...ticket }) => ({
      ticket,
      session: { id: ticket.session_id, title: session_title, status: session_status, created_at: session_created_at },
      view: views.get(ticket.session_id),
    }))
    .sort(
      (a, b) =>
        ticketSortWeight(a.ticket.status_category) - ticketSortWeight(b.ticket.status_category) ||
        b.ticket.created_at.localeCompare(a.ticket.created_at),
    );
}

/** The `f` cycle, in order. Buckets use Jira's stable status category, like the
 * glyphs: `indeterminate` = in progress, `new`/unknown = to do, `done` = done. */
export const TICKET_STATUS_FILTERS = ["all", "open", "in_progress", "todo", "done"] as const;
export type TicketStatusFilter = (typeof TICKET_STATUS_FILTERS)[number];

export interface TicketFilter {
  status: TicketStatusFilter;
  /** `a`: drop tickets whose session is archived (shown by default). */
  hideArchived: boolean;
  /** `/`: case-insensitive substring over ticket key/title and session id/title. */
  text: string;
}

export const DEFAULT_TICKET_FILTER: TicketFilter = { status: "all", hideArchived: false, text: "" };

export function nextTicketStatusFilter(current: TicketStatusFilter): TicketStatusFilter {
  return TICKET_STATUS_FILTERS[(TICKET_STATUS_FILTERS.indexOf(current) + 1) % TICKET_STATUS_FILTERS.length]!;
}

function matchesTicketStatus(category: string | null, status: TicketStatusFilter): boolean {
  switch (status) {
    case "all": return true;
    case "open": return category !== "done";
    case "in_progress": return category === "indeterminate";
    case "todo": return category !== "done" && category !== "indeterminate";
    case "done": return category === "done";
  }
}

/** Narrow entries by the view's filters, keeping their order. */
export function filterTicketEntries(entries: readonly TicketEntry[], filter: TicketFilter): TicketEntry[] {
  const needle = filter.text.trim().toLowerCase();
  return entries.filter((e) => {
    if (!matchesTicketStatus(e.ticket.status_category, filter.status)) return false;
    if (filter.hideArchived && e.session.status === "archived") return false;
    if (!needle) return true;
    return [e.ticket.key, e.ticket.title, e.session.id, e.session.title].some((field) => field?.toLowerCase().includes(needle));
  });
}

const TICKET_STATUS_LABELS: Record<TicketStatusFilter, string> = {
  all: "all", open: "open", in_progress: "in progress", todo: "to do", done: "done",
};

/** The active filters for the header, e.g. `status: open · archived hidden · "X"`; empty when none. */
export function describeTicketFilters(filter: TicketFilter): string {
  const parts: string[] = [];
  if (filter.status !== "all") parts.push(`status: ${TICKET_STATUS_LABELS[filter.status]}`);
  if (filter.hideArchived) parts.push("archived hidden");
  if (filter.text.trim()) parts.push(JSON.stringify(filter.text.trim()));
  return parts.join(" · ");
}

/** The pinned entry when it still exists, else the remembered index clamped. */
function ticketCursorIndex(entries: readonly TicketEntry[], sel: { id: string | null; index: number }): number {
  const pinned = sel.id ? entries.findIndex((e) => ticketEntryId(e) === sel.id) : -1;
  return pinned >= 0 ? pinned : Math.max(0, Math.min(sel.index, entries.length - 1));
}

/** The status text for an on-demand Jira poll. A missing `jira` block reads as "not
 * configured" rather than "unavailable", which would send the human hunting for
 * an auth problem that doesn't exist. Skips list a few keys, then a count. */
export function describeJiraPoll(config: TackConfig, res: JiraRefreshResult): string {
  if (res.unavailable) {
    return config.jira
      ? "Jira unavailable — check the jira config / Atlassian MCP auth"
      : "Jira isn't configured — add a `jira` block to your Tack config";
  }
  const skippedKeys = new Set(res.skipped.map((s) => s.key));
  const refreshed = new Set(res.tickets.map((t) => t.key).filter((k) => !skippedKeys.has(k))).size;
  let text = `Jira: refreshed ${refreshed} ticket(s)`;
  if (res.skipped.length > 0) {
    const shown = res.skipped.slice(0, 3).map((s) => `${s.key}: ${s.reason}`);
    const more = res.skipped.length - shown.length;
    text += ` · ${res.skipped.length} skipped (${shown.join(", ")}${more > 0 ? `, +${more} more` : ""})`;
  }
  return text;
}

/** Compact session state for a tickets-view row, in the main list's colors. */
function sessionBadge(v: View): React.ReactElement {
  if (v.needsInput) return <Text color="yellow">◆ needs input</Text>;
  if (v.unread) return <Text color="blue">✦ unread</Text>;
  if (v.working) return <Text color="cyan">working</Text>;
  if (v.live) return <Text color="green">● live</Text>;
  if (v.active) return <Text color="green">● agents running</Text>;
  return <Text color="gray">○ <Text dimColor>{v.session.status}</Text></Text>;
}

/** A tickets-view row's session state: the live badge while the session is on the
 * main list, else a static one from its stored status. An archived session that is
 * still live (or waiting on you) keeps a dim `archived` marker beside its badge. */
function ticketSessionBadge(e: TicketEntry): React.ReactElement {
  const marker = e.session.status === "archived" ? "archived" : e.session.status === "on_hold" ? "on hold" : null;
  if (e.view && (e.view.needsInput || e.view.unread || e.view.working || e.view.active)) {
    return <Text>{sessionBadge(e.view)}{marker ? <Text dimColor> {marker}</Text> : null}</Text>;
  }
  return <Text color="gray">○ <Text dimColor>{e.session.status === "on_hold" ? "on hold" : e.session.status}</Text></Text>;
}

const TICKETS_HINT = "j/k move · enter/o open ticket · g go to session · f status · a archived · / search · P poll Jira · esc/q back";
const TICKETS_TYPING_HINT = "type to filter · enter keep · esc clear";

/** Every Jira ticket linked to any existing session — archived ones included, and
 * independent of the main list's `z` — one row per (session, ticket), narrowed by
 * the view's own filters. Rows truncate to one line each and window around the
 * cursor inside the same body budget as the main list, so the panel fits the terminal. */
function TicketsPanel({ entries, total, filter, typing, cursor, status, frame, size }: {
  entries: TicketEntry[]; total: number; filter: TicketFilter; typing: boolean; cursor: number;
  status: RowStatus | null; frame: number; size: { columns: number; rows: number };
}) {
  const sessions = new Set(entries.map((e) => e.session.id)).size;
  const done = entries.filter((e) => e.ticket.status_category === "done").length;
  const filters = describeTicketFilters(filter);
  const footer = [typing ? `/${filter.text}▏  ${TICKETS_TYPING_HINT}` : TICKETS_HINT];
  const budget = Math.max(0, dashboardBodyHeight(size.rows, size.columns, footer) - (status ? 1 : 0) - 2);
  const window = windowSessionLines(entries.map(() => 1), cursor, budget);
  return (
    <Box flexDirection="column" maxHeight={Math.max(0, size.rows - 1)} overflowY="hidden">
      <Pane focused flexShrink={0}>
        <Text bold wrap="truncate">
          Jira tickets · {entries.length} of {total} · {sessions} session{sessions === 1 ? "" : "s"}
          {" · "}<Text color={done > 0 ? "green" : undefined} dimColor={done === 0}>{done} done</Text>
          {filters ? <Text color="cyan">{" · "}{filters}</Text> : null}
        </Text>
        {status ? <StatusLine status={status} frame={frame} /> : null}
        <Box flexDirection="column" height={budget} flexShrink={0} overflowY="hidden">
          {total === 0 && <Text dimColor wrap="truncate">No Jira tickets linked to any session.</Text>}
          {total > 0 && entries.length === 0 && <Text dimColor wrap="truncate">No tickets match the filters.</Text>}
          {window.above > 0 && <Text dimColor wrap="truncate">↑ {window.above} more</Text>}
          {entries.slice(window.start, window.end).map((e, offset) => {
            const i = window.start + offset;
            const { glyph, color } = ticketStatusDisplay(e.ticket.status_category);
            return (
              <Text key={ticketEntryId(e)} wrap="truncate">
                <Text color={i === cursor ? "cyan" : undefined}>{i === cursor ? "❯ " : "  "}</Text>
                <Text bold>{e.ticket.key}</Text>{" "}
                <Text color={color}>{glyph} {e.ticket.status ?? "?"}</Text>
                {e.ticket.title ? <Text dimColor>{"  "}{oneLine(e.ticket.title, 60)}</Text> : null}
                {"  "}<Text>{e.session.id}</Text>{" "}
                {ticketSessionBadge(e)}
                {e.session.title ? <Text dimColor>{"  "}{oneLine(e.session.title, 40)}</Text> : null}
              </Text>
            );
          })}
          {window.below > 0 && <Text dimColor wrap="truncate">↓ {window.below} more</Text>}
        </Box>
      </Pane>
      <Box marginTop={1} flexDirection="column" flexShrink={0}>
        {footer.flatMap((line) => wrapFooter(line, size.columns)).map((line, i) => <Text key={i} wrap="truncate" dimColor>{line}</Text>)}
      </Box>
    </Box>
  );
}

function workingLabel(v: View): string {
  const started = v.supervisorWorking ? v.session.supervisor_turn_started_at : null;
  const agents = v.agentsWorking ? ` · ${v.agentsWorking} agent${v.agentsWorking === 1 ? "" : "s"}` : "";
  return `working${started ? ` ${turnElapsed(started)}` : ""}${agents}`;
}

/** Compact duration of the supervisor's current turn, refreshed by spinner ticks. */
function turnElapsed(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const secs = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h${mins % 60}m`;
}

/** A coarse "N ago" from an ISO-UTC timestamp, for the live activity line. */
function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.round(mins / 60)}h ago`;
}

/** First non-empty line of a string, truncated with an ellipsis. */
function oneLine(s: string, max: number): string {
  const line = s.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Makes sure every active session with an open PR has a live PR watcher — the
 * restart path for watchers that exited (crash, reboot, `tack session stop`) or
 * sessions whose PRs predate PR watch. Best-effort and cheap: a pid liveness check
 * per session, and `spawnPrWatcher` is itself a no-op when disabled/already alive.
 */
function ensurePrWatchers(config: TackConfig, sessionIds: string[]): void {
  if (!config.prWatch.enabled) return;
  for (const id of sessionIds) {
    const s = getSession(id);
    if (!s || !isSessionOpen(s) || isAlive(s.pr_watch_pid)) continue;
    if (!(listSessionPrs(id).some(isWatchablePr) || hasUnresolvedDependencies(id))) continue;
    try {
      spawnPrWatcher(id, config);
    } catch {
      /* try again next refresh */
    }
  }
}

export function ensureJiraWatchers(config: TackConfig, sessionIds: string[]): void {
  for (const id of sessionIds) {
    try {
      const session = getSession(id);
      if (session && !isAlive(session.jira_watch_pid) && !jiraWatchFinished(id, config)) spawnJiraWatcher(id, config);
    } catch { }
  }
}

function fixRunCount(a: AgentRow, v: Pick<View, "fixRuns">): number {
  return a.kind === "pr_fix" && a.session_pr_id ? v.fixRuns[a.session_pr_id] ?? 0 : 0;
}

export function agentLabel(a: AgentRow, prs: SessionPrRow[]): string {
  if (a.kind === "manual") {
    const pr = prs.find(p => p.id === a.session_pr_id);
    if (!pr) return "workspace · scratch";
    const branch = pr.head_branch ?? a.branch;
    return branch == null ? "workspace" : `workspace · ${branch}`;
  }
  if (a.kind === "review") return `review:${a.persona ?? "?"}`;
  const pr = prs.find((p) => p.id === a.session_pr_id);
  if (a.kind === "screenshot") return `screenshot #${pr?.number ?? "?"}`;
  if (a.kind !== "pr_fix") return "Agent";
  return `pr-fix #${pr?.number ?? "?"}`;
}

/** Glyph + color shared by both PR render sites (expanded row, collapsed roll-up)
 *  so a given state always reads the same way. */
function prStateDisplay(state: string | null): { glyph: string; color: string; label: string } {
  if (state === "merged") return { glyph: "✔", color: "magenta", label: "merged" };
  if (state === "open") return { glyph: "●", color: "green", label: "open" };
  if (state === "draft") return { glyph: "◌", color: "gray", label: "draft" };
  if (state === "closed") return { glyph: "✖", color: "red", label: "closed" };
  return { glyph: "·", color: "gray", label: state ?? "" };
}

export interface PrBadgeDisplay { glyph: string; color: string; label: string; dim?: boolean }

export function prCiDisplay(status: PrCiStatus | null): PrBadgeDisplay | null {
  if (status === "passing") return { glyph: "✔", color: "green", label: "passing" };
  if (status === "failing") return { glyph: "✖", color: "red", label: "failing" };
  if (status === "pending") return { glyph: "◌", color: "yellow", label: "pending" };
  if (status === "none") return { glyph: "–", color: "gray", label: "none", dim: true };
  return null;
}

export function prReviewDisplay(status: PrReviewStatus | null): PrBadgeDisplay | null {
  if (status === "approved") return { glyph: "✔", color: "green", label: "approved" };
  if (status === "changes_requested") return { glyph: "✖", color: "red", label: "changes requested" };
  if (status === "review_required") return { glyph: "◌", color: "yellow", label: "review required" };
  if (status === "none") return { glyph: "–", color: "gray", label: "no reviews", dim: true };
  return null;
}

export function allPrsMerged(prs: readonly SessionPrRow[]): boolean {
  return prs.length > 0 && prs.every((pr) => pr.state === "merged");
}

export function sessionDot(v: Pick<View, "needsInput" | "unread" | "active" | "prs">): { glyph: "●" | "○"; color: string } {
  const color = v.needsInput ? "yellow" : allPrsMerged(v.prs) ? "magenta" : v.unread ? "blue" : v.active ? "green" : "gray";
  return { glyph: color === "gray" ? "○" : "●", color };
}

/** Real merge conflicts, per GitHub's mergeability (refreshed by the PR poll) — not
 *  predicted cross-agent file collisions, so the badge clears once the PR's conflicts
 *  are resolved. Only open/draft PRs count: a merged or closed PR's status is moot. */
function prHasConflicts(pr: SessionPrRow): boolean {
  return pr.mergeable === "CONFLICTING" &&(pr.state === "open" || pr.state === "draft");
}

/** Compact per-session PR summary for the collapsed session line: all merged gets
 *  the confident magenta badge, a mix gets a neutral yellow fraction, and none
 *  merged yet is just a dim count — distinct from "gh not found" (see `ghMissing`). */
function prRollup(prs: SessionPrRow[]): React.ReactElement {
  const merged = prs.filter((pr) => pr.state === "merged").length;
  const total = prs.length;
  if (allPrsMerged(prs)) return <Text color="magenta">✔ {merged} merged</Text>;
  if (merged > 0) return <Text color="yellow">{`${merged}/${total} merged`}</Text>;
  return <Text dimColor>{`${total} PR${total === 1 ? "" : "s"}`}</Text>;
}

/** Glyph + color for a ticket, keyed on Jira's stable status *category* rather than
 *  the per-project workflow name ("In Review", "QA", …), so every project's tickets
 *  read the same way: to do = gray ○, in progress = yellow ●, done = green ✔
 *  (green, not PR-merged magenta, so "ticket done" and "PR merged" stay distinct). */
function ticketStatusDisplay(category: string | null): { glyph: string; color: string } {
  if (category === "done") return { glyph: "✔", color: "green" };
  if (category === "indeterminate") return { glyph: "●", color: "yellow" };
  if (category === "new") return { glyph: "○", color: "gray" };
  return { glyph: "·", color: "gray" };
}

/** Compact per-session ticket summary for the collapsed line, mirroring `prRollup`:
 *  all done is the green badge, some done a yellow fraction, none a dim count. */
function ticketRollup(tickets: SessionJiraTicketRow[]): React.ReactElement {
  const done = tickets.filter((t) => t.status_category === "done").length;
  const total = tickets.length;
  if (done === total) return <Text color="green">✔ {done} done</Text>;
  if (done > 0) return <Text color="yellow">{`${done}/${total} done`}</Text>;
  return <Text dimColor>{`${total} ticket${total === 1 ? "" : "s"}`}</Text>;
}

// Alternate-screen-buffer controls: the dashboard renders on its own full screen and
// restores the prior terminal contents (scrollback intact) on exit. Ink has no
// built-in alt-screen, so we drive the escape sequences ourselves.
const ALT_SCREEN_ENTER = "[?1049h";
const ALT_SCREEN_EXIT = "[?1049l";

/** The pager invocation for viewing an agent's output file on the normal screen,
 * honoring $PAGER and defaulting to `less -R` (so ANSI in the output renders). */
function pagerInvocation(ref: string): { command: string; args: string[] } {
  const raw = process.env.PAGER?.trim();
  const parts = raw ? raw.split(/\s+/) : ["less", "-R"];
  return { command: parts[0]!, args: [...parts.slice(1), ref] };
}

/**
 * Renders the live dashboard on a full-screen alternate buffer, resolving when the
 * user quits. Leaving the dashboard hands the terminal to a child on the normal
 * screen (so it keeps real scrollback), then re-enters the dashboard when the child
 * exits. Hand-offs: enter/o resumes the selected session's supervisor (and
 * stamps `last_seen_at` so its unread badge clears), c creates a fresh one,
 * v follows live agents or pages their output, e edits a worktree, T opens a shell in a
 * workspace (creating one first when asked), and C edits config then refreshes
 * sessions onto the validated config.
 */
export async function runDashboard(): Promise<void> {
  quietRuntimeDriftWarnings();
  let config = await loadConfig().catch(() => null);
  let pendingNotice = "";
  for (;;) {
    let launch: Launch | undefined;
    process.stdout.write(ALT_SCREEN_ENTER);
    try {
      const app = render(<Dashboard config={config} initialNotice={pendingNotice} onLaunch={(l) => (launch = l)} />);
      await app.waitUntilExit();
    } finally {
      // Always restore the normal screen — whether quitting, opening a session, or
      // if render throws — so we never strand the terminal in the alt buffer.
      process.stdout.write(ALT_SCREEN_EXIT);
    }
    if (!launch) {
      // Quit, not a hand-off: reap the Jira MCP server subprocess (if one was
      // started) so it doesn't outlive the dashboard.
      await closeJiraClient();
      return;
    }

    // Fully relinquish stdin before handing the terminal to the child. Ink turns raw
    // mode off and `unref`s stdin on unmount, but never *pauses* the stream — so this
    // process keeps reading the shared TTY. That races the child for input: the first
    // keypress meant for the child gets stolen here, and the child (e.g. a tmux
    // client), seeing its terminal input yanked away, detaches back to the dashboard.
    // Pausing stops our read so the child owns the terminal; Ink re-arms stdin when
    // the dashboard re-renders after the child exits.
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        /* stdin may not support raw mode in every environment */
      }
    }
    process.stdin.pause();

    if (launch.kind === "config") {
      ensureConfigExists();
      const before = currentConfigVersion();
      const { command, args } = configEditorInvocation(CONFIG_PATH);
      await Bun.spawn([command, ...args], { env: dashboardChildEnv(launch.kind), stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
      if (currentConfigVersion() === before) {
        pendingNotice = "config unchanged";
        continue;
      }
      const formatting = await formatConfigFile();
      let newConfig: TackConfig;
      try {
        newConfig = await loadConfig();
      } catch (err) {
        pendingNotice = `config has errors: ${err instanceof Error ? err.message : String(err)} — sessions not refreshed`;
        continue;
      }
      config = newConfig;
      console.log("Refreshing sessions onto new config…");
      const results = await refreshAllStaleSessions(config);
      const count = (status: string) => results.filter(result => result.status === status).length;
      const blocked = count("blocked");
      const failed = count("error");
      pendingNotice = `config saved · refreshed ${count("refreshed")} session(s)`
        + (blocked ? ` · ${blocked} blocked (restart with r)` : "")
        + (failed ? ` · ${failed} failed` : "")
        + (formatting.error ? ` · not formatted: ${formatting.error.split(/\r?\n/)[0]}` : "");
      continue;
    }

    if (launch.kind === "manual") {
      // Created here, on the normal screen, so the fetch's wait is visible; then it
      // takes exactly the `shell` or `e` path below.
      const prId = launch.prId;
      console.log(`Creating a ${prId ? "PR" : "scratch"} workspace for ${launch.project}…`);
      try {
        if (!config) throw new Error("config is unavailable");
        const pr = prId ? listSessionPrs(launch.sessionId).find(p => p.id === prId) : undefined;
        if (prId && !pr) throw new Error("The selected PR no longer exists");
        const created = launch.primary ? openManualPrimary(config, launch.sessionId, launch.project, pr) : createManualWorkspace(config, launch.sessionId, launch.project, pr);
        pendingNotice = `${workspaceLabel(created, pr ? [pr] : [])} workspace · ${collapseHome(created.worktree_path!)}`;
        const target = { path: created.worktree_path!, agentId: created.id };
        launch = launch.open === "shell" ? { kind: "shell", ...target } : { kind: "edit", ...target };
      } catch (err) {
        pendingNotice = `could not create a workspace: ${err instanceof Error ? err.message : String(err)}`;
        continue;
      }
    }

    if (launch.kind === "shell" || launch.kind === "edit") {
      const agent = getAgent(launch.agentId);
      const ran = agent?.kind === null || agent?.kind === "review";
      // A worker's own lock must not admit the editor: closing it would release the running agent's lock.
      if (agent && launch.path === primaryWorktreePath(agent.session_id, agent.project_name) && (ran || getPrimaryLock(agent.session_id, agent.project_name)?.holder_agent_id !== agent.id)) {
        try {
          if (!config) throw new Error("config is unavailable");
          const manual = openManualPrimary(config, agent.session_id, agent.project_name, undefined, agent);
          launch.path = manual.worktree_path!;
          launch.agentId = manual.id;
        } catch (err) { pendingNotice = `could not open primary: ${err instanceof Error ? err.message : String(err)}`; continue; }
      }
    }
    if (launch.kind === "shell") {
      const agent = getAgent(launch.agentId);
      if (!agent) { pendingNotice = `${launch.agentId} no longer exists`; continue; }
      const parked = await runWorkspaceShell(agent, listSessionPrs(agent.session_id), launch.path, "dashboard", launch.path === primaryWorktreePath(agent.session_id, agent.project_name) ? false : config?.dashboard.shellInTmux);
      if (!parked) releasePrimaryLock(agent.session_id, agent.project_name, agent.id);
      try { pendingNotice = shellExitNotice(agent, listSessionPrs(agent.session_id), undefined, parked); }
      catch (err) { pendingNotice = `could not summarize ${agent.id}: ${(err as Error).message}`; }
      continue;
    }

    if (launch.kind === "projectionEdit") {
      const { command, args } = dashboardLaunchCommand(launch);
      const env: NodeJS.ProcessEnv = { ...dashboardChildEnv(launch.kind), TACK_RETURN_TO: "dashboard" };
      const useTmux = config?.dashboard.shellInTmux !== false && tmuxAvailable();
      const forwarded = Object.fromEntries(["TACK_RETURN_TO", "TACK_HOME", "PATH", "VISUAL", "EDITOR"].flatMap(k => env[k] ? [[k, env[k]!]] : []));
      await Bun.spawn(useTmux ? ["tmux", ...tmuxRunCommandArgs(`tack-${launch.projectionId}`, forwarded, [command, ...args])] : [command, ...args], {
        env: useTmux ? tmuxClientEnv(env) : env, stdin: "inherit", stdout: "inherit", stderr: "inherit",
      }).exited;
      const error = getProjection(launch.projectionId)?.error;
      if (error) pendingNotice = `${launch.projectionId}: ${error.split("\n")[0]}`;
      continue;
    }

    // Runs on the normal screen so the child keeps real scrollback.
    const { command, args } =
      launch.kind === "output"
        ? pagerInvocation(launch.ref)
        : launch.kind === "edit"
          ? editorInvocation(".")
        : launch.kind === "follow"
          ? selfCommand(["session", "follow", launch.agentId])
        : dashboardLaunchCommand(launch);
    const proc = Bun.spawn([command, ...args], {
      cwd: launch.kind === "edit" ? launch.path : undefined,
      env: dashboardChildEnv(launch.kind),
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    await proc.exited;
    if (launch.kind === "edit") {
      const agent = getAgent(launch.agentId);
      if (agent) {
        try { worktreeEditSummary(agent, listSessionPrs(agent.session_id), launch.path).forEach(line => console.log(line)); }
        catch (err) { console.error(`Could not summarize the worktree: ${(err as Error).message}`); }
      }
      let parked = false;
      if (agent && config?.dashboard.shellAfterEdit !== false) {
        parked = await runWorkspaceShell(agent, listSessionPrs(agent.session_id), launch.path, "dashboard", launch.path === primaryWorktreePath(agent.session_id, agent.project_name) ? false : config?.dashboard.shellInTmux);
        try { pendingNotice = shellExitNotice(agent, listSessionPrs(agent.session_id), undefined, parked); }
        catch (err) { pendingNotice = `could not summarize ${agent.id}: ${(err as Error).message}`; }
      }
      if (agent && !parked) releasePrimaryLock(agent.session_id, agent.project_name, agent.id);
    }
  }
}
