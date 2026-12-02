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
}

/**
 * Expands glob entries in `readPaths` / `writePaths` against the filesystem at
 * agent launch, so runtimes only ever see concrete paths. Literal entries pass
 * through unchanged (even if missing); `allowedDomains` is untouched.
 *
 * A trailing run of `**` / `*` segments (`dir/**`, `dir/**\/*`) resolves to the
 * directories before it without walking them, since a directory grant already
 * covers its subtree. Entries under another entry of the same list are dropped,
 * and a walking glob over `MAX_GLOB_MATCHES` grants nothing, so one broad pattern
 * can never overflow the runtime's argv.
 */
export function resolveSandboxPaths(sandbox: AgentSandbox | undefined): ResolvedSandbox {
  if (!sandbox) return { sandbox: undefined, unmatched: [], tooBroad: [] };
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
    return pruneDescendants(out);
  };
  const resolved = { allowedDomains: sandbox.allowedDomains, readPaths: expand(sandbox.readPaths), writePaths: expand(sandbox.writePaths) };
  return {
    sandbox: Object.values(resolved).some((v) => v.length) ? resolved : undefined,
    unmatched: [...unmatched],
    tooBroad: [...tooBroad],
  };
}

/** Drops duplicates and entries under another entry, keeping first-seen order. */
export function pruneDescendants(paths: string[]): string[] {
  const firstByKey = new Map<string, string>();
  for (const p of paths) if (!firstByKey.has(comparable(p))) firstByKey.set(comparable(p), p);
  return [...firstByKey].filter(([key]) => !ancestors(key).some((a) => firstByKey.has(a))).map(([, p]) => p);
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
