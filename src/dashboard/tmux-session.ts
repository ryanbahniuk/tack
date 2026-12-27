import { createHash } from "node:crypto";
import type { spawnSync } from "node:child_process";
import { QUIET_RUNTIME_DRIFT_ENV, withoutQuietRuntimeDrift } from "../runtimes/resolve";
import { selfCommand } from "../process/self";
import { currentCodeVersion, currentConfigVersion } from "../process/version";
import { TACK_HOME } from "../paths";
import { tmuxCommand, TMUX_TACK_SOCKET } from "../session/tmux";
import type { Layout } from "../cli/inbox";
import { layoutPanes, nextFocus, type PaneSpec } from "./layout";
import { DASHBOARD_SESSION, DASHBOARD_WINDOW, VIEWS, viewSessionName, type ViewName, type WindowView } from "./views";

export interface TmuxDeps {
  spawn?: typeof spawnSync;
  self?: typeof selfCommand;
  env?: NodeJS.ProcessEnv;
  version?: () => string;
}

export interface Size { width: number; height: number }

const WINDOW = `=${DASHBOARD_SESSION}:${DASHBOARD_WINDOW}`;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const run = (deps: TmuxDeps, args: string[]) => tmuxCommand(args, deps.spawn, withoutQuietRuntimeDrift(deps.env ?? process.env));

export function dashboardVersion(): string {
  return createHash("sha256").update(`${currentCodeVersion()}\0${currentConfigVersion()}\0${TACK_HOME}`).digest("hex").slice(0, 16);
}

const FORWARDED = ["PATH", "HOME", "SHELL", "LANG", "VISUAL", "EDITOR", "PAGER", "SSH_AUTH_SOCK"];
const CLEARED = ["TACK_RETURN_TO", "TACK_ATTACHED_SESSION", "TACK_ATTACHED_OPS", "TACK_DASHBOARD_REATTACH", "TACK_WORKSPACE_ID", "TACK_SESSION_ID", QUIET_RUNTIME_DRIFT_ENV];

const VIEW_SCRIPT = `while :; do "$@" && exit 0; status=$?; printf '\\nview %s failed (exit %s) · press enter to restart\\n' "$0" "$status"; read -r _ || exit "$status"; done`;

export function viewCommand(view: ViewName, deps: TmuxDeps = {}): string[] {
  const env = deps.env ?? process.env;
  const self = (deps.self ?? selfCommand)(["dashboard", "view", view]);
  const assignments = FORWARDED.flatMap((key) => env[key] ? [`${key}=${env[key]}`] : []);
  if (env[QUIET_RUNTIME_DRIFT_ENV]) assignments.push(`${QUIET_RUNTIME_DRIFT_ENV}=${env[QUIET_RUNTIME_DRIFT_ENV]}`);
  assignments.push(`TACK_HOME=${TACK_HOME}`, `TACK_DASHBOARD_VIEW=${view}`);
  return ["env", ...CLEARED.flatMap((key) => ["-u", key]), ...assignments, "sh", "-c", VIEW_SCRIPT, view, self.command, ...self.args];
}

export function ensureViewSession(view: ViewName, size: Size, deps: TmuxDeps = {}, { replaceOutdated = false } = {}): boolean {
  const name = viewSessionName(view);
  const target = `=${name}`;
  const tag = (deps.version ?? dashboardVersion)();
  if (run(deps, ["has-session", "-t", target]).ok) {
    if (!replaceOutdated) return true;
    if (run(deps, ["show-options", "-v", "-t", `${target}:`, "@tack-version"]).stdout.trim() === tag) return true;
    run(deps, ["kill-session", "-t", target]);
  }
  const created = run(deps, ["new-session", "-d", "-s", name, "-x", String(size.width), "-y", String(size.height), ...viewCommand(view, deps)]);
  if (!created.ok) return false;
  run(deps, ["set-option", "-t", `${target}:`, "status", "off"]);
  run(deps, ["set-option", "-t", `${target}:`, "@tack-version", tag]);
  run(deps, ["set-option", "-w", "-t", `${target}:`, "window-size", "latest"]);
  return true;
}

export function paneCommand(view: ViewName, deps: TmuxDeps = {}): string[] {
  const name = viewSessionName(view);
  const tmux = `tmux -L ${TMUX_TACK_SOCKET}`;
  const create = [...viewCommand(view, deps)].map(quote).join(" ");
  const script = [
    "unset TMUX TMUX_PANE",
    "while :; do",
    `  ${tmux} attach-session -t =${name}`,
    `  if ${tmux} has-session -t =${name} 2>/dev/null; then sleep 0.2; continue; fi`,
    `  printf '\\nview ${view} exited · press enter to restart it\\n'`,
    "  read -r _ || exit 0",
    `  ${tmux} new-session -d -s ${name} ${create} && ${tmux} set-option -t =${name}: status off`,
    "done",
  ].join("\n");
  return ["sh", "-c", script];
}

const paneShellCommand = (view: ViewName, deps: TmuxDeps) => paneCommand(view, deps).map(quote).join(" ");

export interface DashboardPane { id: string; view: string; tty: string; active: boolean }

function listPanes(deps: TmuxDeps, scope: string[]): DashboardPane[] {
  const out = run(deps, ["list-panes", ...scope, "-F", "#{pane_id}\t#{@tack-view}\t#{pane_tty}\t#{pane_active}"]);
  if (!out.ok) return [];
  return out.stdout.split("\n").filter(Boolean).map((line) => {
    const [id = "", view = "", tty = "", active = ""] = line.split("\t");
    return { id, view, tty, active: active === "1" };
  });
}

export const dashboardPanes = (deps: TmuxDeps = {}) => listPanes(deps, ["-t", WINDOW]);
export const dashboardSessionPanes = (deps: TmuxDeps = {}) => listPanes(deps, ["-s", "-t", `=${DASHBOARD_SESSION}`]);

function windowInfo(deps: TmuxDeps): (Size & { zoomed: boolean }) | undefined {
  const out = run(deps, ["display-message", "-p", "-t", WINDOW, "#{window_width}\t#{window_height}\t#{window_zoomed_flag}"]);
  const [width, height, zoomed] = out.stdout.trim().split("\t");
  return out.ok && Number(width) > 0 && Number(height) > 0 ? { width: Number(width), height: Number(height), zoomed: zoomed === "1" } : undefined;
}

export function applyLayout(layout: Layout, deps: TmuxDeps = {}): boolean {
  const info = windowInfo(deps);
  if (!info) return false;
  const specs: PaneSpec[] = layoutPanes(layout, info.width, info.height);
  for (const spec of specs) ensureViewSession(spec.view, info, deps);
  const panes = dashboardPanes(deps);
  if (!panes.length) return false;
  const wanted = specs.map((spec) => spec.view).sort().join();
  if (panes.map((pane) => pane.view).sort().join() === wanted) return true;
  const focused = panes.find((pane) => pane.active)?.view;
  if (info.zoomed) run(deps, ["resize-pane", "-Z", "-t", WINDOW]);
  const [first, ...rest] = panes;
  for (const pane of rest) run(deps, ["kill-pane", "-t", pane.id]);
  if (first!.view !== specs[0]!.view) run(deps, ["respawn-pane", "-k", "-t", first!.id, paneShellCommand(specs[0]!.view, deps)]);
  const ids = [first!.id];
  run(deps, ["set-option", "-p", "-t", first!.id, "@tack-view", specs[0]!.view]);
  for (const spec of specs.slice(1)) {
    const out = run(deps, ["split-window", "-d", "-P", "-F", "#{pane_id}", spec.direction!, "-l", String(spec.size), "-t", ids[spec.from!]!, paneShellCommand(spec.view, deps)]);
    const id = out.stdout.trim();
    if (!out.ok || !id) return false;
    ids.push(id);
    run(deps, ["set-option", "-p", "-t", id, "@tack-view", spec.view]);
  }
  const focusIndex = Math.max(0, specs.findIndex((spec) => spec.view === focused));
  run(deps, ["select-pane", "-t", ids[focusIndex]!]);
  return true;
}

export function ensureDashboard(layout: Layout, size: Size, deps: TmuxDeps = {}): boolean {
  const tag = (deps.version ?? dashboardVersion)();
  const target = `=${DASHBOARD_SESSION}`;
  let exists = run(deps, ["has-session", "-t", target]).ok;
  if (exists && run(deps, ["show-options", "-v", "-t", `${target}:`, "@tack-version"]).stdout.trim() !== tag) {
    run(deps, ["kill-session", "-t", target]);
    exists = false;
  }
  for (const view of VIEWS) if (!ensureViewSession(view, size, deps, { replaceOutdated: true })) return false;
  if (!exists) {
    const first = layoutPanes(layout, size.width, size.height)[0]!.view;
    const created = run(deps, ["new-session", "-d", "-s", DASHBOARD_SESSION, "-n", DASHBOARD_WINDOW, "-x", String(size.width), "-y", String(size.height), ...paneCommand(first, deps)]);
    if (!created.ok) return false;
    run(deps, ["set-option", "-t", `${target}:`, "status", "off"]);
    run(deps, ["set-option", "-t", `${target}:`, "@tack-version", tag]);
    for (const [option, value] of [
      ["pane-border-status", "top"],
      ["pane-border-format", "#{?pane_active,#[fg=cyan bold],} #{@tack-view} "],
      ["pane-active-border-style", "fg=cyan"],
      ["window-size", "latest"],
    ]) run(deps, ["set-option", "-w", "-t", WINDOW, option!, value!]);
    run(deps, ["set-option", "-p", "-t", WINDOW, "@tack-view", first]);
  }
  return applyLayout(layout, deps);
}

export function teardownDashboard(deps: TmuxDeps = {}, last?: ViewName): void {
  run(deps, ["kill-session", "-t", `=${DASHBOARD_SESSION}`]);
  for (const view of [...VIEWS].sort((a, b) => Number(a === last) - Number(b === last)))
    run(deps, ["kill-session", "-t", `=${viewSessionName(view)}`]);
}

export function focusView(view: ViewName, deps: TmuxDeps = {}): void {
  run(deps, ["select-window", "-t", WINDOW]);
  const pane = dashboardPanes(deps).find((p) => p.view === view);
  if (pane) run(deps, ["select-pane", "-t", pane.id]);
}

export function cycleFocus(current: ViewName, step: 1 | -1, deps: TmuxDeps = {}): void {
  const panes = dashboardPanes(deps);
  const next = nextFocus(panes.map((p) => p.view as ViewName), current, step);
  const pane = panes.find((p) => p.view === next);
  if (pane) run(deps, ["select-pane", "-t", pane.id]);
}

export function setZoom(view: ViewName, zoomed: boolean, deps: TmuxDeps = {}): void {
  const pane = dashboardPanes(deps).find((p) => p.view === view);
  const info = windowInfo(deps);
  if (!pane || !info || info.zoomed === zoomed || (!zoomed && !pane.active)) return;
  if (zoomed) run(deps, ["select-pane", "-t", pane.id]);
  run(deps, ["resize-pane", "-Z", "-t", pane.id]);
}

export function openViewWindow(view: WindowView, deps: TmuxDeps = {}): boolean {
  const info = windowInfo(deps);
  if (!info || !ensureViewSession(view, info, deps)) return false;
  run(deps, ["kill-window", "-t", `=${DASHBOARD_SESSION}:=${view}`]);
  const created = run(deps, ["new-window", "-P", "-F", "#{pane_id}", "-t", `=${DASHBOARD_SESSION}:`, "-n", view, paneShellCommand(view, deps)]);
  if (!created.ok) return false;
  run(deps, ["set-option", "-p", "-t", created.stdout.trim(), "@tack-view", view]);
  return true;
}

export function closeViewWindow(view: WindowView, deps: TmuxDeps = {}): void {
  run(deps, ["select-window", "-t", WINDOW]);
  run(deps, ["kill-window", "-t", `=${DASHBOARD_SESSION}:=${view}`]);
}

export interface Client { activity: number; pid: number; name: string; tty: string }

export function sessionClients(session: string, deps: TmuxDeps = {}): Client[] {
  const out = run(deps, ["list-clients", "-t", `=${session}`, "-F", "#{client_activity}\t#{client_pid}\t#{client_name}\t#{client_tty}"]);
  if (!out.ok) return [];
  return out.stdout.split("\n").filter(Boolean).map((line) => {
    const [activity, pid, name = "", tty = ""] = line.split("\t");
    return { activity: Number(activity), pid: Number(pid), name, tty };
  }).sort((a, b) => b.activity - a.activity);
}

export function detachClient(name: string, deps: TmuxDeps = {}): void {
  run(deps, ["detach-client", "-t", name]);
}

export function viewVisible(view: ViewName, deps: TmuxDeps = {}): boolean {
  const clients = sessionClients(viewSessionName(view), deps);
  if (!clients.length) return false;
  const out = run(deps, ["list-panes", "-s", "-t", `=${DASHBOARD_SESSION}`, "-F", "#{pane_tty}\t#{window_active}\t#{window_zoomed_flag}\t#{pane_active}\t#{session_attached}"]);
  const panes = new Map(out.stdout.split("\n").filter(Boolean).map((line) => {
    const [tty = "", windowActive, zoomed, active, attached] = line.split("\t");
    return [tty, Number(attached) > 0 && windowActive === "1" && (zoomed !== "1" || active === "1")] as const;
  }));
  return clients.some((client) => panes.get(client.tty) ?? true);
}
