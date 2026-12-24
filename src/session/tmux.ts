import { launchArgv } from "../runtimes/gateway";
import { QUIET_RUNTIME_DRIFT_ENV, withoutQuietRuntimeDrift } from "../runtimes/resolve";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selfCommand } from "../process/self";
import type { InteractiveSpec } from "../runtimes/types";

/**
 * The interactive supervisor TUI is an ordinary foreground terminal process, so a
 * plan-approval prompt (or any live state) dies the moment you leave it — a plain
 * `--resume` reloads the transcript but lands you in a fresh turn, not back on the
 * pending prompt. To leave a session parked and return to it exactly as it was, we
 * run the TUI inside a tmux session Tack owns (`tack-<sessionId>`): detaching keeps
 * claude alive and still waiting, and `tack session attach` drops you back in.
 * Prefix N parks the current session and opens a new one: `detach-client -E`
 * replaces the attach client with `tack session create`, so its caller owns the
 * normal create lifecycle (DB row, tmux session, cost recovery, outcome report).
 * Prefix B parks it and opens a Tack bug-fix session with evidence from this session.
 *
 * tmux is optional. Without it the TUI still runs (spawned directly), you just
 * can't leave and come back.
 */

/**
 * Tack runs its supervisor sessions on a dedicated tmux server (its own socket)
 * rather than the user's default server. Sharing the default server means a user
 * who launched Tack from inside their own tmux ends up with two clients on one
 * server — a fragile arrangement where the inner attach gets spuriously detached
 * (e.g. an arrow key at a plan prompt bumps them back to the dashboard). A private
 * socket isolates Tack's sessions entirely: no cross-client contention, and Tack's
 * status-bar tweaks never touch the user's own sessions. Everything that talks to a
 * Tack session must go through `tmuxArgs` so it targets this server, not the default.
 */
const TMUX_SOCKET = "tack";

/** Capital N in the prefix table opens a new session on Tack's private server. */
export const TMUX_NEW_SESSION_KEY = "N";
export const TMUX_TACK_BUG_KEY = "B";
export const TMUX_RESUME_KEY = "R";

/** argv (after the `tmux` binary) for a command on Tack's dedicated server: the
 * `-L <socket>` selector followed by the rest of the command. */
function tmuxArgs(...rest: string[]): string[] {
  return ["-L", TMUX_SOCKET, ...rest];
}

/** Build the binding from `selfCommand(["session", "create"])`. tmux passes -E
 * through sh -c, so quote every argument, including executable and script paths.
 * Replacing the client preserves the caller's normal child lifecycle while the
 * original supervisor stays parked in its existing tmux session. */
export function tmuxNewSessionBindingArgs(invocation: ReturnType<typeof selfCommand>): string[] {
  return tmuxBindingArgs(TMUX_NEW_SESSION_KEY, invocation);
}

/** detach-client passes args_get(E) straight to server_client_exec (no format
 * expansion); client.c executes it with execl, inheriting the attach client env.
 * See https://github.com/tmux/tmux/blob/master/cmd-detach-client.c,
 * server-client.c (copies the command unchanged), client.c (execl), and
 * https://man.openbsd.org/tmux#detach-client. Use a
 * client-scoped id rather than baking one into this server-wide binding. */
export function tmuxTackBugBindingArgs(invocation: ReturnType<typeof selfCommand>): string[] {
  return tmuxBindingArgs(TMUX_TACK_BUG_KEY, invocation);
}

export function tmuxResumeBindingArgs(invocation: ReturnType<typeof selfCommand>): string[] {
  return tmuxBindingArgs(TMUX_RESUME_KEY, invocation);
}

function tmuxBindingArgs(key: string, invocation: ReturnType<typeof selfCommand>): string[] {
  const command = [invocation.command, ...invocation.args]
    .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
    .join(" ");
  return tmuxArgs("bind-key", key, "detach-client", "-E", command);
}

/** Install or refresh the server-wide binding. Tack owns this server, so rebinding
 * is idempotent and never changes the user's own tmux keys. Best-effort so a
 * missing server or unsupported tmux option doesn't prevent attaching. */
export function tmuxBindNewSessionKey(): void {
  try {
    spawnSync("tmux", tmuxNewSessionBindingArgs(selfCommand(["session", "create"])), { stdio: "ignore" });
    spawnSync("tmux", tmuxTackBugBindingArgs(selfCommand(["session", "create", "--tack-bug-from-env"])), { stdio: "ignore" });
    spawnSync("tmux", tmuxResumeBindingArgs(selfCommand(["session", "resume", "--from-env"])), { stdio: "ignore" });
  } catch {
    /* tmux absent or server unavailable */
  }
}

/** tmux session name for a Tack supervisor session. Session ids are `ses_<hex>` —
 * free of the `.`/`:` that tmux reserves for window/pane targets — so they're safe
 * to use verbatim. */
export function tmuxSessionName(sessionId: string): string {
  return `tack-${sessionId}`;
}

export function tmuxWorkspaceSessionName(agentId: string): string {
  return `tack-ws-${agentId}`;
}

/** Attaches to (or starts) a session running one command, so the human can detach and come back. */
export function tmuxRunCommandArgs(name: string, env: Record<string, string>, argv: string[]): string[] {
  return tmuxArgs("new-session", "-A", "-s", name, "env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...argv);
}

export function tmuxEnsureWorkspaceSession(agentId: string, cwd: string, env: Record<string, string>, shell: string, spawn: typeof spawnSync = spawnSync): boolean {
  const name = tmuxWorkspaceSessionName(agentId);
  try {
    if (spawn("tmux", tmuxArgs("has-session", "-t", `=${name}`), { stdio: "ignore", timeout: 3000 }).status === 0) return true;
    return spawn("tmux", tmuxArgs("new-session", "-d", "-s", name, "-c", cwd, "env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), shell), { env: withoutQuietRuntimeDrift(), stdio: "ignore", timeout: 3000 }).status === 0;
  } catch { return false; }
}

export function tmuxKillWorkspaceSession(agentId: string): void {
  try { spawnSync("tmux", tmuxArgs("kill-session", "-t", `=${tmuxWorkspaceSessionName(agentId)}`), { stdio: "ignore", timeout: 3000 }); } catch {}
}

export function workspaceStatusHintText(label: string, project: string, returnTo: "dashboard" | "cli", prefix: string, nested: boolean): string {
  const keys = nested ? `${prefix} ${prefix}` : prefix;
  return ` #[bold]tack workspace#[default] · ${label} · ${project}  ·  ${returnTo === "dashboard" ? "back to dashboard" : "leave"}: exit or ${keys} d `;
}

export function tmuxSetWorkspaceStatusHint(agentId: string, label: string, project: string, returnTo: "dashboard" | "cli"): void {
  try {
    const target = `=${tmuxWorkspaceSessionName(agentId)}`;
    const hint = workspaceStatusHintText(label, project, returnTo, tmuxPrefixKey(), insideTmux());
    for (const [option, value] of [["status", "on"], ["status-left-length", "200"], ["status-left", hint], ["status-right", ""]])
      spawnSync("tmux", tmuxArgs("set-option", "-t", target, option!, value!), { stdio: "ignore", timeout: 3000 });
  } catch {}
}

/** Whether the `tmux` client is on PATH. */
export function tmuxAvailable(): boolean {
  try {
    return spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/** Whether a tmux session with exactly this name currently exists. The `=` prefix
 * forces an exact-name match — tmux target lookups are prefix-based otherwise, so
 * `tack-ses_ab` would spuriously match `tack-ses_abcd`. */
export function tmuxHasSession(name: string, spawn: typeof spawnSync = spawnSync): boolean {
  try {
    return spawn("tmux", tmuxArgs("has-session", "-t", `=${name}`), { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

export function tmuxSessionClients(name: string, spawn: typeof spawnSync = spawnSync): string[] {
  try {
    const out = spawn("tmux", tmuxArgs("list-clients", "-t", `=${name}`, "-F", "#{client_name}"), { encoding: "utf8", timeout: 3000 });
    return out.status === 0 && typeof out.stdout === "string" ? out.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [];
  } catch { return []; }
}

export function tmuxSwitchClient(client: string, targetSessionName: string, spawn: typeof spawnSync = spawnSync): boolean {
  try {
    return spawn("tmux", tmuxArgs("switch-client", "-c", client, "-t", `=${targetSessionName}`), { stdio: "ignore", timeout: 3000 }).status === 0;
  } catch { return false; }
}

/** Names of every session on Tack's tmux server, from one `list-sessions` call. The
 * dashboard probes many sessions per tick; one subprocess beats N `has-session`s.
 * Empty when tmux is absent or no server is running; never throws. */
export function tmuxListSessions(spawn: typeof spawnSync = spawnSync): Set<string> {
  try {
    const out = spawn("tmux", tmuxArgs("list-sessions", "-F", "#{session_name}"), { encoding: "utf8", timeout: 3000, env: process.env });
    if (out.status !== 0 || typeof out.stdout !== "string") return new Set();
    return new Set(out.stdout.split("\n").map((line) => line.trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

/**
 * Ensure a detached tmux session exists for `sessionId` running `spec`, and paint
 * its status bar with detach, new-session, bug-report and resume hints. Returns false if tmux
 * fails to create it (so the caller can fall back to a direct spawn). Idempotent: an existing
 * session is left running as-is — its status was set at creation.
 *
 * We create detached and attach separately (rather than one `new-session` that
 * attaches) because `new-session`'s trailing shell-command greedily swallows any
 * following `;`-chained `set-option` commands — there's no `--` terminator. Spec env
 * is applied with an `env` prefix on the pane command rather than tmux's `-e` (which
 * older tmux lacks, and which wouldn't reach a pane spawned by a running server).
 * The quiet-drift variable travels only in that prefix: a server started with it
 * would hand it to every later pane, including CLI-started ones and shells.
 */
export function tmuxEnsureSession(sessionId: string, cwd: string, spec: InteractiveSpec, reopenCommand?: string): boolean {
  const name = tmuxSessionName(sessionId);
  if (tmuxHasSession(name)) return true;
  const quiet = process.env[QUIET_RUNTIME_DRIFT_ENV];
  const env = quiet ? { ...spec.env, [QUIET_RUNTIME_DRIFT_ENV]: quiet } : spec.env;
  const envPrefix = env
    ? ["env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`)]
    : [];
  const created = spawnSync(
    "tmux",
    tmuxArgs("new-session", "-d", "-s", name, "-c", cwd, ...envPrefix, ...launchArgv(spec)),
    { env: withoutQuietRuntimeDrift(), stdio: "ignore" },
  );
  if (created.status !== 0) return false;
  tmuxBindNewSessionKey();
  tmuxSetStatusHint(sessionId, reopenCommand);
  return true;
}

/**
 * Kill the tmux session backing `sessionId`, if one exists. Idempotent and
 * best-effort: a missing session or absent tmux client is a no-op. Called when a
 * Tack session is archived or deleted, so no orphaned `tack-<id>` session is left
 * running in the background. The `=` prefix forces an exact-name match.
 */
export function tmuxKillSession(sessionId: string): void {
  const name = tmuxSessionName(sessionId);
  try {
    spawnSync("tmux", tmuxArgs("kill-session", "-t", `=${name}`), { stdio: "ignore" });
  } catch {
    /* tmux absent or session already gone */
  }
}

/** Whether we're running inside a tmux session already. When true, attaching to one
 * of our sessions nests tmux, so the prefix must be pressed twice to reach the inner
 * session — which the shortcut hints reflect. */
export function insideTmux(): boolean {
  return Boolean(process.env.TMUX);
}

/**
 * Build the status hint for the current attach context. Nested tmux needs the
 * prefix doubled for all shortcuts to reach Tack's inner session. */
export function statusHintText(sessionId: string, prefix: string, nested: boolean, reopenCommand?: string): string {
  const keys = nested ? `${prefix} ${prefix}` : prefix;
  return reopenCommand !== undefined
    ? ` #[bold]tack#[default] ops  ·  detach: ${keys} d  ·  new session: ${keys} ${TMUX_NEW_SESSION_KEY}  ·  tack bug: ${keys} ${TMUX_TACK_BUG_KEY}  ·  reopen: ${reopenCommand} `
    : ` #[bold]tack#[default] ${sessionId}  ·  detach: ${keys} d  ·  new session: ${keys} ${TMUX_NEW_SESSION_KEY}  ·  tack bug: ${keys} ${TMUX_TACK_BUG_KEY}  ·  resume: ${keys} ${TMUX_RESUME_KEY} `;
}

/**
 * Paint a session's status bar with detach, new-session, bug-report and resume hints for the
 * current attach context: nested (inside tmux) needs the prefix doubled to reach the inner
 * session. Session-scoped (`-t <name>`), so it never touches the user's other tmux
 * sessions. Re-applied at each attach, since the same session can be reattached from
 * inside or outside tmux on different occasions. Refresh the binding too, so
 * rejoining a server started by an older Tack installs the shortcut.
 */
export function tmuxSetStatusHint(sessionId: string, reopenCommand?: string): void {
  tmuxBindNewSessionKey();
  const name = tmuxSessionName(sessionId);
  const prefix = tmuxPrefixKey();
  const hint = statusHintText(sessionId, prefix, insideTmux() || process.env.TACK_OUTER_TMUX === "1", reopenCommand);
  const set = (option: string, value: string) =>
    spawnSync("tmux", tmuxArgs("set-option", "-t", name, option, value), { stdio: "ignore" });
  set("status", "on");
  set("status-left-length", "200");
  set("status-left", hint);
  // Clear the default right side (clock/host) so the hint isn't crowded.
  set("status-right", "");
}

/** The effective tmux prefix key (e.g. `C-b`), read from the server so a remapped
 * prefix shows correctly in the hint. Falls back to the tmux default if unreadable. */
export function tmuxPrefixKey(): string {
  try {
    const out = spawnSync("tmux", tmuxArgs("show-options", "-gv", "prefix"), { encoding: "utf8" });
    const key = out.status === 0 ? out.stdout.trim() : "";
    return key || "C-b";
  } catch {
    return "C-b";
  }
}

/** Whether a client is attached to the named session on Tack's server. */
export function tmuxSessionAttached(name: string, spawn: typeof spawnSync = spawnSync): boolean {
  try {
    const out = spawn("tmux", tmuxArgs("display-message", "-p", "-t", `=${name}:`, "#{session_attached}"), { encoding: "utf8", timeout: 3000 });
    return out.status === 0 && Number(String(out.stdout).trim()) > 0;
  } catch { return false; }
}

/** argv (after `tmux`) to attach to an existing session by exact name, on Tack's
 * dedicated server. */
export function tmuxAttachArgs(name: string): string[] {
  return tmuxArgs("attach-session", "-t", `=${name}`);
}

/**
 * A copy of `base` (defaulting to the current env) with tmux's client vars removed,
 * so an attach launched from *inside* an existing tmux session doesn't refuse to
 * nest ("sessions should be nested with care, unset $TMUX to force"). A no-op when
 * not already inside tmux. Used for the attach client, not the detached create
 * (which nests fine).
 */
export function tmuxClientEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

/** Best-effort transcript fallback on Tack's server, capped again by the digest. */
export function tmuxCapturePane(sessionId: string, lines = 300): string {
  try {
    const target = `=${tmuxSessionName(sessionId)}`;
    // capture-pane takes a pane target. Some tmux versions reject a bare session
    // name here ("can't find pane"); the colon explicitly selects that exact
    // session's active window/pane, without falling back to another session.
    for (const pane of [target, `${target}:`]) {
      const out = spawnSync("tmux", tmuxArgs("capture-pane", "-p", "-J", "-S", `-${lines}`, "-t", pane), {
        encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 3000,
      });
      if (out.status === 0) return out.stdout;
    }
    return "";
  } catch {
    return "";
  }
}

/** Ask the idle TUI to flush its transcript before the refresh fallback kills it. */
export function tmuxRequestExit(sessionId: string): void {
  try {
    spawnSync("tmux", tmuxArgs("send-keys", "-t", `=${tmuxSessionName(sessionId)}:`, "-l", "/exit"), { stdio: "ignore", timeout: 1000 });
    spawnSync("tmux", tmuxArgs("send-keys", "-t", `=${tmuxSessionName(sessionId)}:`, "Enter"), { stdio: "ignore", timeout: 1000 });
  } catch { /* kill-session remains the fallback */ }
}

export function tmuxSendKeys(sessionId: string, keys: string[], options: { literal?: boolean; spawn?: typeof spawnSync } = {}): boolean {
  try {
    return (options.spawn ?? spawnSync)("tmux", tmuxArgs("send-keys", "-t", `=${tmuxSessionName(sessionId)}:`, ...(options.literal ? ["-l"] : []), ...keys), { stdio: "ignore", timeout: 1000 }).status === 0;
  } catch {
    return false;
  }
}

export interface PaneNavBinding { key: string; repeat: boolean; line: string; command: string }
export interface PaneNavKeys { prefix: string; left: string; right: string; up: string; down: string; lines: { left?: PaneNavBinding; right?: PaneNavBinding; up?: PaneNavBinding; down?: PaneNavBinding } }

export function parsePaneNavBindings(output: string): PaneNavKeys["lines"] {
  const result: PaneNavKeys["lines"] = {};
  for (const line of output.split("\n")) {
    if (line.includes("@tack-dashboard")) continue;
    const match = /^bind-key\s+(-r\s+)?-T\s+prefix\s+(\S+)\s+(select-pane\s+.*)$/.exec(line.trim());
    if (!match) continue;
    const args = match[3]!.trim().split(/\s+/);
    if (args.includes(";") || args.some(a => a.includes(";"))) continue;
    const direction = args.includes("-L") ? "left" : args.includes("-R") ? "right" : args.includes("-U") ? "up" : args.includes("-D") ? "down" : null;
    if (direction && !result[direction]) result[direction] = { key: match[2]!, repeat: Boolean(match[1]), line: line.trim(), command: match[3]! };
  }
  return result;
}

export function tmuxPaneNavKeys(spawn: typeof spawnSync = spawnSync): PaneNavKeys {
  const fallback: PaneNavKeys = { prefix: "C-b", left: "h", right: "l", up: "k", down: "j", lines: {} };
  try {
    const base = insideTmux() ? [] : tmuxArgs();
    const prefix = spawn("tmux", [...base, "show-options", "-gv", "prefix"], { encoding: "utf8", timeout: 3000 });
    const bindings = spawn("tmux", [...base, "list-keys", "-T", "prefix"], { encoding: "utf8", timeout: 3000 });
    if (prefix.status !== 0 || bindings.status !== 0) return fallback;
    let lines = parsePaneNavBindings(bindings.stdout);
    if (insideTmux() && (!lines.left || !lines.right || !lines.up || !lines.down)) {
      const saved = spawn("tmux", ["show-options", "-gv", "@tack-dashboard-saved"], { encoding: "utf8", timeout: 3000 });
      if (saved.status === 0 && saved.stdout.trim()) lines = { ...parsePaneNavBindings(JSON.parse(saved.stdout.trim()).join("\n")), ...lines };
    }
    return { prefix: prefix.stdout.trim() || fallback.prefix, left: lines.left?.key ?? fallback.left, right: lines.right?.key ?? fallback.right, up: lines.up?.key ?? fallback.up, down: lines.down?.key ?? fallback.down, lines };
  } catch { return fallback; }
}


function tmuxQuote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
function tmuxSource(lines: string[], spawn: typeof spawnSync): boolean {
  const dir = mkdtempSync(join(tmpdir(), "tack-tmux-"));
  try {
    const file = join(dir, "bindings.conf");
    writeFileSync(file, lines.join("\n") + "\n");
    return spawn("tmux", ["source-file", file], { encoding: "utf8", timeout: 3000 }).status === 0;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function installDashboardPaneNav(nav: PaneNavKeys, spawn: typeof spawnSync = spawnSync): boolean {
  if (!insideTmux() || !process.env.TMUX_PANE) return false;
  try {
    const version = spawn("tmux", ["-V"], { encoding: "utf8", timeout: 3000 });
    const match = /tmux\s+(\d+)\.(\d+)/.exec(version.stdout || "");
    if (version.status !== 0 || !match || Number(match[1]) < 3) return false;
    const current = spawn("tmux", ["list-keys", "-T", "prefix"], { encoding: "utf8", timeout: 3000 });
    const saved = spawn("tmux", ["show-options", "-gv", "@tack-dashboard-saved"], { encoding: "utf8", timeout: 3000 });
    if (current.status !== 0) return false;
    const existing = saved.status === 0 && saved.stdout.trim();
    const bindings = parsePaneNavBindings(current.stdout);
    const originals = [bindings.left, bindings.right, bindings.up, bindings.down].filter((v): v is PaneNavBinding => Boolean(v));
    if (!originals.length) return Boolean(existing);
    const savedLines: unknown = existing ? JSON.parse(existing) : [];
    if (!Array.isArray(savedLines) || !savedLines.every(v => typeof v === "string")) return false;
    const merged = [...new Set([...savedLines, ...originals.map(v => v.line)])];
    if (spawn("tmux", ["set-option", "-g", "@tack-dashboard-saved", JSON.stringify(merged)], { encoding: "utf8", timeout: 3000 }).status !== 0) return false;
    const wrapped = originals.map(v => `bind-key ${v.repeat ? "-r " : ""}-T prefix ${tmuxQuote(v.key)} if-shell -F '#{${v === bindings.up || v === bindings.down ? "@tack-dashboard-vertical" : "@tack-dashboard"}}' ${tmuxQuote(`send-keys ${tmuxQuote(nav.prefix)} ${tmuxQuote(v.key)}`)} ${tmuxQuote(v.command)}`);
    if (!tmuxSource(wrapped, spawn)) { uninstallDashboardPaneNav(spawn); return false; }
    return true;
  } catch { return false; }
}

export function setDashboardPaneMarker(markers: { horizontal: boolean; vertical: boolean }, spawn: typeof spawnSync = spawnSync): void {
  if (!insideTmux() || !process.env.TMUX_PANE) return;
  try {
    for (const [name, enabled] of [["@tack-dashboard", markers.horizontal], ["@tack-dashboard-vertical", markers.vertical]] as const)
      spawn("tmux", ["set-option", "-p", "-t", process.env.TMUX_PANE, ...(enabled ? [name, "1"] : ["-u", name])], { encoding: "utf8", timeout: 3000 });
  } catch {}
}

export function uninstallDashboardPaneNav(spawn: typeof spawnSync = spawnSync): void {
  if (!insideTmux() || !process.env.TMUX_PANE) return;
  try {
    const unset = spawn("tmux", ["set-option", "-p", "-u", "-t", process.env.TMUX_PANE, "@tack-dashboard"], { encoding: "utf8", timeout: 3000 });
    const unsetVertical = spawn("tmux", ["set-option", "-p", "-u", "-t", process.env.TMUX_PANE, "@tack-dashboard-vertical"], { encoding: "utf8", timeout: 3000 });
    if (unset.status !== 0 || unsetVertical.status !== 0) return;
    const panes = spawn("tmux", ["list-panes", "-a", "-F", "#{@tack-dashboard}#{@tack-dashboard-vertical}"], { encoding: "utf8", timeout: 3000 });
    if (panes.status !== 0 || panes.stdout.split("\n").some(v => v.trim())) return;
    const saved = spawn("tmux", ["show-options", "-gv", "@tack-dashboard-saved"], { encoding: "utf8", timeout: 3000 });
    if (saved.status !== 0 || !saved.stdout.trim()) return;
    const lines: unknown = JSON.parse(saved.stdout.trim());
    if (!Array.isArray(lines) || !lines.every(v => typeof v === "string")) return;
    if (tmuxSource(lines, spawn)) spawn("tmux", ["set-option", "-g", "-u", "@tack-dashboard-saved"], { encoding: "utf8", timeout: 3000 });
  } catch {}
}
