import { appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import type { TackConfig } from "../config/schema";
import { loadConfig } from "../config/load";
import { LOGS_DIR } from "../paths";
import { quietRuntimeDriftWarnings } from "../runtimes/resolve";
import { insideTmux, restoreLegacyPaneNav, tmuxAttachArgs, tmuxBindNewSessionKey, tmuxClientEnv, tmuxHasSession, tmuxPrefixKey, tmuxSupportsDashboard } from "../session/tmux";
import { startExclusiveDuties } from "../duties/lock";
import { runHandoff } from "./handoff";
import { registerLauncherClient, takeRequest, unregisterLauncherClient, type DashboardRequest } from "./handoff-request";
import { DEFAULT_PANES, WIDE_COLUMNS, defaultLayout, type PaneSizes } from "./layout";
import { dashboardDir, readState, updateState } from "./state";
import { applyLayout, ensureDashboard, syncKeyBar, teardownDashboard } from "./tmux-session";
import { DASHBOARD_SESSION } from "./views";

export interface LauncherDeps {
  ensure: () => boolean;
  attach: () => Promise<{ request?: DashboardRequest; reattach: boolean; code: number }>;
  handoff: typeof runHandoff;
  teardown: () => void;
  duties: (config: TackConfig | null) => () => Promise<void>;
}

const configuredPanes = (config: TackConfig | null): PaneSizes => config?.dashboard?.panes ?? DEFAULT_PANES;

export async function runLauncherLoop(initial: TackConfig | null, deps: LauncherDeps): Promise<void> {
  let config = initial;
  let stopDuties: (() => Promise<void>) | undefined;
  try {
    for (;;) {
      if (!deps.ensure()) throw new Error("Could not set up the dashboard tmux sessions");
      stopDuties ??= deps.duties(config);
      const { request, reattach, code } = await deps.attach();
      if (request?.kind === "quit") return deps.teardown();
      if (request?.kind === "handoff") {
        const result = await deps.handoff(request.launch, config);
        if (result.config !== config) {
          config = result.config;
          await stopDuties();
          stopDuties = undefined;
          updateState({ panes: configuredPanes(config) });
        }
        updateState({ notice: result.notice ? { view: request.from, text: result.notice, at: Date.now() } : undefined });
        continue;
      }
      if (reattach) continue;
      if (code !== 0) throw new Error(`tmux attach exited with status ${code}`);
      return;
    }
  } finally {
    await stopDuties?.();
  }
}

export function muteConsole(): () => void {
  mkdirSync(LOGS_DIR, { recursive: true });
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const originalStderrWrite = process.stderr.write;
  const logPath = join(LOGS_DIR, "dashboard.log");
  const write = (...args: unknown[]) => { try { appendFileSync(logPath, `${format(...args)}\n`); } catch {} };
  const writeStderr = ((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown) => {
    try { appendFileSync(logPath, chunk); } catch {}
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") done();
    return true;
  }) as typeof process.stderr.write;
  Object.assign(console, { log: write, info: write, warn: write, error: write });
  process.stderr.write = writeStderr;
  return () => { Object.assign(console, original); process.stderr.write = originalStderrWrite; };
}

const terminalSize = () => ({ width: process.stdout.columns || 80, height: process.stdout.rows || 24 });

export async function runDashboard(): Promise<void> {
  if (!tmuxSupportsDashboard()) {
    console.error("tack dashboard requires tmux 3.0 or newer on your PATH.");
    process.exitCode = 1;
    return;
  }
  quietRuntimeDriftWarnings();
  const config = await loadConfig().catch(() => null);
  restoreLegacyPaneNav();
  const wide = () => terminalSize().width >= WIDE_COLUMNS;
  updateState({
    wide: wide(),
    nested: insideTmux(),
    panes: configuredPanes(config),
    ...(tmuxHasSession(DASHBOARD_SESSION) ? {} : { layout: defaultLayout(terminalSize().width), showArchived: false, range: "30d" as const, notice: undefined }),
  });
  const layout = () => readState().layout ?? defaultLayout(terminalSize().width);
  let resize: ReturnType<typeof setTimeout> | undefined;
  const onResize = () => {
    clearTimeout(resize);
    resize = setTimeout(() => {
      if (readState().wide === wide()) return syncKeyBar();
      updateState({ wide: wide() });
      applyLayout(layout());
    }, 200);
  };
  process.on("SIGWINCH", onResize);
  try {
    await runLauncherLoop(config, {
      ensure: () => {
        if (!ensureDashboard(layout(), terminalSize())) return false;
        tmuxBindNewSessionKey();
        updateState({ prefix: tmuxPrefixKey(), wide: wide() });
        syncKeyBar();
        return true;
      },
      attach: async () => {
        mkdirSync(dashboardDir(), { recursive: true });
        const marker = join(dashboardDir(), `reattach-${process.pid}`);
        rmSync(marker, { force: true });
        const proc = Bun.spawn(["tmux", ...tmuxAttachArgs(DASHBOARD_SESSION)], {
          env: { ...tmuxClientEnv(), TACK_DASHBOARD_REATTACH: marker },
          stdin: "inherit", stdout: "inherit", stderr: "inherit",
        });
        registerLauncherClient(proc.pid);
        const unmute = muteConsole();
        try {
          const code = await proc.exited;
          const reattach = existsSync(marker);
          rmSync(marker, { force: true });
          return { code, reattach, request: takeRequest(proc.pid) };
        } finally {
          unmute();
          unregisterLauncherClient(proc.pid);
        }
      },
      handoff: runHandoff,
      teardown: () => teardownDashboard(),
      // While `tack host serve` holds the duties lock this waits quietly and takes over if it frees.
      duties: (current) => current ? startExclusiveDuties(current, "dashboard").stop : async () => {},
    });
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  } finally {
    process.off("SIGWINCH", onResize);
    clearTimeout(resize);
  }
}
