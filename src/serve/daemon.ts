import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import pc from "picocolors";
import { readDutiesLock, type DutiesLockRecord } from "../duties/lock";
import { DUTIES_LOCK, SERVE_LOG, SERVE_PID } from "../paths";
import { isAlive, selfInvocation } from "../process/self";
import { liveServe, readServePid } from "./pidfile";

export const SERVE_LOG_ROTATE_BYTES = 10 * 1024 * 1024;
export const SERVE_LOG_ENV = "TACK_SERVE_LOG";

/** systemd sets INVOCATION_ID for every unit it runs; a unit calling plain `tack host serve` must stay in the foreground. */
export function shouldRunForeground(opts: { foreground?: boolean }, env: NodeJS.ProcessEnv = process.env): boolean {
  return opts.foreground === true || Boolean(env.INVOCATION_ID);
}

export interface ServeProcessDeps {
  pidPath?: string;
  alive?: (pid: number) => boolean;
  dutiesLock?: () => DutiesLockRecord | null;
  sleep?: (ms: number) => Promise<void>;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

export interface RunningServe { pid: number; startedAt: string; log: string | null; source: "pid-file" | "duties-lock" }

/** A serve started without serve.pid (an older tack) is still found through the duties lock it holds. */
export function findServe(deps: Pick<ServeProcessDeps, "pidPath" | "alive" | "dutiesLock"> = {}): RunningServe | null {
  const alive = deps.alive ?? isAlive;
  const recorded = liveServe({ path: deps.pidPath, alive });
  if (recorded) return { ...recorded, source: "pid-file" };
  const lock = (deps.dutiesLock ?? (() => readDutiesLock(DUTIES_LOCK)))();
  return lock?.kind === "serve" && alive(lock.pid) ? { pid: lock.pid, startedAt: lock.startedAt, log: null, source: "duties-lock" } : null;
}

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface DaemonDeps extends ServeProcessDeps {
  logPath?: string;
  /** Starts the detached foreground serve with this log fd for stdout and stderr; returns its pid. */
  spawnServe?: (logFd: number, logPath: string) => number | undefined;
  waitMs?: number;
  pollMs?: number;
  rotateBytes?: number;
}

function spawnDetachedServe(logFd: number, logPath: string): number | undefined {
  const { command, args } = selfInvocation();
  const child = spawn(command, [...args, "host", "serve", "--foreground"], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, [SERVE_LOG_ENV]: logPath },
  });
  child.on("error", () => {});
  child.unref();
  return child.pid;
}

export function rotateServeLog(path: string, maxBytes: number): boolean {
  try {
    if (statSync(path).size <= maxBytes) return false;
    renameSync(path, `${path}.1`);
    return true;
  } catch {
    return false;
  }
}

export function logTail(path: string, lines = 20): string {
  try {
    return readFileSync(path, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

export const SERVE_HINT = "tack host serve status | logs | stop | reload";

/** Spawns `host serve --foreground` detached and returns the exit code once it has claimed the pid file. */
export async function startDaemon(deps: DaemonDeps = {}): Promise<number> {
  const out = deps.out ?? console.log;
  const err = deps.err ?? console.error;
  const logPath = deps.logPath ?? SERVE_LOG;
  const pidPath = deps.pidPath ?? SERVE_PID;
  const alive = deps.alive ?? isAlive;
  const sleep = deps.sleep ?? sleepMs;

  const running = findServe({ pidPath, alive, dutiesLock: deps.dutiesLock });
  if (running) {
    err(`tack host serve is already running (pid ${running.pid})${running.log ? `; log: ${running.log}` : ""}`);
    err(pc.dim(`Stop it with: tack host serve stop`));
    return 1;
  }

  mkdirSync(dirname(logPath), { recursive: true });
  rotateServeLog(logPath, deps.rotateBytes ?? SERVE_LOG_ROTATE_BYTES);
  const fd = openSync(logPath, "a");
  let childPid: number | undefined;
  try {
    childPid = (deps.spawnServe ?? spawnDetachedServe)(fd, logPath);
  } finally {
    closeSync(fd);
  }
  if (!childPid) {
    err(pc.red("Failed to start tack host serve in the background."));
    return 1;
  }

  const pollMs = deps.pollMs ?? 100;
  let waited = 0;
  while (waited < (deps.waitMs ?? 2000)) {
    await sleep(pollMs);
    waited += pollMs;
    if (!alive(childPid)) break;
    if (readServePid(pidPath)?.pid === childPid) {
      out(`tack host serve running in the background (pid ${childPid}); log: ${logPath}`);
      out(pc.dim(`Manage it with: ${SERVE_HINT}`));
      return 0;
    }
  }
  if (!alive(childPid)) {
    err(pc.red(`tack host serve exited right after starting (pid ${childPid}). Last lines of ${logPath}:`));
    const tail = logTail(logPath);
    if (tail) err(tail);
    return 1;
  }
  out(`tack host serve started in the background (pid ${childPid}) but has not reported ready yet; log: ${logPath}`);
  out(pc.dim(`Check on it with: ${SERVE_HINT}`));
  return 0;
}

export interface StopDeps extends ServeProcessDeps {
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
}

export async function stopServe(deps: StopDeps = {}): Promise<number> {
  const out = deps.out ?? console.log;
  const err = deps.err ?? console.error;
  const alive = deps.alive ?? isAlive;
  const sleep = deps.sleep ?? sleepMs;
  const now = deps.now ?? Date.now;
  const record = findServe({ pidPath: deps.pidPath, alive, dutiesLock: deps.dutiesLock });
  if (!record) {
    out("tack host serve is not running");
    return 0;
  }
  (deps.kill ?? process.kill)(record.pid, "SIGTERM");
  const deadline = now() + (deps.timeoutMs ?? 30_000);
  while (alive(record.pid)) {
    if (now() >= deadline) {
      err(pc.red(`tack host serve (pid ${record.pid}) is still running ${Math.round((deps.timeoutMs ?? 30_000) / 1000)}s after SIGTERM`));
      return 1;
    }
    await sleep(deps.pollMs ?? 100);
  }
  out(`tack host serve stopped (pid ${record.pid})`);
  return 0;
}

export function reloadServe(deps: StopDeps = {}): number {
  const out = deps.out ?? console.log;
  const record = findServe(deps);
  if (!record) {
    (deps.err ?? console.error)("tack host serve is not running");
    return 1;
  }
  (deps.kill ?? process.kill)(record.pid, "SIGHUP");
  out(`Sent SIGHUP to tack host serve (pid ${record.pid}); it reloads the config`);
  return 0;
}

export interface StatusDeps extends ServeProcessDeps {
  dutiesLock?: () => DutiesLockRecord | null;
}

export function serveStatus(deps: StatusDeps = {}): number {
  const out = deps.out ?? console.log;
  const record = findServe(deps);
  if (!record) {
    out("tack host serve is not running");
    return 1;
  }
  const lock = (deps.dutiesLock ?? (() => readDutiesLock(DUTIES_LOCK)))();
  const duties = lock?.pid === record.pid
    ? "running background duties"
    : lock
      ? `waiting for the duties lock held by ${lock.kind} pid ${lock.pid}`
      : "waiting for the duties lock";
  out(`tack host serve is running (pid ${record.pid})`);
  out(`  started  ${record.startedAt}`);
  out(`  duties   ${duties}`);
  out(`  log      ${record.log ?? "none (running in the foreground)"}`);
  if (record.source === "duties-lock") out("  note     no serve.pid; found through the duties lock (started by an older tack)");
  return 0;
}
