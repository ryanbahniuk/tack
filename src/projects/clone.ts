import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { REPOS_DIR, expandHome } from "../paths";
import { networkGitEnv } from "../worktree/git-env";

export interface GitHubRepoRef {
  owner: string;
  repo: string;
  canonicalUrl: string;
}

export type CommandResult = { status: number | null; stdout: string; stderr: string };
export type CommandRunner = (cmd: string, args: string[], cwd?: string) => CommandResult;

export type MaterializeResult =
  | { status: "cloned" | "reused"; path: string }
  | { status: "skipped"; reason: string };

const HOST_PREFIXES = [
  /^https?:\/\/(?:www\.)?github\.com\/(.*)$/i,
  /^(?:www\.)?github\.com\/(.*)$/i,
  /^git@github\.com:(.*)$/i,
  /^ssh:\/\/git@github\.com\/(.*)$/i,
];
const SEGMENT = /^[A-Za-z0-9_.-]+$/;

export function parseGitHubRepo(input: string): GitHubRepoRef | null {
  const trimmed = input.trim();
  let rest: string | undefined;
  for (const prefix of HOST_PREFIXES) {
    rest = prefix.exec(trimmed)?.[1];
    if (rest !== undefined) break;
  }
  if (rest === undefined) return null;
  const [owner = "", rawRepo = ""] = rest.split(/[?#]/)[0]!.split("/");
  const repo = rawRepo.replace(/\.git$/i, "");
  if (![owner, repo].every((s) => SEGMENT.test(s) && s !== "." && s !== "..")) return null;
  return { owner, repo, canonicalUrl: `https://github.com/${owner}/${repo}` };
}

export function cloneDestination(ref: GitHubRepoRef, projectsDir?: string): string {
  return projectsDir ? join(expandHome(projectsDir), ref.repo) : join(REPOS_DIR, ref.owner, ref.repo);
}

export function sameGitHubRepo(remoteUrl: string, ref: GitHubRepoRef): boolean {
  const remote = parseGitHubRepo(remoteUrl);
  return !!remote
    && remote.owner.toLowerCase() === ref.owner.toLowerCase()
    && remote.repo.toLowerCase() === ref.repo.toLowerCase();
}

const NETWORK_GIT = new Set(["clone", "fetch", "push", "ls-remote"]);

export const defaultRunner: CommandRunner = (cmd, args, cwd) => {
  const network = cmd === "git" && NETWORK_GIT.has(args[0] ?? "");
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: network ? networkGitEnv(cwd ?? process.cwd()) : process.env,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr || (r.error?.message ?? "") };
};

function isRepoRoot(dest: string, run: CommandRunner): boolean {
  const top = run("git", ["rev-parse", "--show-toplevel"], dest);
  if (top.status !== 0) return false;
  try {
    return realpathSync(top.stdout.trim()) === realpathSync(dest);
  } catch {
    return false;
  }
}

export function materializeRepo(
  input: string,
  ref: GitHubRepoRef,
  dest: string,
  run: CommandRunner = defaultRunner,
): MaterializeResult {
  const slug = `${ref.owner}/${ref.repo}`;
  if (existsSync(dest)) {
    if (isRepoRoot(dest, run)) {
      const origin = run("git", ["remote", "get-url", "origin"], dest);
      if (origin.status === 0 && sameGitHubRepo(origin.stdout.trim(), ref)) return { status: "reused", path: dest };
    }
    return { status: "skipped", reason: `${dest} exists and is not a clone of ${slug}` };
  }
  const parent = dirname(resolve(dest));
  mkdirSync(parent, { recursive: true });
  const clone = run("git", ["clone", input, resolve(dest)], parent);
  if (clone.status !== 0) {
    return { status: "skipped", reason: `git clone of ${slug} failed: ${clone.stderr.trim() || `exit ${clone.status}`}` };
  }
  return { status: "cloned", path: dest };
}
