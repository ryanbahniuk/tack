import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghRepo } from "../projects/prs";

export const SCREENSHOT_BRANCH = "tack-screenshots";
const LOCAL_REF = "refs/tack/screenshots";

export type GitResult = { code: number; stdout: string; stderr: string };
export type GitRunner = (args: string[], opts: { cwd: string; env?: Record<string, string> }) => Promise<GitResult>;

export const runGit: GitRunner = async (args, { cwd, env }) => {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};

export interface ScreenshotFile { name: string; file: string }
export interface UploadedScreenshot { name: string; path: string; url: string }

export interface UploadScreenshotsInput {
  repoPath: string;
  sessionId: string;
  agentId: string;
  files: ScreenshotFile[];
}

export interface UploadDeps {
  git?: GitRunner;
  repo?: (repoPath: string) => Promise<{ owner: string; name: string }>;
}

function failure(what: string, r: GitResult): Error {
  const line = (r.stderr || r.stdout).trim().split("\n").filter(Boolean).pop() ?? "unknown error";
  return new Error(`${what} failed: ${line}`);
}

/**
 * Commits the screenshots onto the orphan `tack-screenshots` branch of `origin` and
 * returns blob URLs for them. Plumbing only, through a throwaway index, so the
 * repo's checkout, index and HEAD are never touched; pushes are never forced.
 */
export async function uploadScreenshots(input: UploadScreenshotsInput, deps: UploadDeps = {}): Promise<{ commit: string; screenshots: UploadedScreenshot[] }> {
  const git = deps.git ?? runGit;
  const cwd = input.repoPath;
  const ok = async (what: string, args: string[], env?: Record<string, string>) => {
    const r = await git(args, { cwd, env });
    if (r.code !== 0) throw failure(what, r);
    return r.stdout.trim();
  };
  const entries = input.files.map((f) => ({ ...f, path: `${input.sessionId}/${input.agentId}/${f.name}.png` }));
  const sign = (await git(["config", "--bool", "commit.gpgsign"], { cwd })).stdout.trim() === "true";

  const fetchParent = async (): Promise<string | null> => {
    const r = await git(["fetch", "--quiet", "origin", `+refs/heads/${SCREENSHOT_BRANCH}:${LOCAL_REF}`], { cwd });
    if (r.code !== 0) {
      if (/couldn't find remote ref|no such ref|not our ref/i.test(r.stderr)) return null;
      throw failure("git fetch", r);
    }
    return ok("git rev-parse", ["rev-parse", "--verify", `${LOCAL_REF}^{commit}`]);
  };

  const build = async (parent: string | null): Promise<string> => {
    const dir = mkdtempSync(join(tmpdir(), "tack-screenshot-index-"));
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    try {
      if (parent) await ok("git read-tree", ["read-tree", parent], env);
      for (const entry of entries) {
        const blob = await ok("git hash-object", ["hash-object", "-w", "--", entry.file]);
        await ok("git update-index", ["update-index", "--add", "--cacheinfo", `100644,${blob},${entry.path}`], env);
      }
      const tree = await ok("git write-tree", ["write-tree"], env);
      const args = ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `tack: screenshots for ${input.sessionId}/${input.agentId}`];
      if (sign) args.splice(1, 0, "-S");
      return await ok("git commit-tree", args);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  let commit = "";
  for (let attempt = 0; ; attempt++) {
    commit = await build(await fetchParent());
    const push = await git(["push", "--quiet", "origin", `${commit}:refs/heads/${SCREENSHOT_BRANCH}`], { cwd });
    if (push.code === 0) break;
    if (attempt >= 1) throw failure("git push", push);
  }
  const { owner, name } = await (deps.repo ?? ghRepo)(cwd);
  return {
    commit,
    screenshots: entries.map((e) => ({ name: e.name, path: e.path, url: `https://github.com/${owner}/${name}/blob/${commit}/${e.path}?raw=true` })),
  };
}

export function screenshotsSection(shots: { name: string; url: string }[]): string {
  if (!shots.length) return "";
  const images = shots.map((s) => (shots.length > 1 ? `**${s.name}**\n\n![${s.name}](${s.url})` : `![${s.name}](${s.url})`));
  return `\n\n## Screenshots\n\n${images.join("\n\n")}`;
}
