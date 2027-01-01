import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { WORKTREES_DIR } from "../paths";
import { baseRef, FETCH_TIMEOUT_MS, remoteDefaultBranch } from "../worktree/worktree";
import { networkGitEnv } from "../worktree/git-env";
import type { AgentExecInput } from "./frames";

type PrepareFrame = Extract<AgentExecInput, { type: "prepare" }>;
export type PreparedWorktree = { worktreePath: string; branch: string; base: string };
export type GitRunner = (repo: string, args: string[]) => string;

export const runGit: GitRunner = (repo, args) => {
  const network = args[0] === "fetch";
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: network ? networkGitEnv(repo) : { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    ...(network ? { timeout: FETCH_TIMEOUT_MS } : {}) });
  if (result.error || result.status !== 0) throw new Error(result.error?.message ?? (result.stderr.trim() || `git exited ${result.status}`));
  return result.stdout.trim();
};

function checkedId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new Error("Invalid worktree identifier");
  return id;
}

export const isScratch = (prepared: Pick<PreparedWorktree, "branch">): boolean => prepared.branch === "";

/** An empty per-agent dir with no repo: what a box-side monitor pass runs in. */
export function prepareScratchDir(frame: PrepareFrame, root = WORKTREES_DIR): PreparedWorktree {
  const worktreePath = join(root, checkedId(frame.sessionId), checkedId(frame.agentId));
  mkdirSync(worktreePath, { recursive: true });
  return { worktreePath, branch: "", base: "" };
}

export function prepareAgentWorktree(repo: string, frame: PrepareFrame, options: { root?: string; git?: GitRunner; defaultBranch?: (repo: string) => string | null } = {}): PreparedWorktree {
  const git = options.git ?? runGit;
  const root = options.root ?? WORKTREES_DIR;
  const session = checkedId(frame.sessionId), agent = checkedId(frame.agentId);
  const worktreePath = join(root, session, agent);
  const branch = `tack/${session}/${agent}`;
  const kind = frame.worktree;
  let start: string, base: string;
  if (kind.kind === "fresh") {
    const remote = (options.defaultBranch ?? remoteDefaultBranch)(repo);
    if (!remote?.startsWith("origin/")) throw new Error("Cannot determine origin default branch");
    const name = remote.slice("origin/".length);
    git(repo, ["fetch", "origin", `+refs/heads/${name}:refs/remotes/origin/${name}`]);
    start = base = git(repo, ["rev-parse", `refs/remotes/origin/${name}^{commit}`]);
  } else if (kind.kind === "pr" || kind.kind === "review_pr") {
    const refs = kind.kind === "review_pr" ? [kind.head, kind.base] : [kind.head];
    for (const ref of new Set(refs)) {
      git(repo, ["check-ref-format", `refs/heads/${ref}`]);
      git(repo, ["fetch", "origin", `+refs/heads/${ref}:refs/remotes/origin/${ref}`]);
    }
    start = git(repo, ["rev-parse", `refs/remotes/origin/${kind.head}^{commit}`]);
    base = kind.kind === "review_pr" ? git(repo, ["merge-base", `refs/remotes/origin/${kind.base}`, start]) : start;
  } else {
    if (kind.kind === "continue" && resolve(kind.remoteWorktreePath) !== resolve(worktreePath)) throw new Error("Continuation worktree path does not match agent");
    start = git(repo, ["rev-parse", `refs/heads/${branch}^{commit}`]);
    if (kind.kind === "branch" && !/^[a-fA-F0-9]{40,64}$/.test(kind.base)) throw new Error("Invalid branch base");
    if (kind.kind === "branch") base = git(repo, ["rev-parse", `${kind.base}^{commit}`]);
    else {
      try { base = git(repo, ["rev-parse", `${baseRef(branch)}^{commit}`]); }
      catch { base = start; }
    }
  }
  mkdirSync(join(root, session), { recursive: true });
  if (existsSync(worktreePath)) {
    if (kind.kind !== "continue" && kind.kind !== "pr") throw new Error("Agent worktree already exists");
    if (kind.kind === "pr") git(worktreePath, ["checkout", "--force", "--no-track", "-B", branch, start]);
    else git(worktreePath, ["checkout", "--force", branch]);
    git(worktreePath, ["reset", "--hard", start]);
  } else {
    git(repo, ["worktree", "add", "--no-track", "-B", branch, worktreePath, start]);
  }
  git(repo, ["update-ref", baseRef(branch), base]);
  return { worktreePath, branch, base };
}

export function cleanupAgentSession(repos: string[], sessionId: string, root = WORKTREES_DIR, git: GitRunner = runGit): void {
  const session = checkedId(sessionId);
  const dir = join(root, session);
  const errors: string[] = [];
  for (const repo of repos) {
    try {
      const worktrees = git(repo, ["worktree", "list", "--porcelain"]).split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
      for (const path of worktrees) if (resolve(path).startsWith(`${resolve(dir)}/`)) git(repo, ["worktree", "remove", "--force", path]);
      const refs = git(repo, ["for-each-ref", "--format=%(refname)", `refs/heads/tack/${session}/`]);
      for (const ref of refs.split("\n").filter(Boolean)) {
        git(repo, ["update-ref", "-d", baseRef(ref.slice("refs/heads/".length))]);
        git(repo, ["update-ref", "-d", ref]);
      }
      git(repo, ["worktree", "prune"]);
      const staged = git(repo, ["for-each-ref", "--format=%(refname)", `refs/tack-push/${session}/`]);
      for (const ref of staged.split("\n").filter(Boolean)) git(repo, ["update-ref", "-d", ref]);
    } catch (error) { errors.push(`${repo}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  rmSync(dir, { recursive: true, force: true });
  if (errors.length) throw new Error(errors.join("; "));
}
