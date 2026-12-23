import { statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { AgentSandbox } from "./schema";

const GLOB_CHARS = /[*?[\]{}]/;

/** A glob that needs a filesystem walk and matches more than this many paths is not granted. */
export const MAX_GLOB_MATCHES = 256;

export interface ResolvedSandbox {
  /** Concrete paths only; undefined when nothing is left to grant. */
  sandbox: AgentSandbox | undefined;
  /** Glob entries that matched nothing on disk and were dropped. */
  unmatched: string[];
  /** Glob entries that matched more than `MAX_GLOB_MATCHES` paths and were dropped. */
  tooBroad: string[];
  /** Entries dropped because an ancestor entry already grants them. */
  redundant: RedundantEntry[];
}

export interface RedundantEntry {
  entry: string;
  coveredBy: string;
}

/**
 * Expands glob entries in `readPaths` / `writePaths` against the filesystem at
 * agent launch, so runtimes only ever see concrete paths. Literal entries pass
 * through unchanged (even if missing); `allowedDomains` and
 * `allowLocalBinding` are untouched.
 *
 * A trailing run of `**` / `*` segments (`dir/**`, `dir/**\/*`) resolves to the
 * directories before it without walking them, since a directory grant already
 * covers its subtree. Entries under another entry of the same list are dropped and
 * reported as redundant, as are `readPaths` under a `writePaths` entry (writable
 * paths are readable too). A walking glob over `MAX_GLOB_MATCHES` grants nothing, so one broad pattern
 * can never overflow the runtime's argv.
 */
export function resolveSandboxPaths(sandbox: AgentSandbox | undefined): ResolvedSandbox {
  if (!sandbox) return { sandbox: undefined, unmatched: [], tooBroad: [], redundant: [] };
  const unmatched = new Set<string>();
  const tooBroad = new Set<string>();
  const expand = (entries: string[]) => {
    const out: string[] = [];
    for (const entry of entries) {
      if (!GLOB_CHARS.test(entry)) { out.push(entry); continue; }
      const matches = expandGlob(entry);
      if (matches === null) tooBroad.add(entry);
      else if (!matches.length) unmatched.add(entry);
      else out.push(...matches);
    }
    return out;
  };
  const reads = expand(sandbox.readPaths);
  const writes = prune(expand(sandbox.writePaths));
  const readsPruned = prune(reads, writes.kept);
  const resolved = { allowedDomains: sandbox.allowedDomains, readPaths: readsPruned.kept, writePaths: writes.kept, ...(sandbox.allowLocalBinding ? { allowLocalBinding: true } : {}), ...(sandbox.unsandboxedCommands !== undefined ? { unsandboxedCommands: sandbox.unsandboxedCommands } : {}) };
  const redundant = [...readsPruned.redundant, ...writes.redundant];
  return {
    sandbox: Object.values(resolved).some((v) => v === true || (Array.isArray(v) && v.length)) ? resolved : undefined,
    unmatched: [...unmatched],
    tooBroad: [...tooBroad],
    redundant,
  };
}

/** Drops duplicates and entries under another entry, keeping first-seen order. */
export function pruneDescendants(paths: string[]): string[] {
  return prune(paths).kept;
}

/**
 * Like `pruneDescendants`, also dropping entries at or under one in `coveringList`,
 * and reporting what was dropped for an ancestor. Plain duplicates aren't reported.
 */
function prune(paths: string[], coveringList: string[] = []): { kept: string[]; redundant: RedundantEntry[] } {
  const firstByKey = new Map<string, string>();
  for (const p of paths) if (!firstByKey.has(comparable(p))) firstByKey.set(comparable(p), p);
  const covering = new Map(coveringList.map((p) => [comparable(p), p]));
  const kept: string[] = [];
  const redundant: RedundantEntry[] = [];
  for (const [key, entry] of firstByKey) {
    const up = ancestors(key);
    const inList = up.find((a) => firstByKey.has(a));
    const coveredBy = inList !== undefined ? firstByKey.get(inList) : [key, ...up].map((a) => covering.get(a)).find((c) => c !== undefined);
    if (coveredBy === undefined) kept.push(entry);
    else redundant.push({ entry, coveredBy });
  }
  return { kept, redundant };
}

function comparable(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") || "/" : p;
}

function ancestors(p: string): string[] {
  const out: string[] = [];
  for (let cur = p, up = dirname(cur); up !== cur; cur = up, up = dirname(cur)) out.push(up);
  return out;
}

/** Concrete matches, `[]` when nothing matched, or `null` when over `MAX_GLOB_MATCHES`. */
function expandGlob(entry: string): string[] | null {
  const segments = entry.replace(/(.)\/+$/, "$1").split("/");
  const firstRecursive = segments.indexOf("**");
  if (firstRecursive !== -1 && segments.slice(firstRecursive).every((s) => s === "**" || s === "*")) {
    const prefix = segments.slice(0, firstRecursive).join("/") || (isAbsolute(entry) ? "/" : ".");
    if (GLOB_CHARS.test(prefix)) return walk(prefix, true);
    return isDirectory(prefix) ? [resolve(prefix)] : [];
  }
  return walk(entry, false);
}

function walk(entry: string, dirsOnly: boolean): string[] | null {
  const segments = entry.split("/");
  const firstGlob = segments.findIndex((s) => GLOB_CHARS.test(s));
  const prefix = segments.slice(0, firstGlob).join("/") || (isAbsolute(entry) ? "/" : ".");
  const pattern = segments.slice(firstGlob).join("/");
  const cwd = resolve(prefix);
  const kept = new Set<string>();
  try {
    for (const m of new Bun.Glob(pattern).scanSync({ cwd, onlyFiles: false, followSymlinks: false })) {
      const path = join(cwd, m);
      if (dirsOnly && !isDirectory(path)) continue;
      if (kept.has(path) || ancestors(path).some((a) => kept.has(a))) continue;
      for (const k of kept) if (k.startsWith(`${path}/`)) kept.delete(k);
      kept.add(path);
      if (kept.size > MAX_GLOB_MATCHES) return null;
    }
  } catch {
    return []; // missing or non-directory static prefix
  }
  return [...kept].sort();
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
