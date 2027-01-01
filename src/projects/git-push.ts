import { networkGitEnvAsync } from "../worktree/git-env";

/**
 * Pushes a local branch to `refs/heads/<remoteBranch>` on origin — ALWAYS non-force.
 * Shared by `openSessionPr` (first push of an agent's work) and the PR watcher
 * (pushing a fix agent's commits onto an existing PR branch). A non-fast-forward
 * means someone else moved the PR branch since we forked; we report that back as a
 * rejection rather than overwrite their work. Never throws.
 */
export async function pushBranch(
  repoPath: string,
  localBranch: string,
  remoteBranch: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const proc = Bun.spawn(["git", "push", "origin", `${localBranch}:refs/heads/${remoteBranch}`], {
      cwd: repoPath, env: await networkGitEnvAsync(repoPath), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code === 0) return { ok: true };
    return { ok: false, error: (stderr || stdout || "").trim().split("\n").filter(Boolean).pop() ?? "unknown error" };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
