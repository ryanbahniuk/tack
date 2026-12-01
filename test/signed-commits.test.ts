import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { ensureSignedCommits } from "../src/worktree/worktree";

test("signs only unpushed commits, preserving trees, messages, authors and signed merge parents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-sign-"));
  const repo = join(dir, "repo");
  const run = (cmd: string, args: string[], cwd = dir) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = (...args: string[]) => run("git", args, repo);
  try {
    run("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", join(dir, "key")]);
    run("git", ["init", "--bare", join(dir, "origin.git")]);
    run("git", ["init", "-b", "main", repo]);
    git("config", "user.name", "Test Author"); git("config", "user.email", "author@example.com");
    git("config", "gpg.format", "ssh"); git("config", "gpg.ssh.program", "/usr/bin/ssh-keygen"); git("config", "user.signingkey", join(dir, "key"));
    git("config", "commit.gpgsign", "true"); git("remote", "add", "origin", join(dir, "origin.git"));
    writeFileSync(join(repo, "base"), "base"); git("add", "."); git("commit", "-m", "base");
    const base = git("rev-parse", "HEAD"); git("push", "-u", "origin", "main");
    git("checkout", "-b", "feature");
    writeFileSync(join(repo, "feature"), "feature"); git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-m", "unsigned", "-m", "message");
    const unsigned = git("rev-parse", "HEAD");
    const tree = git("rev-parse", "HEAD^{tree}"); const author = git("show", "-s", "--format=%an <%ae> %aI", "HEAD");
    const message = git("show", "-s", "--format=%B", "HEAD");
    git("checkout", "main"); writeFileSync(join(repo, "other"), "other"); git("add", "."); git("commit", "-m", "signed base");
    const signedParent = git("rev-parse", "HEAD"); git("checkout", "feature"); git("merge", "--no-ff", "main", "-m", "merge");
    const oldTip = git("rev-parse", "HEAD");
    git("config", "commit.gpgsign", "false"); expect(await ensureSignedCommits(repo, "feature")).toEqual({ status: "skipped" });
    git("config", "commit.gpgsign", "true"); git("config", "user.signingkey", join(dir, "missing"));
    expect((await ensureSignedCommits(repo, "feature")).status).toBe("error"); expect(git("rev-parse", "HEAD")).toBe(oldTip);
    git("config", "user.signingkey", join(dir, "key"));
    expect(await ensureSignedCommits(repo, "feature")).toEqual({ status: "ok", resigned: 2 });
    const parents = git("show", "-s", "--format=%P", "HEAD").split(" ");
    expect(parents[1]).toBe(signedParent); expect(parents[0]).not.toBe(unsigned);
    expect(git("rev-parse", `${parents[0]}^{tree}`)).toBe(tree);
    expect(git("show", "-s", "--format=%an <%ae> %aI", parents[0]!)).toBe(author);
    expect(git("show", "-s", "--format=%B", parents[0]!)).toBe(message);
    expect(git("merge-base", "HEAD", "origin/main")).toBe(base);
    const tip = git("rev-parse", "HEAD");
    expect(await ensureSignedCommits(repo, "feature")).toEqual({ status: "ok", resigned: 0 });
    expect(git("rev-parse", "HEAD")).toBe(tip);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
