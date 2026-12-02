import { isAbsolute, join, resolve } from "node:path";
import type { AgentSandbox } from "./schema";

const GLOB_CHARS = /[*?[\]{}]/;

export interface ResolvedSandbox {
  /** Concrete paths only; undefined when nothing is left to grant. */
  sandbox: AgentSandbox | undefined;
  /** Glob entries that matched nothing on disk and were dropped. */
  unmatched: string[];
}

/**
 * Expands glob entries in `readPaths` / `writePaths` against the filesystem at
 * agent launch, so runtimes only ever see concrete paths. Literal entries pass
 * through unchanged (even if missing); `allowedDomains` is untouched.
 */
export function resolveSandboxPaths(sandbox: AgentSandbox | undefined): ResolvedSandbox {
  if (!sandbox) return { sandbox: undefined, unmatched: [] };
  const unmatched = new Set<string>();
  const expand = (entries: string[]) => {
    const out = new Set<string>();
    for (const entry of entries) {
      if (!GLOB_CHARS.test(entry)) { out.add(entry); continue; }
      const matches = expandGlob(entry);
      if (!matches.length) unmatched.add(entry);
      for (const m of matches) out.add(m);
    }
    return [...out];
  };
  const resolved = { allowedDomains: sandbox.allowedDomains, readPaths: expand(sandbox.readPaths), writePaths: expand(sandbox.writePaths) };
  return {
    sandbox: Object.values(resolved).some((v) => v.length) ? resolved : undefined,
    unmatched: [...unmatched],
  };
}

function expandGlob(entry: string): string[] {
  const segments = entry.replace(/(.)\/+$/, "$1").split("/");
  const firstGlob = segments.findIndex((s) => GLOB_CHARS.test(s));
  const prefix = segments.slice(0, firstGlob).join("/") || (isAbsolute(entry) ? "/" : ".");
  const pattern = segments.slice(firstGlob).join("/");
  const cwd = resolve(prefix);
  try {
    const matches = [...new Bun.Glob(pattern).scanSync({ cwd, onlyFiles: false, followSymlinks: false })];
    return matches.map((m) => join(cwd, m)).sort();
  } catch {
    return []; // missing or non-directory static prefix
  }
}
