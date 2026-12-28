import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SERVE_PID } from "../paths";
import { isAlive } from "../process/self";

/** `log` is null when serve runs in the foreground and writes to its own terminal or journal. */
export interface ServePidRecord { pid: number; startedAt: string; log: string | null }
export type ServePidClaim = { claimed: true } | { claimed: false; holder: ServePidRecord | null };

export interface ServePidDeps {
  path?: string;
  pid?: number;
  alive?: (pid: number) => boolean;
  now?: () => Date;
  log?: string | null;
}

export function readServePid(path: string = SERVE_PID): ServePidRecord | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (Number.isInteger(raw?.pid) && raw.pid > 0) return { pid: raw.pid, startedAt: String(raw.startedAt ?? ""), log: typeof raw.log === "string" ? raw.log : null };
  } catch {}
  return null;
}

/** The recorded serve, only when its process is still alive. */
export function liveServe(deps: Pick<ServePidDeps, "path" | "alive"> = {}): ServePidRecord | null {
  const record = readServePid(deps.path);
  return record && (deps.alive ?? isAlive)(record.pid) ? record : null;
}

/** Same exclusive-create as the duties lock: a pid file naming a dead pid, our own pid, or garbage is stale and taken over. */
export function claimServePid(deps: ServePidDeps = {}): ServePidClaim {
  const path = deps.path ?? SERVE_PID;
  const pid = deps.pid ?? process.pid;
  const alive = deps.alive ?? isAlive;
  const record: ServePidRecord = { pid, startedAt: (deps.now?.() ?? new Date()).toISOString(), log: deps.log ?? null };
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${pid}.tmp`;
  writeFileSync(temp, JSON.stringify(record));
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(temp, path);
        return { claimed: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const holder = readServePid(path);
      if (holder && holder.pid !== pid && alive(holder.pid)) return { claimed: false, holder };
      rmSync(path, { force: true });
    }
    return { claimed: false, holder: null };
  } finally {
    rmSync(temp, { force: true });
  }
}

export function releaseServePid(deps: Pick<ServePidDeps, "path" | "pid"> = {}): boolean {
  const path = deps.path ?? SERVE_PID;
  if (readServePid(path)?.pid !== (deps.pid ?? process.pid)) return false;
  rmSync(path, { force: true });
  return true;
}
