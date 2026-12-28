import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TackConfig } from "../config/schema";
import { DUTIES_LOCK } from "../paths";
import { isAlive } from "../process/self";
import { startBackgroundDuties } from "./index";

export type DutiesKind = "serve" | "dashboard";
export interface DutiesLockRecord { pid: number; kind: DutiesKind; startedAt: string }
/** `holder` is null only when the lock kept changing under us; just try again later. */
export type AcquireResult = { acquired: true } | { acquired: false; holder: DutiesLockRecord | null };

export interface DutiesLockDeps {
  path?: string;
  pid?: number;
  alive?: (pid: number) => boolean;
  now?: () => Date;
}

export function readDutiesLock(path: string = DUTIES_LOCK): DutiesLockRecord | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (Number.isInteger(raw?.pid) && raw.pid > 0 && (raw.kind === "serve" || raw.kind === "dashboard")) return raw;
  } catch {}
  return null;
}

/** Hard-linking a fully written temp file is an exclusive create that readers never see half-written.
 * A lock recording a dead pid, our own pid, or garbage is stale and taken over. */
export function acquireDutiesLock(kind: DutiesKind, deps: DutiesLockDeps = {}): AcquireResult {
  const path = deps.path ?? DUTIES_LOCK;
  const pid = deps.pid ?? process.pid;
  const alive = deps.alive ?? isAlive;
  const record: DutiesLockRecord = { pid, kind, startedAt: (deps.now?.() ?? new Date()).toISOString() };
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${pid}.tmp`;
  writeFileSync(temp, JSON.stringify(record));
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(temp, path);
        return { acquired: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const holder = readDutiesLock(path);
      if (holder && holder.pid !== pid && alive(holder.pid)) return { acquired: false, holder };
      rmSync(path, { force: true });
    }
    return { acquired: false, holder: null };
  } finally {
    rmSync(temp, { force: true });
  }
}

export function releaseDutiesLock(deps: Pick<DutiesLockDeps, "path" | "pid"> = {}): boolean {
  const path = deps.path ?? DUTIES_LOCK;
  if (readDutiesLock(path)?.pid !== (deps.pid ?? process.pid)) return false;
  rmSync(path, { force: true });
  return true;
}

export const DUTIES_RETRY_MS = 10_000;

export interface ExclusiveDutiesDeps extends DutiesLockDeps {
  start?: (config: TackConfig) => () => Promise<void>;
  retryMs?: number;
  /** Called when we start waiting, and again whenever the holder changes. */
  onWait?: (holder: DutiesLockRecord) => void;
  onAcquire?: () => void;
  /** `serve` only: another live `serve` holds the lock. Retrying stops. */
  onRefused?: (holder: DutiesLockRecord) => void;
}

export interface ExclusiveDuties {
  holding: () => boolean;
  /** Restarts running duties with a new config without giving up the lock. */
  reload: (config: TackConfig) => Promise<void>;
  stop: () => Promise<void>;
}

export function startExclusiveDuties(initial: TackConfig, kind: DutiesKind, deps: ExclusiveDutiesDeps = {}): ExclusiveDuties {
  const start = deps.start ?? startBackgroundDuties;
  let config = initial;
  let held = false;
  let stopped = false;
  let stopDuties: (() => Promise<void>) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastHolder: number | undefined;
  const clear = () => { clearInterval(timer); timer = undefined; };
  const attempt = (): boolean => {
    const result = acquireDutiesLock(kind, deps);
    if (result.acquired) {
      clear();
      held = true;
      deps.onAcquire?.();
      stopDuties = start(config);
      return true;
    }
    const holder = result.holder;
    if (!holder) return false;
    if (kind === "serve" && holder.kind === "serve") {
      clear();
      stopped = true;
      deps.onRefused?.(holder);
      return true;
    }
    if (holder.pid !== lastHolder) {
      lastHolder = holder.pid;
      deps.onWait?.(holder);
    }
    return false;
  };
  if (!attempt()) timer = setInterval(attempt, deps.retryMs ?? DUTIES_RETRY_MS);
  return {
    holding: () => held,
    async reload(next) {
      config = next;
      const running = stopDuties;
      if (!running) return;
      stopDuties = undefined;
      await running();
      if (!stopped) stopDuties = start(config);
    },
    async stop() {
      stopped = true;
      clear();
      const running = stopDuties;
      stopDuties = undefined;
      try {
        await running?.();
      } finally {
        if (held) releaseDutiesLock(deps);
        held = false;
      }
    },
  };
}
