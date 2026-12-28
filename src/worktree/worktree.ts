import { isBaseCacheFresh, recordBaseCacheFreshness } from "./base-freshness";
import type { TackConfig } from "../config/schema";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { SNAPSHOTS_DIR, WORKTREES_DIR } from "../paths";
import { acquirePrimaryLock, releasePrimaryLock, type PrimaryWorktreeLock } from "../db";
import { networkGitEnv, networkGitEnvAsync, type GitEnv } from "./git-env";

export interface Worktree {
  repo: string;
  path: string;
  branch: string;
  /** The commit the branch forked from. Diffs are taken against this so an agent's
   * committed work (it commits and opens PRs) shows up — `git diff HEAD` would
   * only capture uncommitted changes and read empty after a commit. */
  base: string;
}

function git(args: string[], cwd: string, env?: GitEnv): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", ...(env ? { env } : {}) });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").trim()}`);
  }
  return (r.stdout ?? "").trim();
}

/** Worktrees are scoped per session, then per agent, so many agents can touch the
 * same project within one session without colliding. */
export function sessionWorktreesRoot(sessionId: string): string {
  return join(WORKTREES_DIR, sessionId);
}

export function primaryWorktreePath(sessionId: string, project: string): string {
  if (!project || project === "." || project === ".." || /[/\\]/.test(project)) throw new Error(`Invalid project name: ${project}`);
  return join(sessionWorktreesRoot(sessionId), "primary", project);
}

export class PrimaryWorktreeLocked extends Error {
  constructor(public holder: PrimaryWorktreeLock) {
    super(`Primary worktree is held by ${holder.holder_agent_id} (${holder.kind}, pid ${holder.pid})`);
  }
}

export function createPrimaryWorktree(repo: string, sessionId: string, project: string): Worktree {
  assertRepoRoot(repo);
  const path = primaryWorktreePath(sessionId, project);
  const branch = `tack/${sessionId}/primary`;
  const base = resolveStartPoint(repo);
  mkdirSync(join(sessionWorktreesRoot(sessionId), "primary"), { recursive: true });
  const previous = tryResolveCommit(repo, `refs/heads/${branch}`);
  if (previous) git(["update-ref", prFixBackupRef("manual", `${Date.now()}-${process.pid}`), previous], repo);
  git(["worktree", "add", "--no-track", "-B", branch, path, base], repo);
  git(["update-ref", baseRef(branch), base], repo);
  return { repo, path, branch, base };
}

export function acquirePrimaryWorktree(repo: string, sessionId: string, project: string, prBranch: string, holder: string, pid: number, kind: "run" | "manual" = "run"): Worktree {
  const path = primaryWorktreePath(sessionId, project);
  const lock = acquirePrimaryLock(sessionId, project, holder, pid, kind);
  if (!lock.ok) throw new PrimaryWorktreeLocked(lock.holder);
  try {
    assertRepoRoot(repo);
    parkLeftovers(path, sessionId, project);
    git(["fetch", "origin", `+refs/heads/${prBranch}:refs/remotes/origin/${prBranch}`], repo, networkGitEnv(repo));
    const base = git(["rev-parse", `refs/remotes/origin/${prBranch}^{commit}`], repo);
    const branch = `tack/${sessionId}/primary`;
    const backup = prFixBackupRef(holder, `${Date.now()}-${process.pid}`);
    if (existsSync(path)) {
      git(["update-ref", backup, git(["rev-parse", "HEAD"], path)], path);
      git(["checkout", "--force", "--no-track", "-B", branch, base], path);
      git(["reset", "--hard", base], path);
      git(["clean", "-fd"], path);
    } else {
      mkdirSync(join(sessionWorktreesRoot(sessionId), "primary"), { recursive: true });
      const previous = tryResolveCommit(repo, `refs/heads/${branch}`);
      if (previous) git(["update-ref", backup, previous], repo);
      git(["worktree", "add", "--no-track", "-B", branch, path, base], repo);
    }
    git(["update-ref", baseRef(branch), base], repo);
    return { repo, path, branch, base };
  } catch (err) { releasePrimaryLock(sessionId, project, holder); throw err; }
}

export function headBranch(path: string): string | null {
  if (!existsSync(path)) return null;
  const r = spawnSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: path, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

export function parkPrimary(path: string, branch: string, agentId: string): void {
  if (!existsSync(path) || !git(["status", "--porcelain"], path)) return;
  git(["add", "-A"], path);
  const staged = spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: path }).status !== 0;
  if (!staged && !tryResolveCommit(path, "MERGE_HEAD")) return;
  git(["-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", "Park uncommitted changes", "-m", `Tack-Parked: ${agentId}`], path);
  if (headBranch(path) !== branch) git(["update-ref", prFixBackupRef(agentId, `park-${Date.now()}`), "HEAD"], path);
}

export function isParkedCommitMessage(message: string): boolean {
  return /^Tack-Parked: \S+$/m.test(message) || /^WIP: uncommitted changes from agt_[A-Za-z0-9]+$/.test(message.split("\n")[0]!.trim());
}

/** Dirt on a worker or review branch can only be a dead holder's, so it is safe to
 * commit there. Anywhere else it may be the human's, so refuse. */
function parkLeftovers(path: string, sessionId: string, project: string): void {
  if (!existsSync(path) || !git(["status", "--porcelain"], path)) return;
  const branch = headBranch(path);
  const owner = branch?.startsWith(`tack/${sessionId}/`) ? branch.slice(`tack/${sessionId}/`.length) : null;
  if (!branch || !owner || owner === "primary" || owner.includes("/"))
    throw new Error(`Primary worktree for ${project} has uncommitted or untracked changes; preserve them before switching PRs`);
  parkPrimary(path, branch, owner);
}

export type StartPoint = { startPoint: string; base?: string };

export function acquirePrimaryForBranch(repo: string, sessionId: string, project: string,
  target: { branch: string; startPoint?: string | (() => StartPoint); base?: string },
  holder: string, pid: number, kind: "run" | "manual" = "run"): Worktree {
  const path = primaryWorktreePath(sessionId, project);
  const lock = acquirePrimaryLock(sessionId, project, holder, pid, kind);
  if (!lock.ok) throw new PrimaryWorktreeLocked(lock.holder);
  try {
    assertRepoRoot(repo);
    const { branch } = target;
    const present = existsSync(path);
    if (present) {
      parkLeftovers(path, sessionId, project);
      git(["update-ref", prFixBackupRef(holder, `${Date.now()}-${process.pid}`), git(["rev-parse", "HEAD"], path)], path);
    } else {
      mkdirSync(join(sessionWorktreesRoot(sessionId), "primary"), { recursive: true });
      git(["worktree", "prune"], repo);
    }
    const tip = tryResolveCommit(repo, `refs/heads/${branch}`);
    if (tip) {
      if (present) git(["checkout", "--force", branch], path);
      else git(["worktree", "add", path, branch], repo);
      return { repo, path, branch, base: readBaseRef(repo, branch) ?? target.base ?? tip };
    }
    if (!target.startPoint) throw new Error(`Branch ${branch} no longer exists`);
    const start: StartPoint = typeof target.startPoint === "function" ? target.startPoint() : { startPoint: target.startPoint, base: target.base };
    const base = start.base ?? start.startPoint;
    if (present) git(["checkout", "--no-track", "-B", branch, start.startPoint], path);
    else git(["worktree", "add", "--no-track", "-B", branch, path, start.startPoint], repo);
    git(["update-ref", baseRef(branch), base], repo);
    return { repo, path, branch, base };
  } catch (err) { releasePrimaryLock(sessionId, project, holder); throw err; }
}

/** Supervisor snapshot worktrees are scoped per session, then per project (see
 * `syncSnapshot`). This root is the supervisor's whole read grant over projects. */
export function sessionSnapshotsRoot(sessionId: string): string {
  return join(SNAPSHOTS_DIR, sessionId);
}

/**
 * Standardized head-branch nomenclature for PRs an agent opens on behalf of a
 * session without a Jira ticket: `tack/pr/<sessionId>/<slug>`. Jira-linked sessions
 * use `<TICKET>_<description>` and are discovered through stored PR rows. Encoding
 * the session id in the standard branch lets us later
 * discover the PR and tie it back (see `src/projects/prs.ts`). Distinct from the
 * internal `tack/<sessionId>/<agentId>` worktree branches.
 */
export const SESSION_PR_BRANCH_PREFIX = "tack/pr";

function safeSlug(slug: string): string {
  return slug.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "change";
}

export function sessionPrBranch(sessionId: string, slug: string): string {
  return `${SESSION_PR_BRANCH_PREFIX}/${sessionId}/${safeSlug(slug)}`;
}

/** Build a readable, git-safe branch name from a validated Jira key and description. */
export function jiraPrBranchName(key: string, slugOrTitle: string): string {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const text = slugOrTitle.replace(new RegExp(`^${escaped}(?=$|[:_\\/\\s-])[:_\\/\\s-]*`, "i"), "");
  let desc = text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (desc.length > 40) {
    const truncated = desc.slice(0, 40);
    const boundary = desc[40] === "_" ? 40 : truncated.lastIndexOf("_");
    desc = (boundary > 0 ? truncated.slice(0, boundary) : truncated).replace(/_+$/, "");
  }
  return `${key.toUpperCase()}_${desc || "change"}`;
}

/** Check origin once, falling back to stored names when it cannot be reached. */
export async function uniquePrBranch(repo: string, candidate: string, taken: Iterable<string>): Promise<string> {
  const names = new Set(taken);
  try {
    const result = await gitAsync(["ls-remote", "--heads", "origin", `${candidate}*`], repo,
      { timeoutMs: FETCH_TIMEOUT_MS, env: await networkGitEnvAsync(repo) });
    if (result.code === 0 && !result.timedOut) {
      for (const line of result.out.split("\n")) {
        const ref = line.split(/\s+/)[1];
        if (ref?.startsWith("refs/heads/")) names.add(ref.slice("refs/heads/".length));
      }
    }
  } catch {
    // An unavailable git or remote must not prevent the PR attempt.
  }
  let branch = candidate;
  for (let suffix = 2; names.has(branch); suffix++) branch = `${candidate}_${suffix}`;
  return branch;
}

/** Extracts the session id from a PR branch, or null if it isn't one of ours. */
export function sessionIdFromPrBranch(branch: string): string | null {
  const prefix = `${SESSION_PR_BRANCH_PREFIX}/`;
  if (!branch.startsWith(prefix)) return null;
  return branch.slice(prefix.length).split("/")[0] || null;
}

/**
 * Guards against a misconfigured project path: `git` commands walk up to any
 * ancestor repo, so we require the path to BE a git repository root.
 */
function assertRepoRoot(repo: string): void {
  const top = git(["rev-parse", "--show-toplevel"], repo);
  if (realpathSync(top) !== realpathSync(repo)) {
    throw new Error(`project path is not a git repository root: ${repo} (nearest repo root is ${top})`);
  }
}

/** The ref where we stash a worktree branch's fork point, mirroring the branch
 * name under `refs/tack-base/` so the base survives the agent moving HEAD (commits,
 * rebases) and can be recovered on resume. */
export function baseRef(branch: string): string {
  return `refs/tack-base/${branch.startsWith("tack/") ? branch.slice("tack/".length) : `external/${branch}`}`;
}

/** Reads the recorded fork point for a branch, or null if it was never recorded. */
function readBaseRef(repo: string, branch: string): string | null {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", baseRef(branch)], {
    cwd: repo,
    encoding: "utf8",
  });
  const sha = (r.stdout ?? "").trim();
  return r.status === 0 && sha ? sha : null;
}

/** Bounds the pre-worktree / pre-snapshot fetch so an unreachable remote or an auth
 * prompt can't stall agent startup or a supervisor sync; on timeout we just use the
 * already-local remote ref. */
export const FETCH_TIMEOUT_MS = 15_000;

/** `git rev-parse --verify --quiet <ref>^{commit}`, or null if the ref doesn't resolve. */
function tryResolveCommit(repo: string, ref: string): string | null {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: repo,
    encoding: "utf8",
  });
  const sha = (r.stdout ?? "").trim();
  return r.status === 0 && sha ? sha : null;
}

/**
 * The remote default branch as a remote-tracking ref (e.g. `origin/main`), or null
 * if the repo has no origin / no recognizable default. Prefers `origin/HEAD` (set by
 * `git clone`); falls back to the conventional `origin/main` then `origin/master`
 * for remotes added by hand, where `origin/HEAD` is usually unset.
 */
export function remoteDefaultBranch(repo: string): string | null {
  const sym = spawnSync("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
    cwd: repo,
    encoding: "utf8",
  });
  const head = (sym.stdout ?? "").trim();
  if (sym.status === 0 && head.startsWith("origin/") && head !== "origin/HEAD") return head;
  for (const ref of ["origin/main", "origin/master"]) {
    if (tryResolveCommit(repo, `refs/remotes/${ref}`)) return ref;
  }
  return null;
}

/** Fetch argv + env shared by the sync (agent worktree) and async (supervisor
 * snapshot) paths, so both refresh the default branch the same way. */
export function defaultBranchFetch(repo: string, remoteRef: string): { args: string[]; env: GitEnv } {
  return { args: defaultBranchFetchArgs(remoteRef), env: networkGitEnv(repo) };
}

export async function defaultBranchFetchAsync(repo: string, remoteRef: string): Promise<{ args: string[]; env: GitEnv }> {
  return { args: defaultBranchFetchArgs(remoteRef), env: await networkGitEnvAsync(repo) };
}

function defaultBranchFetchArgs(remoteRef: string): string[] {
  return ["fetch", "--quiet", "origin", remoteRef.slice("origin/".length)];
}

/**
 * The commit a new agent worktree should fork from: the tip of the remote default
 * branch, refreshed by a best-effort fetch. Basing on the project's local HEAD went
 * wrong whenever the user's checkout was behind origin or on an unrelated branch —
 * every agent branch started from stale code and its PR came back unmergeable.
 * The fetch is non-fatal (offline, auth failure, timeout all fall back to the
 * already-local `origin/<branch>`), and a repo with no origin at all — e.g. a
 * local-only project — keeps the old behavior of forking from HEAD.
 */
export function resolveStartPoint(repo: string, project?: string, config?: TackConfig, onPhase?: (label: string) => void): string {
  const remoteRef = remoteDefaultBranch(repo);
  if (remoteRef) {
    const fresh = !!project && !!config?.baseCache?.enabled && isBaseCacheFresh(project, config.baseCache.maxAgeSeconds * 1000, remoteRef) && !!tryResolveCommit(repo, `refs/remotes/${remoteRef}`);
    let fetch: ReturnType<typeof spawnSync> | null = null;
    if (!fresh) {
      onPhase?.(`fetching ${remoteRef}`);
      const { args, env } = defaultBranchFetch(repo, remoteRef);
      fetch = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: FETCH_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"], env });
    }
    const sha = tryResolveCommit(repo, `refs/remotes/${remoteRef}`);
    if (sha && fetch?.status === 0 && project) { try { recordBaseCacheFreshness(project, remoteRef, sha); } catch {} }
    if (sha) return sha;
  }
  return git(["rev-parse", "HEAD"], repo);
}

export function dependencyCheckoutPath(sessionId: string, project: string): string {
  return join(sessionWorktreesRoot(sessionId), "deps", project);
}

export function ensureDependencyCheckout(repo: string, sessionId: string, project: string, config?: TackConfig, onPhase?: (label: string) => void): { path: string; branch: string; created: boolean } {
  const path = dependencyCheckoutPath(sessionId, project);
  const remote = remoteDefaultBranch(repo);
  const branch = remote ? remote.slice("origin/".length) : spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout?.trim() || "HEAD";
  if (existsSync(path)) return { path, branch, created: false };
  assertRepoRoot(repo);
  const start = resolveStartPoint(repo, project, config, onPhase);
  mkdirSync(join(sessionWorktreesRoot(sessionId), "deps"), { recursive: true });
  onPhase?.("creating dependency checkout");
  git(["worktree", "add", "--detach", path, start], repo);
  return { path, branch, created: true };
}

/**
 * Creates a fresh git worktree on a new `tack/<sessionId>/<agentId>` branch, forked
 * from the up-to-date remote default branch (`origin/HEAD`, else `origin/main` /
 * `origin/master`, fetched first) rather than the project's local HEAD, so agent
 * branches — and the PRs opened from them — start from current upstream code. Falls
 * back to HEAD only when the repo has no usable origin. See `resolveStartPoint`.
 */
export function createWorktree(repo: string, sessionId: string, agentId: string, project?: string, config?: TackConfig, onPhase?: (label: string) => void): Worktree {
  assertRepoRoot(repo);
  const root = sessionWorktreesRoot(sessionId);
  mkdirSync(root, { recursive: true });
  const path = join(root, agentId);
  const branch = `tack/${sessionId}/${agentId}`;
  const base = resolveStartPoint(repo, project, config, onPhase);
  onPhase?.("creating worktree");
  git(["worktree", "add", "-b", branch, path, base], repo);
  // Pin the fork point so the accumulated diff is recoverable even after the agent
  // commits (which moves the branch HEAD away from `base`).
  git(["update-ref", baseRef(branch), base], repo);
  return { repo, path, branch, base };
}

/**
 * Creates a worktree for a PR-fix agent: instead of forking off the repo's HEAD
 * like `createWorktree`, it forks off the PR's CURRENT remote head, so the fix agent
 * builds on exactly what reviewers are looking at (including any commits pushed
 * since the PR opened). The local branch keeps the usual `tack/<ses>/<agent>` name;
 * the watcher later pushes it (non-force) onto the PR branch. The fork point is
 * pinned like any other worktree, so "did the agent commit anything?" is simply
 * HEAD != base.
 */
export function createPrWorktree(repo: string, sessionId: string, agentId: string, prBranch: string): Worktree {
  assertRepoRoot(repo);
  const root = sessionWorktreesRoot(sessionId);
  mkdirSync(root, { recursive: true });
  const path = join(root, agentId);
  const branch = `tack/${sessionId}/${agentId}`;
  // Explicit refspec so the remote-tracking ref is updated regardless of the repo's
  // fetch config (equivalent to `git fetch origin <prBranch>` with default config).
  git(["fetch", "origin", `+refs/heads/${prBranch}:refs/remotes/origin/${prBranch}`], repo, networkGitEnv(repo));
  const start = `refs/remotes/origin/${prBranch}`;
  const base = git(["rev-parse", start], repo);
  // --no-track: the local branch name differs from the PR branch, and we never want
  // a stray `git push`/`git pull` inside the worktree to act on the PR — the watcher
  // owns pushing.
  git(["worktree", "add", "--no-track", "-b", branch, path, base], repo);
  git(["update-ref", baseRef(branch), base], repo);
  return { repo, path, branch, base };
}

/** Check out a PR branch under its remote name so ordinary git push works. */
export function createManualPrWorktree(repo: string, sessionId: string, agentId: string, branch: string): Worktree {
  assertRepoRoot(repo);
  git(["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], repo, networkGitEnv(repo));
  const remote = `refs/remotes/origin/${branch}`;
  git(["worktree", "prune"], repo);
  if (tryResolveCommit(repo, `refs/heads/${branch}`)) {
    const checked = git(["worktree", "list", "--porcelain"], repo).split("\n").includes(`branch refs/heads/${branch}`);
    if (checked) throw new Error(`Branch ${branch} is already checked out in another worktree`);
    const ahead = git(["rev-list", "--count", `${remote}..refs/heads/${branch}`], repo);
    if (Number(ahead) > 0) throw new Error(`Branch ${branch} has unpushed commits; recover them before creating a workspace`);
    git(["branch", "-D", branch], repo);
  }
  const root = sessionWorktreesRoot(sessionId);
  mkdirSync(root, { recursive: true });
  const path = join(root, agentId);
  const base = git(["rev-parse", remote], repo);
  git(["worktree", "add", "--track", "-b", branch, path, remote], repo);
  git(["update-ref", baseRef(branch), base], repo);
  return { repo, path, branch, base };
}

/** Reattaches to a worktree that already exists at the expected path (resume /
 * retry), recovering its pinned fork point. Null when there's nothing to reuse. */
function reuseWorktree(repo: string, sessionId: string, agentId: string): Worktree | null {
  const path = join(sessionWorktreesRoot(sessionId), agentId);
  if (!existsSync(path)) return null;
  const branch = `tack/${sessionId}/${agentId}`;
  // Recover the pinned fork point; fall back to the worktree's own HEAD only if a
  // legacy worktree predates base-ref recording (yields today's HEAD-only diff).
  const base = readBaseRef(repo, branch) ?? git(["rev-parse", "HEAD"], path);
  return { repo, path, branch, base };
}

/** Attach to a continuation's recorded cwd without creating a replacement. */
export function existingWorktree(repo: string, path: string, branch: string): Worktree {
  if (!existsSync(path)) throw new Error(`Worktree missing: ${path}`);
  return { repo, path, branch, base: readBaseRef(repo, branch) ?? git(["rev-parse", "HEAD"], path) };
}

/** Reuses an existing worktree at the expected path, else creates one (resume-safe). */
export function ensureWorktree(repo: string, sessionId: string, agentId: string, project?: string, config?: TackConfig, onPhase?: (label: string) => void): Worktree {
  const existing = reuseWorktree(repo, sessionId, agentId);
  if (existing) { onPhase?.("reusing worktree"); return existing; }
  return createWorktree(repo, sessionId, agentId, project, config, onPhase);
}

/** `ensureWorktree` for a PR-fix agent: reuse on resume/retry (so a retried run keeps
 * its partial commits), else fork fresh off the PR's remote head. */
export function ensurePrWorktree(repo: string, sessionId: string, agentId: string, prBranch: string): Worktree {
  return reuseWorktree(repo, sessionId, agentId) ?? createPrWorktree(repo, sessionId, agentId, prBranch);
}

/** Check out the remote PR head and pin its merge base for review, reusing on retry. */
export function ensureRemoteReviewWorktree(repo: string, sessionId: string, agentId: string, headBranch: string, baseBranch: string | null): Worktree {
  const existing = reuseWorktree(repo, sessionId, agentId);
  if (existing) return existing;
  assertRepoRoot(repo);
  const root = sessionWorktreesRoot(sessionId);
  mkdirSync(root, { recursive: true });
  const path = join(root, agentId);
  const branch = `tack/${sessionId}/${agentId}`;
  const { startPoint: head, base: mergeBase } = remoteReviewStart(repo, headBranch, baseBranch);
  git(["worktree", "add", "--no-track", "-b", branch, path, head], repo);
  git(["update-ref", baseRef(branch), mergeBase!], repo);
  return { repo, path, branch, base: mergeBase! };
}

export function remoteReviewStart(repo: string, headBranch: string, baseBranch: string | null): StartPoint {
  const base = baseBranch ?? remoteDefaultBranch(repo)?.replace(/^origin\//, "");
  if (!base) throw new Error("Cannot determine the remote default branch for review");
  for (const ref of new Set([headBranch, base]))
    git(["fetch", "origin", `+refs/heads/${ref}:refs/remotes/origin/${ref}`], repo, networkGitEnv(repo));
  const head = `refs/remotes/origin/${headBranch}`;
  return { startPoint: head, base: git(["merge-base", `refs/remotes/origin/${base}`, head], repo) };
}

// Async (`Bun.spawn`) git helpers for the PR watcher, which runs on a timer and so
// must never block on `spawnSync` (see src/prwatch/watch.ts), and for supervisor
// snapshot syncs, which run inside the MCP server and may fan out per project.

export async function gitAsync(
  args: string[],
  cwd: string,
  opts: { timeoutMs?: number; env?: Record<string, string | undefined>; stdin?: string | Uint8Array; raw?: boolean } = {},
): Promise<{ code: number; out: string; err: string; timedOut: boolean; bytes: Uint8Array }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
    stdout: "pipe",
    stderr: "pipe",
    env: opts.env ?? process.env,
  });
  // Kill on timeout rather than abandoning the promise, so a hung fetch can't leak a
  // git process past the caller giving up on it.
  let timedOut = false;
  const timer =
    opts.timeoutMs !== undefined
      ? setTimeout(() => {
          timedOut = true;
          proc.kill();
        }, opts.timeoutMs)
      : undefined;
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const bytes = new Uint8Array(out);
    const text = new TextDecoder().decode(bytes);
    return { code, out: opts.raw ? text : text.trim(), err: err.trim(), timedOut, bytes };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function squashCommitMessage(input: { title: string; body: string; commitSubjects: string[] }): string {
  const subject = input.title.trim().replace(/\s*\n\s*/g, " ");
  const body = input.body.replace(/<!--[\s\S]*?-->/g, "");
  const paragraphs = body.split(/\n\s*\n/);
  let prose = "";
  for (const paragraph of paragraphs) {
    const lines = paragraph.split("\n").map(line => line.trim()).filter(line => line && !/^(?:#{1,6}\s|[-*]\s|\| |>|```|\[!|(?:co-authored-by|signed-off-by):)/i.test(line));
    const candidate = lines.join(" ").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`~]/g, "").trim();
    if (candidate && !/^(?:summary|description|test plan|testing|generated by|this pr)[:\s]*$/i.test(candidate)) { prose = candidate; break; }
  }
  if (prose.length > 400) prose = prose.slice(0, 401).replace(/\s+\S*$/, "").trim();
  const fallback = [...new Set(input.commitSubjects.map(s => s.trim()).filter(Boolean))].slice(0, 10).map(s => `- ${s}`).join("\n");
  return [subject, prose || fallback].filter(Boolean).join("\n\n");
}

export async function squashPrBranch(repoPath: string, options: { headBranch: string; baseBranch?: string | null; message: string | ((subjects: string[]) => string) }): Promise<
  { status: "squashed"; sha: string; base: string; squashed: number } | { status: "unchanged" } | { status: "conflict"; files: string[] } | { status: "error"; error: string }
> {
  try {
    const base = options.baseBranch || remoteDefaultBranch(repoPath)?.replace(/^origin\//, "");
    if (!base) throw new Error("cannot determine the remote default branch");
    const run = async (args: string[], opts: Parameters<typeof gitAsync>[2] = {}) => {
      const result = await gitAsync(args, repoPath, opts);
      if (result.code !== 0) throw new Error((result.err || result.out || "git failed").split("\n")[0]);
      return result.out;
    };
    await run(["fetch", "origin", ...[options.headBranch, base].map(b => `+refs/heads/${b}:refs/remotes/origin/${b}`)], { timeoutMs: FETCH_TIMEOUT_MS, env: await networkGitEnvAsync(repoPath) });
    const oldHead = await run(["rev-parse", "--verify", `refs/remotes/origin/${options.headBranch}^{commit}`]);
    const baseSha = await run(["rev-parse", "--verify", `refs/remotes/origin/${base}^{commit}`]);
    const merge = await gitAsync(["merge-tree", "--write-tree", baseSha, oldHead], repoPath);
    if (merge.code !== 0) {
      const files = [...new Set(merge.out.split("\n").map(line => /^\d+ [0-9a-f]+ \d+\t(.+)$/.exec(line)?.[1]).filter((s): s is string => !!s))];
      return { status: "conflict", files };
    }
    const tree = merge.out.split("\n")[0]!;
    const commit = await run(["cat-file", "commit", oldHead]);
    const headers = commit.split("\n\n")[0]!;
    const parents = [...headers.matchAll(/^parent (.+)$/gm)].map(m => m[1]);
    if (parents.length === 1 && parents[0] === baseSha && /^gpgsig(?:-sha256)? /m.test(headers) && headers.includes(`tree ${tree}\n`)) return { status: "unchanged" };
    const subjects = await run(["log", "--no-merges", "--format=%s", `${baseSha}..${oldHead}`]);
    const list = subjects ? subjects.split("\n") : [];
    const message = typeof options.message === "function" ? options.message(list) : options.message;
    const sha = await run(["commit-tree", tree, "-p", baseSha, "-S"], { stdin: message });
    const push = await gitAsync(["push", `--force-with-lease=refs/heads/${options.headBranch}:${oldHead}`, "origin", `${sha}:refs/heads/${options.headBranch}`], repoPath, { timeoutMs: FETCH_TIMEOUT_MS, env: await networkGitEnvAsync(repoPath) });
    if (push.code !== 0) {
      if (/stale info|fetch first|cannot lock ref .* is at .* but expected/i.test(push.err + push.out)) throw new Error("the PR branch moved since it was fetched; nothing was pushed");
      throw new Error((push.err || push.out || "git push failed").split("\n")[0]);
    }
    return { status: "squashed", sha, base, squashed: list.length };
  } catch (error) { return { status: "error", error: (error instanceof Error ? error.message : String(error)).split("\n")[0]! }; }
}

async function gitOrThrow(cwd: string, args: string[], opts: Parameters<typeof gitAsync>[2] = {}): Promise<string> {
  const result = await gitAsync(args, cwd, opts);
  if (result.code !== 0) throw new Error((result.err || result.out || "git failed").split("\n")[0]);
  return result.out;
}

type RawCommit = { sha: string; headers: string; message: Uint8Array; tree: string; parents: string[]; authorEnv: Record<string, string | undefined> };

async function readRawCommit(cwd: string, sha: string): Promise<RawCommit> {
  const object = await gitAsync(["cat-file", "commit", sha], cwd, { raw: true });
  if (object.code !== 0) throw new Error((object.err || "git cat-file failed").split("\n")[0]);
  const separator = object.bytes.findIndex((b, i) => b === 10 && object.bytes[i + 1] === 10);
  if (separator < 0) throw new Error(`Invalid commit ${sha}`);
  const headers = new TextDecoder().decode(object.bytes.subarray(0, separator));
  const tree = /^tree (.+)$/m.exec(headers)?.[1];
  const author = /^author (.*) <([^<>]*)> (\d+) ([+-]\d{4})$/m.exec(headers);
  if (!tree || !author) throw new Error(`Invalid commit ${sha}`);
  return {
    sha, headers, message: object.bytes.slice(separator + 2), tree,
    parents: [...headers.matchAll(/^parent (.+)$/gm)].map(m => m[1]!),
    authorEnv: { ...process.env, GIT_AUTHOR_NAME: author[1], GIT_AUTHOR_EMAIL: author[2], GIT_AUTHOR_DATE: `${author[3]} ${author[4]}` },
  };
}

export async function rewordParkedCommits(
  worktreePath: string, branch: string, message: string,
): Promise<{ status: "ok"; reworded: number; collapsed: number } | { status: "error"; error: string }> {
  try {
    const run = (args: string[], opts: Parameters<typeof gitAsync>[2] = {}) => gitOrThrow(worktreePath, args, opts);
    const oldTip = await run(["rev-parse", "--verify", `refs/heads/${branch}`]);
    const list = await run(["rev-list", "--topo-order", "--reverse", `refs/heads/${branch}`, "--not", "--remotes=origin"]);
    const commits: RawCommit[] = [];
    for (const sha of list ? list.split("\n") : []) commits.push(await readRawCommit(worktreePath, sha));
    const parked = new Set(commits.filter(c => c.parents.length <= 1 && isParkedCommitMessage(new TextDecoder().decode(c.message))).map(c => c.sha));
    if (!parked.size) return { status: "ok", reworded: 0, collapsed: 0 };
    const text = message.endsWith("\n") ? message : `${message}\n`;
    const mapped = new Map<string, string>();
    const rebuiltParents = new Map<string, string[]>();
    const absorbed = new Set<string>();
    for (const commit of commits) {
      const isParked = parked.has(commit.sha);
      const only = commit.parents.length === 1 ? commit.parents[0]! : null;
      let parents = commit.parents.map(p => mapped.get(p) ?? p);
      if (isParked && only && parked.has(only)) { parents = rebuiltParents.get(only)!; absorbed.add(only); }
      if (!isParked && !commit.parents.some(p => mapped.has(p))) continue;
      const sha = await run(["commit-tree", commit.tree, ...parents.flatMap(p => ["-p", p])], { stdin: isParked ? text : commit.message, env: commit.authorEnv });
      mapped.set(commit.sha, sha);
      rebuiltParents.set(commit.sha, parents);
    }
    await run(["update-ref", `refs/heads/${branch}`, mapped.get(oldTip) ?? oldTip, oldTip]);
    return { status: "ok", reworded: parked.size - absorbed.size, collapsed: absorbed.size };
  } catch (err) {
    return { status: "error", error: (err instanceof Error ? err.message : String(err)).split("\n")[0]! };
  }
}

export async function ensureSignedCommits(
  worktreePath: string, branch: string,
): Promise<{ status: "skipped" } | { status: "ok"; resigned: number } | { status: "error"; error: string; unsigned: number }> {
  let unsigned = 0;
  try {
    const config = await gitAsync(["config", "--type=bool", "--get", "commit.gpgsign"], worktreePath);
    if (config.code !== 0 || config.out !== "true") return { status: "skipped" };
    const run = (args: string[], opts: Parameters<typeof gitAsync>[2] = {}) => gitOrThrow(worktreePath, args, opts);
    const oldTip = await run(["rev-parse", "--verify", `refs/heads/${branch}`]);
    const list = await run(["rev-list", "--topo-order", "--reverse", `refs/heads/${branch}`, "--not", "--remotes=origin"]);
    const commits = [] as (RawCommit & { signed: boolean })[];
    for (const sha of list ? list.split("\n") : []) {
      const commit = await readRawCommit(worktreePath, sha);
      const signed = /^(?:gpgsig|gpgsig-sha256) /m.test(commit.headers);
      if (!signed) unsigned++;
      commits.push({ ...commit, signed });
    }
    const mapped = new Map<string, string>();
    let resigned = 0;
    for (const commit of commits) {
      if (commit.signed && !commit.parents.some(p => mapped.has(p))) continue;
      const args = ["commit-tree", commit.tree, ...commit.parents.flatMap(p => ["-p", mapped.get(p) ?? p]), "-S"];
      const sha = await run(args, { stdin: commit.message, env: commit.authorEnv });
      mapped.set(commit.sha, sha);
      resigned++;
    }
    const newTip = mapped.get(oldTip);
    if (newTip) await run(["update-ref", `refs/heads/${branch}`, newTip, oldTip]);
    return { status: "ok", resigned };
  } catch (err) {
    return { status: "error", error: (err instanceof Error ? err.message : String(err)).split("\n")[0]!, unsigned };
  }
}

/** Pre-PR sync outcomes are data: even an offline remote or a rejected merge
 * must let the caller open the PR and leave repair to the watcher. */
export type BranchBaseSync = { base: string | null; fetched: boolean } & (
  | { status: "skipped" | "up_to_date" }
  | { status: "merged"; baseSha: string }
  | { status: "conflict"; conflictedFiles: string[] }
  | { status: "error"; error: string }
);

/**
 * Merge the latest PR base before pushing, never rewriting the agent's history.
 * Pin the exact merged commit as the new diff baseline so upstream files don't
 * become apparent agent edits (and false sibling collisions). Fetch failures use
 * the cached remote ref; failed merges are aborted before handing off to pr_fix.
 * All git calls are async because open_pr runs inside the supervisor MCP server.
 */
export async function syncBranchWithBase(
  repo: string,
  branch: string,
  worktreePath: string,
  base?: string,
): Promise<BranchBaseSync> {
  let resolvedBase = base ?? null;
  if (!resolvedBase) {
    // Async equivalent of remoteDefaultBranch: avoid blocking the MCP server even
    // during local ref discovery, while keeping the same clone/manual-origin rules.
    const sym = await gitAsync(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], repo);
    if (sym.code === 0 && sym.out.startsWith("origin/") && sym.out !== "origin/HEAD") {
      resolvedBase = sym.out.slice("origin/".length);
    } else {
      for (const candidate of ["main", "master"]) {
        const r = await gitAsync(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${candidate}^{commit}`], repo);
        if (r.code === 0) {
          resolvedBase = candidate;
          break;
        }
      }
    }
  }
  const result = { base: resolvedBase, fetched: false };
  if (!resolvedBase) return { ...result, status: "skipped" };
  const remoteRef = `refs/remotes/origin/${resolvedBase}`;
  const fetch = await gitAsync(
    ["fetch", "--quiet", "origin", `+refs/heads/${resolvedBase}:${remoteRef}`],
    repo,
    { timeoutMs: FETCH_TIMEOUT_MS, env: await networkGitEnvAsync(repo) },
  );
  result.fetched = fetch.code === 0 && !fetch.timedOut;
  const target = await gitAsync(["rev-parse", "--verify", "--quiet", `${remoteRef}^{commit}`], repo);
  if (target.code !== 0 || !target.out) return { ...result, status: "skipped" };
  const baseSha = target.out;
  const ancestor = await gitAsync(["merge-base", "--is-ancestor", baseSha, "HEAD"], worktreePath);
  if (ancestor.code === 0) return { ...result, status: "up_to_date" };
  if (ancestor.code !== 1) return { ...result, status: "error", error: ancestor.err || ancestor.out };

  const head = await gitAsync(["rev-parse", "--verify", "HEAD"], worktreePath);
  const clean = await gitAsync(["status", "--porcelain"], worktreePath);
  if (head.code !== 0 || clean.code !== 0 || clean.out) {
    return { ...result, status: "error", error: "Pre-PR sync requires a clean worktree and a valid HEAD" };
  }
  // Merge the resolved SHA rather than a ref another concurrent fetch might move.
  const merge = await gitAsync([
    "merge", "--no-edit", "-m", `Merge remote-tracking branch 'origin/${resolvedBase}' into ${branch}`, baseSha,
  ], worktreePath);
  if (merge.code === 0) {
    const pin = await gitAsync(["update-ref", baseRef(branch), baseSha], repo);
    if (pin.code !== 0) return { ...result, status: "error", error: `Could not update fork point: ${pin.err || pin.out}` };
    return { ...result, status: "merged", baseSha };
  }

  const unmerged = await gitAsync(["diff", "--name-only", "--diff-filter=U"], worktreePath);
  const conflictedFiles = unmerged.out.split("\n").filter(Boolean);
  const merging = await gitAsync(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktreePath);
  if (merging.code === 0) {
    const abort = await gitAsync(["merge", "--abort"], worktreePath);
    // We required a clean tree above: a failed abort can safely restore that exact
    // HEAD without discarding pre-existing agent edits. Never leave merge state.
    if (abort.code !== 0) await gitAsync(["reset", "--hard", head.out], worktreePath);
  }
  const afterHead = await gitAsync(["rev-parse", "HEAD"], worktreePath);
  const afterStatus = await gitAsync(["status", "--porcelain"], worktreePath);
  const afterMerge = await gitAsync(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktreePath);
  if (afterHead.code !== 0 || afterHead.out !== head.out || afterStatus.code !== 0 || afterStatus.out || afterMerge.code === 0) {
    return { ...result, status: "error", error: `Merge failed and cleanup could not restore the clean pre-merge HEAD: ${merge.err || merge.out}` };
  }
  if (unmerged.code === 0 && conflictedFiles.length) return { ...result, status: "conflict", conflictedFiles };
  return { ...result, status: "error", error: merge.err || merge.out || "git merge failed" };
}

/** Result of refreshing one project's supervisor snapshot (see `syncSnapshot`). */
export interface SnapshotSync {
  /** The snapshot worktree the supervisor should read. */
  path: string;
  /** What the snapshot tracks: `origin/<default>`, or `HEAD` for a repo without one. */
  ref: string;
  /** The commit now checked out in the snapshot. */
  sha: string;
  /** Whether the pre-sync fetch succeeded; false means the snapshot is at the
   * last-fetched remote commit (offline, auth failure, timeout) or there's no origin. */
  fetched: boolean;
}

/**
 * Refreshes the supervisor's read-only snapshot of a project: fetches the remote
 * default branch (same rules as `resolveStartPoint` — best-effort, time-boxed,
 * never prompting) and checks its tip out DETACHED into a Tack-owned worktree at
 * `snapshots/<sessionId>/<project>`. The supervisor reads this instead of the
 * user's checkout, which may be stale or on an unrelated branch — and the user's
 * checkout (its HEAD, index, and working tree) is never touched. A repo with no
 * usable origin snapshots its local HEAD. Re-syncing an existing snapshot moves it
 * in place, so the path the supervisor was given stays valid across follow-ups.
 *
 * Async throughout so several projects can sync concurrently without blocking the
 * supervisor MCP server.
 */
export async function syncSnapshot(repo: string, sessionId: string, project: string): Promise<SnapshotSync> {
  assertRepoRoot(repo);
  let ref = "HEAD";
  let sha: string | null = null;
  let fetched = false;
  const remoteRef = remoteDefaultBranch(repo);
  if (remoteRef) {
    const { args, env } = await defaultBranchFetchAsync(repo, remoteRef);
    const f = await gitAsync(args, repo, { timeoutMs: FETCH_TIMEOUT_MS, env });
    fetched = f.code === 0 && !f.timedOut;
    sha = tryResolveCommit(repo, `refs/remotes/${remoteRef}`);
    if (sha) { ref = remoteRef; if (fetched) { try { recordBaseCacheFreshness(project, remoteRef, sha); } catch {} } }
  }
  if (!sha) {
    const head = await gitAsync(["rev-parse", "--verify", "HEAD^{commit}"], repo);
    if (head.code !== 0 || !head.out) throw new Error(`cannot resolve HEAD in ${repo}: ${head.err || head.out}`);
    sha = head.out;
  }

  const root = sessionSnapshotsRoot(sessionId);
  const path = join(root, project);
  if (!existsSync(path)) {
    mkdirSync(root, { recursive: true });
    const r = await gitAsync(["worktree", "add", "--detach", path, sha], repo);
    if (r.code !== 0) throw new Error(`failed to create snapshot worktree at ${path}: ${r.err || r.out}`);
  } else {
    // --force: a snapshot is read-only by contract, so any stray modification in it
    // is discarded rather than allowed to block the refresh.
    const r = await gitAsync(["checkout", "--detach", "--force", sha], path);
    if (r.code !== 0) throw new Error(`failed to update snapshot worktree at ${path}: ${r.err || r.out}`);
  }
  return { path, ref, sha, fetched };
}

export function syncProjectsPrSnapshot(repo: string, sessionId: string, project: string, number: number): Promise<SnapshotSync & { baseRef: string; mergeBase: string }> {
  const path = join(sessionSnapshotsRoot(sessionId), `${project}@pr-${number}`);
  return queuePrSnapshot(path, () => refreshProjectsPrSnapshot(repo, sessionId, project, number));
}

async function refreshProjectsPrSnapshot(repo: string, sessionId: string, project: string, number: number): Promise<SnapshotSync & { baseRef: string; mergeBase: string }> {
  assertRepoRoot(repo);
  const ref = `refs/tack/pr/${number}`;
  const f = await gitAsync(["fetch", "origin", `+refs/pull/${number}/head:${ref}`], repo, { timeoutMs: FETCH_TIMEOUT_MS, env: await networkGitEnvAsync(repo) });
  const fetched = f.code === 0 && !f.timedOut;
  const sha = tryResolveCommit(repo, ref);
  if (!sha) throw new Error(`Cannot fetch PR #${number}: ${f.err.split(/\r?\n/)[0] || "no local PR ref exists"}`);
  const baseRef = remoteDefaultBranch(repo);
  if (!baseRef) throw new Error(`Cannot determine default branch for PR #${number}`);
  const baseFetch = await defaultBranchFetchAsync(repo, baseRef);
  await gitAsync(baseFetch.args, repo, { timeoutMs: FETCH_TIMEOUT_MS, env: baseFetch.env });
  const base = await gitAsync(["merge-base", sha, baseRef], repo);
  if (base.code !== 0 || !base.out) throw new Error(`Cannot determine merge base for PR #${number}`);
  const root = sessionSnapshotsRoot(sessionId);
  const path = join(root, `${project}@pr-${number}`);
  if (!existsSync(path)) {
    mkdirSync(root, { recursive: true });
    const r = await gitAsync(["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", path, sha], repo);
    if (r.code !== 0) throw new Error(`failed to create snapshot worktree at ${path}: ${r.err || r.out}`);
  } else {
    const r = await gitAsync(["-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--force", sha], path);
    if (r.code !== 0) throw new Error(`failed to update snapshot worktree at ${path}: ${r.err || r.out}`);
  }
  return { path, ref, sha, fetched, baseRef, mergeBase: base.out };
}

export interface PrSnapshotSync {
  path: string;
  headSha: string;
  baseSha: string;
  baseBranch: string;
  diff: string;
  fetched: boolean;
  note?: string;
}

const prSnapshotQueue = new Map<string, Promise<unknown>>();

/** `syncSnapshot` for a PR: the snapshot sits at the PR head and `diff` is taken from its merge base. */
function queuePrSnapshot<T>(path: string, run: () => Promise<T>): Promise<T> {
  const next = (prSnapshotQueue.get(path) ?? Promise.resolve()).catch(() => {}).then(run);
  prSnapshotQueue.set(path, next);
  return next;
}

export function syncPrSnapshot(repo: string, sessionId: string, project: string,
  pr: { number: number; headBranch: string | null; baseBranch: string | null }): Promise<PrSnapshotSync> {
  const path = join(sessionSnapshotsRoot(sessionId), `${project}@pr-${pr.number}`);
  // Parallel read-only tool calls would otherwise race on the refs and the worktree's index.
  return queuePrSnapshot(path, () => refreshPrSnapshot(repo, path, pr));
}

async function refreshPrSnapshot(repo: string, path: string,
  pr: { number: number; headBranch: string | null; baseBranch: string | null }): Promise<PrSnapshotSync> {
  assertRepoRoot(repo);
  const baseBranch = pr.baseBranch || remoteDefaultBranch(repo)?.replace(/^origin\//, "");
  if (!baseBranch) throw new Error(`cannot determine the base branch of PR #${pr.number} in ${repo}`);
  const env = await networkGitEnvAsync(repo);
  const fetch = async (source: string, ref: string) => {
    const r = await gitAsync(["fetch", "--quiet", "origin", `+${source}:${ref}`], repo, { timeoutMs: FETCH_TIMEOUT_MS, env });
    return r.code === 0 && !r.timedOut;
  };

  const branchRef = pr.headBranch ? `refs/remotes/origin/${pr.headBranch}` : null;
  const pullRef = `refs/remotes/origin/tack-pr/${pr.number}`;
  let headRef: string | null = null;
  if (branchRef && await fetch(`refs/heads/${pr.headBranch}`, branchRef)) {
    headRef = branchRef;
    // Keeps the pull ref, when present, newer than the branch ref for the offline fallback below.
    await gitAsync(["update-ref", "-d", pullRef], repo);
  } else if (await fetch(`refs/pull/${pr.number}/head`, pullRef)) headRef = pullRef;
  const headFetched = headRef !== null;
  const headSha = (headRef ? tryResolveCommit(repo, headRef) : null)
    ?? tryResolveCommit(repo, pullRef) ?? (branchRef ? tryResolveCommit(repo, branchRef) : null);
  if (!headSha) throw new Error(`cannot fetch the head of PR #${pr.number} from origin, and no earlier fetch of it exists in ${repo}`);

  const baseRemote = `refs/remotes/origin/${baseBranch}`;
  const baseFetched = await fetch(`refs/heads/${baseBranch}`, baseRemote);
  const baseTip = tryResolveCommit(repo, baseRemote);
  if (!baseTip) throw new Error(`cannot fetch base branch ${baseBranch} of PR #${pr.number} from origin, and no earlier fetch of it exists in ${repo}`);

  const run = async (args: string[], cwd = repo) => {
    const r = await gitAsync(args, cwd, { raw: true });
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.err || r.out.trim()}`);
    return r.out;
  };
  let baseSha = (await run(["merge-base", baseTip, headSha])).trim();
  // A PR merged with a merge commit is already contained in its base: diff from the base as it was before that merge.
  if (baseSha === headSha) {
    const merges = await run(["rev-list", "--ancestry-path", "--merges", "--reverse", "--parents", `${headSha}..${baseTip}`]);
    const merge = merges.split("\n").map((l) => l.split(" ")).find((c) => c.slice(2).includes(headSha));
    if (merge) baseSha = (await run(["merge-base", merge[1]!, headSha])).trim();
  }

  // Hooks stay off: a relative core.hooksPath would run scripts from the PR's own tree.
  const noHooks = ["-c", "core.hooksPath=/dev/null"];
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    await run([...noHooks, "worktree", "add", "--detach", path, headSha]);
  } else {
    await run([...noHooks, "checkout", "--detach", "--force", headSha], path);
  }
  const diff = await run(["diff", baseSha, headSha]);

  const stale = [...(headFetched ? [] : ["head"]), ...(baseFetched ? [] : ["base"])];
  const notes = [
    ...(stale.length ? [`fetch of the ${stale.join(" and ")} failed or timed out; using the last-fetched commit`] : []),
    ...(baseSha === headSha ? [`the head is already contained in ${baseBranch}, so the diff is empty`] : []),
  ];
  return { path, headSha, baseSha, baseBranch, diff, fetched: !stale.length, ...(notes.length ? { note: notes.join("; ") } : {}) };
}

/** The pinned fork point of a `tack/…` branch, or null if none was recorded. */
export async function worktreeBase(repo: string, branch: string): Promise<string | null> {
  const r = await gitAsync(["rev-parse", "--verify", "--quiet", baseRef(branch)], repo);
  return r.code === 0 && r.out ? r.out : null;
}

/** The current HEAD commit of a worktree, or null if it can't be read. */
export async function worktreeHead(worktreePath: string): Promise<string | null> {
  if (!existsSync(worktreePath)) return null;
  const r = await gitAsync(["rev-parse", "HEAD"], worktreePath);
  return r.code === 0 && r.out ? r.out : null;
}

/** Async twin of `commitWorktree` for the watcher's post-fix safety net: commits
 * anything left uncommitted, returning false when the tree was already clean.
 * Throws with git's reason if the commit itself fails. */
export async function commitWorktreeAsync(worktreePath: string, message: string): Promise<boolean> {
  const status = await gitAsync(["status", "--porcelain"], worktreePath);
  if (status.code !== 0) throw new Error(`git status failed: ${status.err || status.out}`);
  if (status.out === "") return false;
  for (const args of [["add", "-A"], ["commit", "-m", message]]) {
    const r = await gitAsync(args, worktreePath);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.err || r.out}`);
  }
  return true;
}

function tryGit(args: string[], cwd: string): void {
  spawnSync("git", args, { cwd, encoding: "utf8" });
}

/** Best-effort teardown of one agent's worktree, its branch, and its base ref. */
export function removeWorktree(wt: Worktree): void {
  if (existsSync(wt.path)) tryGit(["worktree", "remove", wt.path, "--force"], wt.repo);
  tryGit(["worktree", "prune"], wt.repo);
  tryGit(["branch", "-D", wt.branch], wt.repo);
  tryGit(["update-ref", "-d", baseRef(wt.branch)], wt.repo);
}

/** Best-effort `git worktree remove --force` for a detached worktree such as a
 * supervisor snapshot; nothing happens when the path is already gone. */
export function removeDetachedWorktree(repo: string, path: string): void {
  if (existsSync(path)) tryGit(["worktree", "remove", "--force", path], repo);
}

export function pruneWorktrees(repo: string): void {
  tryGit(["worktree", "prune"], repo);
}

/** Removes the whole session's worktree directory (best-effort). */
export function purgeSessionWorktrees(sessionId: string): void {
  rmSync(sessionWorktreesRoot(sessionId), { recursive: true, force: true });
}

/**
 * Commits any uncommitted changes left in a worktree so they're included when the
 * branch is pushed for a PR. Agents are asked to commit their own work; this is a
 * safety net for the ones that don't, so no work is silently dropped from the PR.
 * No-op (returns false) when the tree is already clean.
 */
export function commitWorktree(worktreePath: string, message: string): boolean {
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: worktreePath, encoding: "utf8" });
  if ((status.stdout ?? "").trim() === "") return false;
  git(["add", "-A"], worktreePath);
  git(["commit", "-m", message], worktreePath);
  return true;
}

/** The full diff a worktree accumulated since it forked, as a unified patch.
 * Taken against the pinned fork point (falling back to `wt.base` for legacy
 * worktrees) so it includes agent commits while excluding newly merged base work. */
export function worktreeDiff(wt: Worktree, runBase?: string): string {
  const base = runBase ?? readBaseRef(wt.repo, wt.branch) ?? wt.base;
  const r = spawnSync("git", ["diff", base], { cwd: wt.path, encoding: "utf8" });
  return r.status === 0 ? (r.stdout ?? "") : "";
}

/** Repo-relative paths of new files not yet added (respecting .gitignore). They're
 * invisible to `git diff`, yet open_pr's commit would include them. */
export function untrackedFiles(worktreePath: string): string[] {
  const r = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: worktreePath, encoding: "utf8" });
  if (r.status !== 0) return [];
  return (r.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
}

/**
 * The repo-relative paths an agent's worktree changed since it forked — the basis for
 * cross-agent conflict prediction (a file two sibling agents both touch is a merge
 * collision waiting to happen). Compares the working tree (committed and uncommitted
 * edits) against the recorded fork point, matching `worktreeDiff`, plus untracked
 * files. Empty when the worktree or base is gone.
 */
export function changedFiles(repo: string, branch: string, worktreePath: string, options: { fromRefs?: boolean } = {}): string[] {
  const base = readBaseRef(repo, branch);
  if (!base) return [];
  if (options.fromRefs) {
    const r = spawnSync("git", ["diff", "--name-only", base, `refs/heads/${branch}`], { cwd: repo, encoding: "utf8" });
    return r.status === 0 ? (r.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean) : [];
  }
  if (!existsSync(worktreePath)) return [];
  const r = spawnSync("git", ["diff", "--name-only", base], { cwd: worktreePath, encoding: "utf8" });
  if (r.status !== 0) return [];
  const tracked = (r.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
  // Untracked files collide just the same (most visible in a human's manual workspace).
  return [...new Set([...tracked, ...untrackedFiles(worktreePath)])];
}

/** Fail closed on stale/offline heads and divergence. Never reset or discard a
 * lineage's edits to make reuse possible. Async because the watcher owns this. */
export async function fastForwardPrWorktree(path: string, headBranch: string): Promise<{ base: string } | { reason: string }> {
  const status = await gitAsync(["status", "--porcelain"], path);
  if (status.code !== 0) return { reason: "worktree unavailable" };
  if (status.out) return { reason: "dirty worktree" };
  const fetch = await gitAsync(["fetch", "origin", `+refs/heads/${headBranch}:refs/remotes/origin/${headBranch}`], path,
    { timeoutMs: FETCH_TIMEOUT_MS, env: await networkGitEnvAsync(path) });
  if (fetch.code !== 0) return { reason: "remote head fetch failed" };
  const remote = `refs/remotes/origin/${headBranch}`;
  // merge --ff-only alone accepts a local branch ahead of the PR; such private
  // commits must not silently become part of the next fix.
  const ancestor = await gitAsync(["merge-base", "--is-ancestor", "HEAD", remote], path);
  if (ancestor.code !== 0) return { reason: "non-fast-forwardable head" };
  const merge = await gitAsync(["merge", "--ff-only", remote], path);
  if (merge.code !== 0) return { reason: "non-fast-forwardable head" };
  const head = await gitAsync(["rev-parse", "HEAD"], path);
  return head.code === 0 ? { base: head.out } : { reason: "worktree unavailable" };
}

/** Reviews inspect the author's LOCAL committed work, while retaining its diff baseline. */
export function createReviewWorktree(repo: string, sessionId: string, agentId: string,
  reviewedBranch: string, diffBase: string): Worktree {
  assertRepoRoot(repo);
  const root = sessionWorktreesRoot(sessionId);
  mkdirSync(root, { recursive: true });
  const path = join(root, agentId);
  const branch = `tack/${sessionId}/${agentId}`;
  const { startPoint, base } = localReviewStart(repo, reviewedBranch, diffBase);
  git(["worktree", "add", "--no-track", "-b", branch, path, startPoint], repo);
  git(["update-ref", baseRef(branch), base!], repo);
  return { repo, path, branch, base: base! };
}

export function localReviewStart(repo: string, reviewedBranch: string, diffBase: string): StartPoint {
  return {
    startPoint: git(["rev-parse", "--verify", `refs/heads/${reviewedBranch}^{commit}`], repo),
    base: git(["rev-parse", "--verify", `${diffBase}^{commit}`], repo),
  };
}

export function ensureReviewWorktree(repo: string, sessionId: string, agentId: string,
  reviewedBranch: string, diffBase: string): Worktree {
  return reuseWorktree(repo, sessionId, agentId) ?? createReviewWorktree(repo, sessionId, agentId, reviewedBranch, diffBase);
}

/** Where a fresh pr_fix run saves a worktree's prior state before resetting it. */
export function prFixBackupRef(agentId: string, tag: string): string {
  return `refs/tack/backup/${agentId}/${tag}`;
}

/**
 * Points a `pr_fix` record's OWN worktree (`<root>/<agentId>` on
 * `tack/<session>/<agentId>`) at the PR's current remote head for a fresh run,
 * creating it when missing. Prior state is saved under `prFixBackupRef` first (HEAD,
 * plus `-wip` for uncommitted and untracked changes) so a reset never loses work.
 * Only ever touches the path derived from `agentId`, so another agent's worktree
 * (a lineage head's) is never reset.
 */
export async function resetPrWorktree(repo: string, sessionId: string, agentId: string, headBranch: string, backupTag: string):
  Promise<{ path: string; branch: string; base: string } | { reason: string }> {
  const path = join(sessionWorktreesRoot(sessionId), agentId);
  const branch = `tack/${sessionId}/${agentId}`;
  const remote = `refs/remotes/origin/${headBranch}`;
  const fail = (step: string, r: { err: string; out: string }) => ({ reason: `${step} failed: ${(r.err || r.out).trim()}` });
  const fetch = await gitAsync(["fetch", "origin", `+refs/heads/${headBranch}:${remote}`], repo,
    { timeoutMs: FETCH_TIMEOUT_MS, env: await networkGitEnvAsync(repo) });
  if (fetch.code !== 0 || fetch.timedOut) return { reason: "remote head fetch failed" };
  const head = await gitAsync(["rev-parse", "--verify", `${remote}^{commit}`], repo);
  if (head.code !== 0) return fail("resolve remote head", head);
  const base = head.out;
  const backup = prFixBackupRef(agentId, backupTag);

  if (existsSync(path)) {
    const current = await gitAsync(["rev-parse", "--verify", "HEAD"], path);
    if (current.code !== 0) return fail("read worktree HEAD", current);
    const saved = await gitAsync(["update-ref", backup, current.out], path);
    if (saved.code !== 0) return fail("backup HEAD", saved);
    const status = await gitAsync(["status", "--porcelain"], path);
    if (status.code !== 0) return fail("status", status);
    if (status.out) {
      const added = await gitAsync(["add", "-A"], path);
      if (added.code !== 0) return fail("stage wip", added);
      const stash = await gitAsync(["stash", "create"], path);
      if (stash.code !== 0 || !stash.out) return fail("stash create", stash);
      const wip = await gitAsync(["update-ref", `${backup}-wip`, stash.out], path);
      if (wip.code !== 0) return fail("backup wip", wip);
    }
    const checkout = await gitAsync(["checkout", "--force", "--no-track", "-B", branch, base], path);
    if (checkout.code !== 0) return fail("reset", checkout);
    const reset = await gitAsync(["reset", "--hard", base], path);
    if (reset.code !== 0) return fail("reset", reset);
    const clean = await gitAsync(["clean", "-fd"], path);
    if (clean.code !== 0) return fail("clean", clean);
  } else {
    mkdirSync(sessionWorktreesRoot(sessionId), { recursive: true });
    await gitAsync(["worktree", "prune"], repo);
    const existing = await gitAsync(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo);
    if (existing.code === 0 && existing.out) {
      const saved = await gitAsync(["update-ref", backup, existing.out], repo);
      if (saved.code !== 0) return fail("backup branch", saved);
    }
    const add = await gitAsync(["worktree", "add", "--no-track", "-B", branch, path, base], repo);
    if (add.code !== 0) return fail("worktree add", add);
  }
  const pinned = await gitAsync(["update-ref", baseRef(branch), base], repo);
  if (pinned.code !== 0) return fail("pin base", pinned);
  return { path, branch, base };
}
