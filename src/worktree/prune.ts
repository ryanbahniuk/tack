import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";

/**
 * `tack prune`: removes local `tack/...` branches and `refs/tack-base/...` fork-point
 * refs left behind by sessions that are no longer in the Tack DB. Remote branches
 * are never touched, and neither are refs of sessions the DB still knows (active,
 * on hold or archived).
 */

export interface PruneKept { ref: string; reason: string }

export interface ProjectPrune {
  project: string;
  repo: string;
  /** Refs deleted (with `apply`) or that would be deleted (dry run). */
  remove: string[];
  kept: PruneKept[];
  failed: Array<{ ref: string; error: string }>;
  error?: string;
}

const SESSION = /^ses_[A-Za-z0-9]+$/;

function run(args: string[], cwd: string): { ok: boolean; out: string; err: string } {
  try {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr || r.error?.message || "").trim() };
  } catch (error) {
    return { ok: false, out: "", err: (error as Error).message };
  }
}

function sameDir(a: string, b: string): boolean {
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
}

/** `refs/heads/tack/<rest>` ↔ `refs/tack-base/<rest>`; `rest` starts with the session
 * id, or with `pr/<sessionId>` for standard PR branches. */
function parse(ref: string): { kind: "branch" | "base"; rest: string; sessionId: string } | null {
  const m = /^refs\/(?:heads\/tack|tack-base)\/(.+)$/.exec(ref);
  if (!m) return null;
  const rest = m[1]!;
  const parts = rest.split("/");
  const sessionId = parts[0] === "pr" ? parts[1] : parts[0];
  if (!sessionId || !SESSION.test(sessionId) || parts.length < (parts[0] === "pr" ? 3 : 2)) return null;
  return { kind: ref.startsWith("refs/heads/") ? "branch" : "base", rest, sessionId };
}

/** Branches checked out in a worktree that still exists; entries git marks
 * `prunable` (their directory is gone) don't hold a branch. */
function checkedOutBranches(repo: string): Map<string, string> {
  const out = new Map<string, string>();
  const list = run(["worktree", "list", "--porcelain"], repo);
  if (!list.ok) return out;
  for (const block of list.out.split(/\n\n+/)) {
    const lines = block.split("\n");
    if (lines.some(l => l.startsWith("prunable"))) continue;
    const path = lines.find(l => l.startsWith("worktree "))?.slice("worktree ".length) ?? "";
    const branch = lines.find(l => l.startsWith("branch "))?.slice("branch ".length);
    if (branch) out.set(branch, path);
  }
  return out;
}

export function pruneProject(
  project: { name: string; path: string }, knownSessions: Set<string>,
  opts: { apply?: boolean; includeUnpushed?: boolean } = {},
): ProjectPrune {
  const result: ProjectPrune = { project: project.name, repo: project.path, remove: [], kept: [], failed: [] };
  const top = run(["rev-parse", "--show-toplevel"], project.path);
  if (!top.ok || !sameDir(top.out, project.path)) return { ...result, error: top.err || `not a git repository root: ${project.path}` };
  const refs = run(["for-each-ref", "--format=%(refname)", "refs/heads/tack/", "refs/tack-base/"], project.path);
  if (!refs.ok) return { ...result, error: refs.err || "git for-each-ref failed" };
  const orphans = refs.out.split("\n").filter(Boolean).flatMap(ref => {
    const p = parse(ref);
    return p && !knownSessions.has(p.sessionId) ? [{ ref, ...p }] : [];
  });
  const checkedOut = checkedOutBranches(project.path);
  const keptRests = new Map<string, string>();
  for (const o of orphans.filter(o => o.kind === "branch")) {
    const where = checkedOut.get(o.ref);
    if (where !== undefined) { keptRests.set(o.rest, `checked out in ${where}`); continue; }
    if (opts.includeUnpushed) continue;
    const count = run(["rev-list", "--count", o.ref, "--not", "--remotes"], project.path);
    const unpushed = count.ok ? Number(count.out) : NaN;
    if (unpushed !== 0) keptRests.set(o.rest, `unpushed, kept (${Number.isNaN(unpushed) ? "could not compare with remotes" : `${unpushed} commit(s) not on any remote`}; --include-unpushed deletes it)`);
  }
  for (const o of orphans) {
    const reason = keptRests.get(o.rest);
    if (reason) result.kept.push({ ref: o.ref, reason: o.kind === "base" ? `fork point of a kept branch (${reason})` : reason });
    else result.remove.push(o.ref);
  }
  if (!opts.apply || !result.remove.length) return result;
  run(["worktree", "prune"], project.path);
  const deleted: string[] = [];
  for (const ref of result.remove) {
    const r = ref.startsWith("refs/heads/")
      ? run(["branch", "-D", ref.slice("refs/heads/".length)], project.path)
      : run(["update-ref", "-d", ref], project.path);
    if (r.ok) deleted.push(ref);
    else result.failed.push({ ref, error: r.err || r.out });
  }
  run(["worktree", "prune"], project.path);
  return { ...result, remove: deleted };
}

export function pruneProjects(
  projects: Array<{ name: string; path: string }>, knownSessions: Set<string>,
  opts: { apply?: boolean; includeUnpushed?: boolean } = {},
): ProjectPrune[] {
  return projects.map(p => pruneProject(p, knownSessions, opts));
}

export function formatPruneReport(results: ProjectPrune[], apply: boolean): string[] {
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${r.project} (${r.repo})`);
    if (r.error) { lines.push(`  skipped: ${r.error}`); continue; }
    if (!r.remove.length && !r.kept.length && !r.failed.length) { lines.push("  nothing to prune"); continue; }
    for (const ref of r.remove) lines.push(`  ${apply ? "deleted" : "would delete"} ${ref}`);
    for (const k of r.kept) lines.push(`  kept ${k.ref} — ${k.reason}`);
    for (const f of r.failed) lines.push(`  failed ${f.ref} — ${f.error}`);
  }
  if (!apply) lines.push("Dry run: nothing was deleted. Re-run with --apply to delete.");
  return lines;
}
