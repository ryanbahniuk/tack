import React, { useEffect, useRef, useState } from "react";
import { agentRole } from "../../db";
import { isManualWorkspace } from "../../db";
import { Box, Text } from "ink";
import type { Key } from "ink";
import { existsSync } from "node:fs";
import { collapseHome } from "../../paths";
import {
  getPrimaryLock,
  getSession,
  listAgents,
  listInterruptedAgents,
  listSessionDocumentsBySession,
  listSessionJiraTickets,
  listSessionPrs,
  isSessionOpen,
  type AgentRow,
} from "../../db";
import type { TackConfig } from "../../config/schema";
import { bootPickGroups } from "../../boot/pick";
import { bootWorkerUrl } from "../../boot/worker-url";
import { bootedFrontends, type SessionServer } from "../../boot";
import { describeJiraCheckOutcome, jiraWatchPass } from "../../jirawatch/watch";
import { spawnProjectionRun, type ProjectionRun } from "../../projection/runner";
import { hasHandEdits, hasLocalContent } from "../../projection/content";
import { unlinkProjection } from "../../projection";
import { connectionFor, connectionsOf, defaultConnection, publisherFor } from "../../publish";
import { startRemoteReview } from "../../session/review";
import { setPrFix } from "../../session/pr-fix";
import { documentLabel, documentLocation, linkSessionDocument, unlinkSessionDocument } from "../../session/documents";
import { editWorkspaceCandidates, resolveEditTarget } from "../../session/edit";
import { describeWorkspaceRisk, discardManualWorkspace, manualProjectCandidates, manualWorkspaceRisk, workspaceAtRisk } from "../../session/manual";
import { optionWorkspace, shellPickerOptions, workspaceLabel, workspaceMarker, type ShellOption } from "../../session/shell";
import { describeRestart, parkRestartedSupervisor, restartSession, selectAgentsToRevive } from "../../session/restart";
import { stopScreenshot } from "../../session/screenshot";
import { archiveSession, closableSessionPrs, closeSessionPrs, deleteSession, holdSession, stopSession, unarchiveSession, unholdSession } from "../../session/lifecycle";
import { refreshSessionPrs, fetchPrBody } from "../../projects/prs";
import { primaryWorktreePath, remoteDefaultBranch, squashCommitMessage, squashPrBranch } from "../../worktree/worktree";
import { prFixBusy, triggerPrWatch } from "../../prwatch/watch";
import { closeJiraClient, refreshSessionJiraTickets, resolveTicketUrl, type JiraRefreshResult } from "../../projects/jira";
import { screenshotAttachable } from "../../dashboard/launch";
import type { ViewHost } from "../../dashboard/host";
import type { DashboardState } from "../../dashboard/state";
import type { ViewName } from "../../dashboard/views";
import { openUrl } from "../open-url";
import { copyToClipboard } from "../clipboard";
import { PR_ACTIONS } from "../dashboard-focus";
import { SPINNER_FRAMES, clearExpired, clearStatus, hasBusyStatus, setStatus, statusExpired, type RowStatus, type StatusKind } from "../dashboard-status";
import type { View } from "./data";
import { PrBadges, agentViewTarget, oneLine, serverColor, serverGlyph, ticketStatusDisplay, turnElapsed } from "./format";
import { AgentsPanel, AmendmentsPanel, Picker, WorktreesPanel, StatusLine, type WorktreesPick } from "./components";
import { describeJiraPoll } from "./tickets-model";

const SESSION_ACTIONS = [
  { key: "c", label: "New session" }, { key: "v", label: "Agents…" }, { key: "T", label: "Worktrees…" }, { key: "m", label: "View amendments" },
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

export type PrAction = (typeof PR_ACTIONS)[number]["key"];

/** The `p` menu's state. `target` is "all" or a session PR id; the PR rows
 * themselves are re-read from the live view so flags and states stay current. */
interface PrPick {
  sessionId: string;
  step: "target" | "action";
  target: "all" | string;
  cursor: number;
}

/** A pending yes/no confirmation for stopping, deleting, or restoring work. */
type Confirm =
  | { action: "squash"; sessionId: string; prId: string; label: string; base: string }
  | { action: "stop"; id: string }
  | { action: "archive" | "delete"; id: string; count: number }
  | { action: "edit"; agentId: string; path: string; kind: "edit" | "shell" }
  | { action: "stopScreenshot"; sessionId: string; agentId: string }
  | { action: "discard"; sessionId: string; agentId: string; label: string; risk: string[] }
  | { action: "unarchive"; id: string; count: number }
  | { action: "restart"; id: string; count: number; planPending: boolean; stale: boolean; midTurn: boolean }
  | { action: "projection"; run: ProjectionRun; prompt: string }
  | { action: "unlinkProjection"; sessionId: string; projectionId: string }
  | { action: "unboot"; id: string; projects: string[] }
  | { action: "document"; sessionId: string; docId: string; label: string }
  | { action: "steal"; id: string; projects: string[]; agents: Record<string, string>; holders: string[]; operation: "boot" | "restart" };

export interface ActionContext {
  view: ViewName;
  config: TackConfig | null;
  host: ViewHost;
  rows: View[];
  refresh: () => void;
  selected: View | undefined;
  state: DashboardState;
  update: (patch: Partial<DashboardState>) => void;
  height: number;
  visible: boolean;
  initialNotice?: string;
}

export type SessionActions = ReturnType<typeof useSessionActions>;

export function useSessionActions({ view, config, host, rows, refresh, selected, state, update, height, visible, initialNotice = "" }: ActionContext) {
  const size = { rows: height };
  const [frame, setFrame] = useState(0);
  const [mode, setMode] = useState<"list" | "agents" | "amendments">("list");
  const [pickerId, setPickerId] = useState<string | null>(null);
  const [agentCursor, setAgentCursor] = useState(0);
  const [amendmentCursor, setAmendmentCursor] = useState(0);
  /** Persona chooser for the selected session. */
  const [personaPick, setPersonaPick] = useState<{ options: string[]; cursor: number; sessionId: string; prId?: string } | null>(null);
  /** The `p` PR actions menu; null when closed. */
  const [prPick, setPrPick] = useState<PrPick | null>(null);
  const [sessionPick, setSessionPick] = useState<{ sessionId: string; cursor: number } | null>(null);
  const [ticketPick, setTicketPick] = useState<{ cursor: number } | null>(null);
  const [serverPick, setServerPick] = useState<{ sessionId: string; cursor: number; health: Record<string, boolean | null>; logCursor?: number } | null>(null);
  const healthBusy = useRef(false);
  const [docPick, setDocPick] = useState<{ sessionId: string; cursor: number; adding: string | null } | null>(null);
  const [projPick, setProjPick] = useState<{ sessionId: string; cursor: number; step: "list" | "connection" } | null>(null);
  const [worktreesPick, setWorktreesPick] = useState<WorktreesPick | null>(null);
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
  const workingCount = rows.filter((v) => v.working).length;
  const animating = visible && (workingCount > 0 || hasBusyStatus(sessionStatus, globalStatus));
  useEffect(() => {
    if (!animating) return;
    const timer = setInterval(() => setFrame((f) => (f + 1) % SPINNER_FRAMES.length), 120);
    return () => clearInterval(timer);
  }, [animating]);
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      setSessionStatus((m) => clearExpired(m, now));
      setGlobalStatus((g) => (g && statusExpired(g, now) ? null : g));
    }, 1000);
    return () => clearInterval(timer);
  }, []);
  const notice = state.notice?.view === view ? state.notice : undefined;
  useEffect(() => {
    if (!notice) return;
    const status: RowStatus = { kind: "info", text: notice.text, at: notice.at };
    if (!statusExpired(status, Date.now())) setGlobalStatus(status);
  }, [notice?.at]);
  const usedJira = useRef(false);
  useEffect(() => () => { if (usedJira.current) void closeJiraClient(); }, []);
  const pickerView = rows.find((r) => r.session.id === pickerId);
  const refreshingJira = useRef(false);
  const pollJira = (cfg: TackConfig, ids: string[]): Promise<JiraRefreshResult | undefined> => {
    if (refreshingJira.current) {
      setGlobal("info", "Jira poll already in progress");
      return Promise.resolve(undefined);
    }
    refreshingJira.current = true;
    usedJira.current = true;
    setGlobal("busy", "polling Jira");
    return refreshSessionJiraTickets(cfg, ids)
      .then((res) => {
        update({ jiraUnavailable: Boolean(cfg.jira) && res.unavailable });
        setGlobal(res.unavailable ? "error" : "ok", describeJiraPoll(cfg, res));
        return res;
      })
      .catch((err) => {
        setGlobal("error", `Jira poll failed: ${(err as Error).message}`);
        return undefined;
      })
      .finally(() => {
        refreshingJira.current = false;
        refresh();
      });
  };

  const runBootWorker = (session: string, action: "boot" | "unboot" | "restart", agents: Record<string, string> = {}, projects?: string[], steal = false) => {
    if (!config) return;
    if (bootBusy) return setRowStatus(session, "info", "boot operation already running");
    setBootBusy(true);
    setRowStatus(session, "busy", action === "boot" ? "booting" : action === "restart" ? "restarting" : "unbooting");
    const worker = new Worker(bootWorkerUrl());
    worker.onmessage = (event: MessageEvent<{ progress?: string; error?: string; results?: import("../../boot").BootOutcome[] }>) => {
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
    const worker = new Worker(bootWorkerUrl());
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
            case "box": row("info", `watched on ${result.host} · polling is handled there`); break;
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

  const buildWorktreesPick = (sessionId: string, cursor = 0) => {
    const agents = listAgents(sessionId);
    const prs = listSessionPrs(sessionId);
    const markers: Record<string, string> = {};
    for (const a of agents) {
      if (!isManualWorkspace(a) || !a.worktree_path || !existsSync(a.worktree_path)) continue;
      try { markers[a.id] = workspaceMarker(manualWorkspaceRisk(a, prs)); } catch { /* marker is cosmetic */ }
    }
    const options = shellPickerOptions({ projects: config?.projects.map(p => p.name) ?? [], agents: agents.filter(a => !isManualWorkspace(a) || a.worktree_path !== primaryWorktreePath(sessionId, a.project_name)), prs, exists: existsSync, markers, primaryPath: project => primaryWorktreePath(sessionId, project) });
    const primaries: ShellOption[] = editWorkspaceCandidates(agents, existsSync).filter(a => a.worktree_path === primaryWorktreePath(sessionId, a.project_name)).map(a => {
      const lock = getPrimaryLock(sessionId, a.project_name);
      const pr = prs.find(p => p.id === a.session_pr_id);
      return { kind: "workspace", label: `primary · ${a.project_name}${pr ? ` · PR #${pr.number}` : ""} · ${lock ? `${lock.kind}: ${lock.holder_agent_id}` : "unlocked"}`, project: a.project_name, workspace: a, detail: [a.branch, a.worktree_path && collapseHome(a.worktree_path)].filter(Boolean).join(" · ") };
    });
    options.unshift(...primaries);
    const projects = manualProjectCandidates(config?.projects.map(p => p.name) ?? [], agents);
    return { sessionId, step: "list" as const, options, cursor: Math.max(0, Math.min(cursor, options.length - 1)), projects, projectCursor: 0 };
  };
  const openWorktreesPick = (sessionId: string) => {
    if (!config) return setGlobal("error", "config is unavailable");
    if (!config.projects.length) return setGlobal("info", "no projects configured");
    setWorktreesPick(buildWorktreesPick(sessionId));
  };

  const runSessionAction = (view: View | undefined, action: SessionAction) => {
    if (action === "c") { host.handoff({ kind: "create" }); return; }
    if (!view) return;
    switch (action) {
    case "v": setPickerId(view.session.id); setAgentCursor(0); setMode("agents"); break;
    case "T": openWorktreesPick(view.session.id); break;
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
    void pollJira(cfg, rows.map((v) => v.session.id)).then((res) => {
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
    if (action === "t") return openTickets();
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

  const restartFromDashboard = (id: string, inbox?: (text: string) => void) => {
    if (!config) {
      if (inbox) inbox("config is unavailable");
      else setGlobal("error", "config is unavailable");
      return;
    }
    const report = (kind: StatusKind, text: string) => {
      setRowStatus(id, kind, text);
      if (inbox) inbox(text);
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

  let openTickets = () => {};
  const setOpenTickets = (open: () => void) => { openTickets = open; };

  const handleModalKey = (input: string, key: Key): boolean => {
    let passed = false;
    (() => {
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
          if (worktreesPick) setWorktreesPick({ ...buildWorktreesPick(sessionId, worktreesPick.cursor), step: worktreesPick.step, projectCursor: worktreesPick.projectCursor });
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
          host.handoff({ kind: confirm.kind, path: confirm.path, agentId: confirm.agentId });
          setConfirm(null);
          return;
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
          const { resumedAgents } = unarchiveSession(confirm.id, config);
          update({ sessionId: confirm.id });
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
        if (key.return) { const log = logs[serverPick.logCursor]!; if (!log.logPath || !existsSync(log.logPath)) return setRowStatus(id, "info", "server log is missing"); host.handoff({ kind: "output", ref: log.logPath, title: `${server.project} ${log.name} boot log` }); }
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
      if (input === "l") { if (server.workers.length) return setServerPick({ ...serverPick, logCursor: 0 }); if (!server.logPath || !existsSync(server.logPath)) return setRowStatus(id, "info", "server log is missing"); host.handoff({ kind: "output", ref: server.logPath, title: `${server.project} boot log` }); }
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
      if (action === "e") { host.handoff({ kind: "projectionEdit", projectionId: projection.id }); return; }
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
    const worktreesPickLive = worktreesPick && rows.some(r => r.session.id === worktreesPick.sessionId) ? worktreesPick : null;
    if (worktreesPick && !worktreesPickLive) setWorktreesPick(null);
    if (worktreesPickLive) {
      const worktreesPick = worktreesPickLive;
      if (worktreesPick.step === "new") {
        const lastProject = worktreesPick.projects.length - 1;
        if (input === "q" || key.escape) return setWorktreesPick({ ...worktreesPick, step: "list" });
        if (key.downArrow || input === "j") return setWorktreesPick({ ...worktreesPick, projectCursor: Math.min(worktreesPick.projectCursor + 1, lastProject) });
        if (key.upArrow || input === "k") return setWorktreesPick({ ...worktreesPick, projectCursor: Math.max(worktreesPick.projectCursor - 1, 0) });
        const project = worktreesPick.projects[worktreesPick.projectCursor];
        if (project && (key.return || input === "e")) {
          setWorktreesPick(null);
          host.handoff({ kind: "manual", sessionId: worktreesPick.sessionId, project, open: key.return ? "shell" : "edit" });
        }
        return;
      }
      const last = worktreesPick.options.length - 1;
      if (input === "q" || key.escape) { setWorktreesPick(null); return; }
      if (input === "n") return setWorktreesPick({ ...worktreesPick, step: "new", projectCursor: 0 });
      if (key.downArrow || input === "j") return setWorktreesPick({ ...worktreesPick, cursor: Math.min(worktreesPick.cursor + 1, last) });
      if (key.upArrow || input === "k") return setWorktreesPick({ ...worktreesPick, cursor: Math.max(worktreesPick.cursor - 1, 0) });
      const option = worktreesPick.options[Math.min(worktreesPick.cursor, last)];
      if (!option) return;
      const workspace = optionWorkspace(option);
      if (key.return || input === "e") {
        const open = key.return ? "shell" : "edit";
        if (option.kind === "agent") {
          const target = resolveEditTarget(listAgents(worktreesPick.sessionId), option.agent.id, existsSync, {});
          if (!target.ok) {
            if (target.reason === "running") setConfirm({ action: "edit", agentId: option.agent.id, path: option.agent.worktree_path!, kind: open });
            else setRowStatus(worktreesPick.sessionId, "info", target.message);
            return;
          }
          setWorktreesPick(null);
          host.handoff({ kind: open, path: target.path, agentId: option.agent.id });
          return;
        }
        setWorktreesPick(null);
        if (option.kind === "pr") host.handoff({ kind: "manual", sessionId: worktreesPick.sessionId, project: option.project, prId: option.pr.id, primary: true, open });
        else if (workspace && workspace.worktree_path === primaryWorktreePath(worktreesPick.sessionId, option.project)) host.handoff({ kind: "manual", sessionId: worktreesPick.sessionId, project: option.project, primary: true, open });
        else host.handoff({ kind: open, path: workspace!.worktree_path!, agentId: workspace!.id });
        return;
      }
      if (input === "D") {
        if (!workspace || !isManualWorkspace(workspace)) return;
        const prs = listSessionPrs(worktreesPick.sessionId);
        const authored = prs.find(p => p.agent_id === workspace.id && (p.state === "open" || p.state === "draft"));
        if (authored) return setRowStatus(worktreesPick.sessionId, "info", `PR #${authored.number ?? "?"} was opened from ${workspace.id}; close it first`);
        const repo = config?.projects.find(p => p.name === workspace.project_name)?.path;
        const risk = manualWorkspaceRisk(workspace, prs, repo);
        return setConfirm({ action: "discard", sessionId: worktreesPick.sessionId, agentId: workspace.id,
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
      if (key.downArrow || input === "j") return setAgentCursor((c) => Math.min(c + 1, Math.max(0, agents.length - 1)));
      if (key.upArrow || input === "k") return setAgentCursor((c) => Math.max(c - 1, 0));
      if (input === "a" || key.return) {
        const a = agents[Math.min(agentCursor, agents.length - 1)];
        if (a && screenshotAttachable(a)) {
          host.handoff({ kind: "screenshot", sessionId: a.session_id, agentId: a.id });
          return;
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
          setRowStatus(pickerView.session.id, "info", isManualWorkspace(a) ? `${a.id} is a workspace with no agent output · S → T worktrees` : `agent ${a.id} has no output yet`);
          return;
        }
        if (target.kind === "follow") {
          host.handoff({ kind: "follow", agentId: a.id });
          return;
        }
        host.handoff({ kind: "output", ref: target.ref, title: `${a.id} (${a.runtime}:${a.model})` });
        return;
      }
      return;
    }

      passed = true;
    })();
    return !passed;
  };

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
    ? `Agent ${confirm.agentId} is still running. ${confirm.kind === "shell" ? "Open a shell in" : "Edit"} its worktree anyway? (y/N)`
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

  const warnings = [state.ghMissing ? "gh not found — PR status not updating" : "", state.jiraUnavailable ? "jira unavailable — ticket status not updating" : "", state.githubHostWarning ?? ""].filter(Boolean);
  const shownGlobal: RowStatus | null = globalStatus ?? (warnings.length ? { kind: "error", text: warnings.join(" · "), at: 0 } : null);
  const panelStatus = (sessionId: string): RowStatus | null => {
    const own = sessionStatus.get(sessionId);
    if (!own) return shownGlobal;
    return globalStatus && globalStatus.at > own.at ? globalStatus : own;
  };

  const renderModal = (): React.ReactElement | null => {
  if (frontendPick) return <Picker hint="j/k move · enter open · a open all · esc/q cancel"><Text bold>Open app · {frontendPick.sessionId}</Text>{frontendPick.apps.map((app, i) => <Text key={app.project} color={i === frontendPick.cursor ? "cyan" : undefined}>{i === frontendPick.cursor ? "❯ " : "  "}{app.project} · {app.url}</Text>)}</Picker>;

  if (bootPick) return <Picker hint="j/k move · enter choose · esc/q cancel"><Text bold>Boot {bootPick.session} · choose a worktree for {bootPick.groups[0]!.project}</Text>{bootPick.groups[0]!.agents.map((a, i) => { const prs = rows.find(r => r.session.id === bootPick.session)?.prs ?? []; const number = (prs.find(p => p.id === a.session_pr_id) ?? prs.find(p => p.agent_id === a.id))?.number; return <Text key={a.id} color={i === bootPick.cursor ? "cyan" : undefined}>{i === bootPick.cursor ? "❯ " : "  "}{a.id} · {agentRole(a) ?? "worker"} · {a.branch ?? "unknown branch"}{number != null ? ` · #${number}` : ""} · {a.worktree_path}</Text>; })}</Picker>;

  if (personaPick) return <Picker hint="j/k move · enter review · esc/q cancel"><Text bold>Review {personaPick.sessionId}{personaPick.prId ? ` · #${rows.find(r => r.session.id === personaPick.sessionId)?.prs.find(p => p.id === personaPick.prId)?.number ?? "?"}` : ""} · choose a persona</Text>{personaPick.options.map((p, i) => <Text key={p} color={i === personaPick.cursor ? "cyan" : undefined}>{i === personaPick.cursor ? "❯ " : "  "}{p}</Text>)}</Picker>;

  const sessionPickView = sessionPick ? rows.find(r => r.session.id === sessionPick.sessionId) : undefined;
  const frontendCount = config && sessionPickView ? bootedFrontends(config, sessionPickView.session.id).length : 0;
  if (sessionPick && sessionPickView) return <Picker hint="j/k move · enter select · c/v/T/m/D/L/r/b/w/h/f/x/a/d · esc/q cancel"><Text bold>Session actions · {sessionPickView.session.id} · {sessionPickView.session.status}</Text>{SESSION_ACTIONS.map((a, i) => {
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

  if (worktreesPick && rows.some(r => r.session.id === worktreesPick.sessionId)) return <WorktreesPanel pick={worktreesPick} status={panelStatus(worktreesPick.sessionId)} frame={frame} confirmText={confirmText} />;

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
    return <AgentsPanel showPlacement={(config?.hosts?.length ?? 0) > 0} view={pickerView} cursor={Math.min(agentCursor, Math.max(0, pickerView.shownAgents.length - 1))} status={panelStatus(pickerView.session.id)} frame={frame} confirmText={confirmText} />;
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

    return null;
  };
  const modal = renderModal();
  const zoomed = modal !== null || confirm !== null;
  const wasZoomed = useRef(false);
  useEffect(() => {
    if (zoomed === wasZoomed.current) return;
    wasZoomed.current = zoomed;
    host.setZoom(zoomed);
  }, [zoomed]);

  return {
    frame, modal, confirmText, sessionStatus, globalStatus, shownGlobal, handleModalKey, setOpenTickets,
    setGlobal, setRowStatus, pollJira, restartFromDashboard, runSessionAction, runTicketAction, runPrAction, openWorktreesPick,
    setPrPick, setSessionPick, setTicketPick,
  };
}
