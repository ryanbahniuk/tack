import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Layout } from "../cli/inbox";
import type { InsightRange } from "../cli/stats";
import { TACK_HOME } from "../paths";
import type { PaneSizes } from "./layout";
import type { ViewName } from "./views";

export interface DashboardState {
  sessionId?: string;
  prId?: string;
  inboxId?: string;
  range?: InsightRange;
  showArchived?: boolean;
  layout?: Layout;
  wide?: boolean;
  notice?: { view: ViewName; text: string; at: number };
  ghMissing?: boolean;
  jiraUnavailable?: boolean;
  githubHostWarning?: string;
  prefix?: string;
  nested?: boolean;
  opened?: Partial<Record<ViewName, number>>;
  panes?: PaneSizes;
}

export function dashboardDir(): string {
  return join(TACK_HOME, "dashboard");
}

const statePath = (dir: string) => join(dir, "state.json");

export function readState(dir = dashboardDir()): DashboardState {
  try {
    const value: unknown = JSON.parse(readFileSync(statePath(dir), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as DashboardState) : {};
  } catch {
    return {};
  }
}

export function writeAtomic(path: string, content: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

const STALE_LOCK_MS = 2000;

function withLock<T>(dir: string, run: () => T): T {
  const lock = join(dir, "state.lock");
  const deadline = Date.now() + STALE_LOCK_MS * 2;
  let held = false;
  while (!held && Date.now() < deadline) {
    try {
      mkdirSync(lock);
      held = true;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmdirSync(lock);
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      } catch {}
    }
  }
  try {
    return run();
  } finally {
    if (held) try { rmdirSync(lock); } catch {}
  }
}

const listeners = new Map<string, Set<() => void>>();

export function updateState(patch: Partial<DashboardState> | ((state: DashboardState) => Partial<DashboardState>), dir = dashboardDir()): DashboardState {
  mkdirSync(dir, { recursive: true });
  const written = withLock(dir, () => {
    const current = readState(dir);
    const next = { ...current, ...(typeof patch === "function" ? patch(current) : patch) };
    writeAtomic(statePath(dir), JSON.stringify(next));
    return next;
  });
  for (const notify of listeners.get(dir) ?? []) notify();
  return written;
}

export function watchState(listener: (state: DashboardState) => void, dir = dashboardDir(), pollMs = 1000): () => void {
  mkdirSync(dir, { recursive: true });
  let last = JSON.stringify(readState(dir));
  const check = () => {
    const state = readState(dir);
    const next = JSON.stringify(state);
    if (next === last) return;
    last = next;
    listener(state);
  };
  let watcher: ReturnType<typeof watch> | undefined;
  try {
    watcher = watch(dir, check);
    watcher.on("error", () => {});
  } catch {}
  const timer = setInterval(check, pollMs);
  const local = listeners.get(dir) ?? new Set();
  listeners.set(dir, local.add(check));
  return () => {
    local.delete(check);
    clearInterval(timer);
    watcher?.close();
  };
}
