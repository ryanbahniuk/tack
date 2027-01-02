import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import pc from "picocolors";
import type { RuntimeKind, TackConfig } from "../config/schema";
import { startExclusiveDuties, type DutiesLockRecord } from "../duties/lock";
import { TACK_HOME } from "../paths";
import { isAlive } from "../process/self";
import { claimServePid, readServePid, releaseServePid, type ServePidDeps } from "./pidfile";
import { SERVE_LOG_ENV, shouldRunForeground, startDaemon } from "./daemon";
import { preflightOk, sandboxCheck, type PreflightCheck } from "../remote/preflight";
import { TACK_VERSION } from "../remote/protocol";
import { ensureOnce, type EnsureResult } from "../sandbox/linux-bwrap";
import { runtimeBin, runtimeVersion } from "../runtimes/resolve";
import { quietWarnings } from "../util/quiet-warnings";

export type HomeState = "writable" | "creatable" | "readonly";

export interface ReadinessProbes {
  hostname: () => string;
  home: string;
  homeState: (path: string) => HomeState;
  run: (command: string, args: string[]) => { ok: boolean; out: string };
  /** A description of the runtime binary Tack would use, or null when there is none. */
  runtime: (config: TackConfig, kind: RuntimeKind) => string | null;
  /** Sets up Claude's Linux sandbox when the host needs it; absent in probes that should not touch the host. */
  sandbox?: () => EnsureResult;
}

export function sandboxStateOf(result: EnsureResult): string {
  if (result.installed) return "installed";
  if (result.state !== "needs-setup") return result.state;
  return result.error?.startsWith("passwordless sudo") ? "needs-setup" : "failed";
}

export interface ReadinessReport {
  ok: boolean;
  hostname: string;
  checks: PreflightCheck[];
  projects: string[];
}

export function homeState(path: string): HomeState {
  if (existsSync(path)) {
    try {
      if (!statSync(path).isDirectory()) return "readonly";
      accessSync(path, constants.W_OK);
      return "writable";
    } catch {
      return "readonly";
    }
  }
  let parent = dirname(path);
  while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent);
  try {
    accessSync(parent, constants.W_OK);
    return statSync(parent).isDirectory() ? "creatable" : "readonly";
  } catch {
    return "readonly";
  }
}

/** Same places preflight looks: the configured or managed binary, then any managed install. */
function localRuntime(config: TackConfig, kind: RuntimeKind): string | null {
  const bin = runtimeBin(config, kind);
  try {
    return `${bin} ${runtimeVersion(bin, kind)}`;
  } catch {}
  const root = join(TACK_HOME, "runtimes", kind);
  for (const version of existsSync(root) ? readdirSync(root) : []) {
    const managed = join(root, version, "node_modules", ".bin", kind);
    try {
      accessSync(managed, constants.X_OK);
      return managed;
    } catch {}
  }
  return null;
}

export const defaultProbes: ReadinessProbes = {
  hostname,
  home: TACK_HOME,
  homeState,
  run: (command, args) => {
    const r = spawnSync(command, args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: !r.error && r.status === 0, out: (r.stdout || "").trim().split("\n")[0] ?? "" };
  },
  runtime: localRuntime,
  sandbox: () => ensureOnce(),
};

export function serveReadiness(config: TackConfig, probes: ReadinessProbes = defaultProbes): ReadinessReport {
  const runtime = (kind: RuntimeKind): PreflightCheck => {
    const found = probes.runtime(config, kind);
    return { label: kind, ok: found !== null, detail: found ?? "not found" };
  };
  const git = probes.run("git", ["--version"]);
  const gh = probes.run("gh", ["--version"]);
  const ghAuth = gh.ok && probes.run("gh", ["auth", "status"]).ok;
  const signingKey = git.ok ? probes.run("git", ["config", "--get", "user.signingkey"]) : { ok: false, out: "" };
  const state = probes.homeState(probes.home);
  const checks: PreflightCheck[] = [
    { label: "tack", ok: true, detail: TACK_VERSION },
    runtime("claude"),
    runtime("codex"),
    { label: "git", ok: git.ok, detail: git.ok ? git.out : "not found" },
    { label: "gh auth", ok: ghAuth, detail: ghAuth ? "logged in" : gh.ok ? "not logged in (run gh auth login)" : "gh not found" },
    { label: "git signing", ok: signingKey.ok && signingKey.out.trim() !== "", detail: signingKey.ok && signingKey.out.trim() ? "signing key configured" : "no user.signingkey configured (git config --global user.signingkey …)" },
    { label: "TACK_HOME", ok: state !== "readonly", detail: `${probes.home} (${state === "creatable" ? "does not exist yet, can be created" : state === "writable" ? "writable" : "not writable"})` },
  ];
  if (probes.sandbox) checks.push(sandboxCheck(sandboxStateOf(probes.sandbox())));
  return {
    ok: preflightOk(checks),
    hostname: probes.hostname(),
    checks,
    projects: config.projects.map((p) => p.name),
  };
}

export function formatReadiness(report: ReadinessReport): string[] {
  return [
    pc.bold(`tack host serve on ${report.hostname}`),
    ...report.checks.map((c) => `  ${c.ok ? pc.green("✔") : pc.red("✘")} ${c.label.padEnd(10)} ${c.detail}`),
    `    ${"projects".padEnd(10)} ${report.projects.join(", ") || "none configured (tack projects add …)"}`,
    "",
    report.ok
      ? pc.green("Ready to host.")
      : pc.red("Not ready: fix the ✘ checks above (one of claude or codex is enough)."),
    pc.dim("On your laptop: tack host add <name> --ssh <alias>, then tack host check <name>."),
  ];
}

export type ServeSignal = "SIGINT" | "SIGTERM" | "SIGHUP";
/** Subscribes to a signal and returns the unsubscribe. */
export type SignalSource = (signal: ServeSignal, handler: () => void) => () => void;

const processSignals: SignalSource = (signal, handler) => {
  process.on(signal, handler);
  return () => { process.off(signal, handler); };
};

export interface ServeDeps {
  loadConfig: () => Promise<TackConfig>;
  signals?: SignalSource;
  start?: typeof startExclusiveDuties;
  log?: (line: string) => void;
  error?: (line: string) => void;
  now?: () => Date;
  pidFile?: Omit<ServePidDeps, "now" | "log">;
}

/** Runs duties in the foreground until SIGINT/SIGTERM; resolves to the exit code. */
export function runServe(initial: TackConfig, deps: ServeDeps): Promise<number> {
  const stamp = (message: string) => `${(deps.now?.() ?? new Date()).toISOString()} ${message}`;
  const log = (message: string) => (deps.log ?? console.log)(stamp(message));
  const error = (message: string) => (deps.error ?? console.error)(stamp(message));
  const signals = deps.signals ?? processSignals;
  const holderLabel = (h: DutiesLockRecord) => `${h.kind} pid ${h.pid}`;

  return new Promise((resolve) => {
    let finished = false;
    let claimed = false;
    const unsubscribe: (() => void)[] = [];
    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      unsubscribe.forEach((off) => off());
      if (claimed) releaseServePid(deps.pidFile);
      resolve(code);
    };
    log(`starting tack host serve ${TACK_VERSION} (pid ${process.pid})`);
    const other = readServePid(deps.pidFile?.path);
    if (other && other.pid !== (deps.pidFile?.pid ?? process.pid) && (deps.pidFile?.alive ?? isAlive)(other.pid)) {
      error(`another tack host serve (pid ${other.pid}) is running; stop it first with tack host serve stop`);
      finish(1);
      return;
    }
    const duties = (deps.start ?? startExclusiveDuties)(initial, "serve", {
      onWait: (holder) => log(`waiting for the duties lock held by ${holderLabel(holder)}`),
      onAcquire: () => log("acquired the duties lock; running background duties"),
      onRefused: (holder) => {
        error(`another tack host serve (pid ${holder.pid}) already runs duties for this TACK_HOME; stop it first`);
        finish(1);
      },
    });
    if (finished) return;
    let stopping: Promise<void> | undefined;
    const claim = claimServePid({ ...deps.pidFile, now: deps.now, log: process.env[SERVE_LOG_ENV] ?? null });
    if (!claim.claimed) {
      error(claim.holder ? `another tack host serve (pid ${claim.holder.pid}) is running; stop it first with tack host serve stop` : "could not claim the serve pid file; try again");
      stopping = duties.stop().catch(() => {}).then(() => finish(1));
      return;
    }
    claimed = true;
    const stop = (signal: ServeSignal) => {
      if (stopping) return;
      log(`${signal}: stopping`);
      stopping = duties.stop()
        .catch((err) => error(`error while stopping duties: ${(err as Error).message}`))
        .then(() => { log("stopped"); finish(0); });
    };
    let reloading = Promise.resolve();
    const reload = () => {
      if (stopping) return;
      reloading = reloading.then(async () => {
        log("SIGHUP: reloading config");
        let next: TackConfig;
        try {
          next = await deps.loadConfig();
        } catch (err) {
          error(`config reload failed, keeping the previous duties: ${(err as Error).message}`);
          return;
        }
        await duties.reload(next);
        log(duties.holding() ? "config reloaded; duties restarted" : "config reloaded");
      });
    };
    unsubscribe.push(signals("SIGINT", () => stop("SIGINT")), signals("SIGTERM", () => stop("SIGTERM")), signals("SIGHUP", reload));
  });
}

export async function serveCommand(config: TackConfig, opts: { check?: boolean; foreground?: boolean; loadConfig: () => Promise<TackConfig> }): Promise<number> {
  const report = serveReadiness(config);
  for (const line of formatReadiness(report)) console.log(line);
  if (opts.check) return report.ok ? 0 : 1;
  console.log("");
  if (!shouldRunForeground(opts)) return startDaemon();
  quietWarnings();
  return runServe(config, { loadConfig: opts.loadConfig });
}
