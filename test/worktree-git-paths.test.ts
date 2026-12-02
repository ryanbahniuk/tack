import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { worktreeGitPaths } from "../src/worktree/git-paths";
import { agentSandboxSettings } from "../src/runtimes/claude";
import { codexSandboxFlags } from "../src/runtimes/codex";
import { grokSandboxToml } from "../src/runtimes/grok";

test("linked worktrees grant only the Git metadata needed for commits across runtimes", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "git-grants-")));
  const repo = join(root, "repo"), worktree = join(root, "worktree"), common = join(repo, ".git");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    expect(result.status).toBe(0);
  };
  try {
    git(repo, "init", "-q");
    writeFileSync(join(repo, "file"), "hello");
    git(repo, "add", "file");
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Initial");
    git(repo, "worktree", "add", "-qb", "work", worktree);
    const paths = worktreeGitPaths(worktree);
    expect(paths).toEqual({ readPaths: [common], writePaths: [join(common, "worktrees", "worktree"), join(common, "objects"), join(common, "refs"), join(common, "logs")] });
    for (const path of [common, join(common, "hooks"), join(common, "config")]) expect(paths.writePaths).not.toContain(path);
    const sandbox = { allowedDomains: [], ...paths };
    const claude = agentSandboxSettings(sandbox);
    expect(claude.sandbox.filesystem?.allowRead).toContain(common);
    for (const path of paths.writePaths) {
      expect(claude.sandbox.filesystem?.allowWrite).toContain(path);
      expect(codexSandboxFlags(sandbox)).toContain(path);
      expect(grokSandboxToml({ cwd: worktree, sandbox }, root)).toContain(JSON.stringify(path));
    }
    expect(grokSandboxToml({ cwd: worktree, sandbox }, root)).not.toContain(JSON.stringify(common));
    expect(worktreeGitPaths(repo)).toEqual({ readPaths: [], writePaths: [] });
    expect(worktreeGitPaths(root)).toEqual({ readPaths: [], writePaths: [] });
    mkdirSync(join(common, "reftable"));
    expect(worktreeGitPaths(worktree).writePaths).toContain(join(common, "reftable"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
