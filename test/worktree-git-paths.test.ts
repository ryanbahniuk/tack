import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { worktreeGitPaths } from "../src/worktree/git-paths";
import { agentSandboxSettings } from "../src/runtimes/claude";
import { codexSandboxFlags } from "../src/runtimes/codex";
import { grokSandboxToml } from "../src/runtimes/grok";
import { acquirePrimaryWorktree, primaryWorktreePath, purgeSessionWorktrees } from "../src/worktree/worktree";
import { acquirePrimaryLock, createSession, deleteSession, getPrimaryLock, releasePrimaryLock } from "../src/db";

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

test("primary acquisition serializes checkouts, preserves dirty files, and reclaims dead holders", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "primary-git-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const session = createSession({ title: "primary" });
  try {
    git(root, "init", "--bare", "remote.git");
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "commit", "--allow-empty", "-m", "first");
    const first = git(repo, "rev-parse", "HEAD");
    git(repo, "remote", "add", "origin", join(root, "remote.git"));
    git(repo, "push", "origin", "HEAD:refs/heads/one");
    git(repo, "commit", "--allow-empty", "-m", "second");
    const second = git(repo, "rev-parse", "HEAD");
    git(repo, "push", "origin", "HEAD:refs/heads/two");
    const one = acquirePrimaryWorktree(repo, session.id, "app", "one", "first", process.pid);
    expect(one.path).toBe(primaryWorktreePath(session.id, "app"));
    expect(one.base).toBe(first);
    expect(() => acquirePrimaryWorktree(repo, session.id, "app", "two", "second", process.pid)).toThrow("first");
    releasePrimaryLock(session.id, "app", "first");
    writeFileSync(join(one.path, "untracked"), "human work");
    expect(() => acquirePrimaryWorktree(repo, session.id, "app", "two", "second", process.pid)).toThrow("uncommitted or untracked");
    expect(readFileSync(join(one.path, "untracked"), "utf8")).toBe("human work");
    expect(git(one.path, "rev-parse", "HEAD")).toBe(first);
    rmSync(join(one.path, "untracked"));
    expect(acquirePrimaryLock(session.id, "app", "dead", 2147483647).ok).toBe(true);
    const two = acquirePrimaryWorktree(repo, session.id, "app", "two", "second", process.pid);
    expect(two.path).toBe(one.path);
    expect(two.base).toBe(second);
    expect(getPrimaryLock(session.id, "app")?.holder_agent_id).toBe("second");
    expect(git(repo, "for-each-ref", "--format=%(objectname)", "refs/tack/backup/second")).toContain(first);
  } finally {
    releasePrimaryLock(session.id, "app", "second");
    purgeSessionWorktrees(session.id);
    deleteSession(session.id);
    rmSync(root, { recursive: true, force: true });
  }
});
