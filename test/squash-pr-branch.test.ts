import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { squashCommitMessage, squashPrBranch } from "../src/worktree/worktree";

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "tack-squash-"));
  git(dir, "init", "--bare", "origin.git");
  git(dir, "clone", "origin.git", "repo");
  const repo = join(dir, "repo");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "checkout", "-b", "main");
  writeFileSync(join(repo, "file"), "base\n");
  git(repo, "add", "."); git(repo, "commit", "-m", "base"); git(repo, "push", "-u", "origin", "main");
  git(repo, "checkout", "-b", "feature");
  writeFileSync(join(repo, "feature"), "feature\n");
  git(repo, "add", "."); git(repo, "commit", "-m", "feature"); git(repo, "push", "-u", "origin", "feature");
  return { dir, repo, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const hasSsh = spawnSync("ssh-keygen", ["-V"], { stdio: "ignore" }).error === undefined;

test("squash signs a merged tree on the latest base and is then unchanged", async () => {
  if (!hasSsh) return;
  const { dir, repo, cleanup } = setup();
  try {
    const key = join(dir, "key");
    expect(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]).status).toBe(0);
    git(repo, "config", "gpg.format", "ssh"); git(repo, "config", "gpg.ssh.program", "ssh-keygen"); git(repo, "config", "user.signingkey", key);
    git(repo, "checkout", "main"); writeFileSync(join(repo, "base2"), "new\n");
    git(repo, "add", "."); git(repo, "commit", "-m", "base update"); git(repo, "push");
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "feature"); git(repo, "merge", "--no-edit", "main"); git(repo, "push");
    const tree = git(repo, "rev-parse", "HEAD^{tree}");
    const result = await squashPrBranch(repo, { headBranch: "feature", baseBranch: "main", message: "Squashed" });
    expect(result).toMatchObject({ status: "squashed" });
    if (result.status !== "squashed") return;
    expect(result.squashed).toBe(1);
    expect(git(repo, "rev-parse", `${result.sha}^`)).toBe(base);
    expect(git(repo, "rev-parse", `${result.sha}^{tree}`)).toBe(tree);
    expect(git(repo, "ls-remote", "origin", "refs/heads/feature").split("\t")[0]).toBe(result.sha);
    expect((await squashPrBranch(repo, { headBranch: "feature", baseBranch: "main", message: "ignored" })).status).toBe("unchanged");
  } finally { cleanup(); }
});

test("signing failure leaves the remote branch untouched", async () => {
  const { repo, cleanup } = setup();
  try {
    git(repo, "config", "gpg.format", "openpgp");
    git(repo, "config", "gpg.program", "false");
    const before = git(repo, "rev-parse", "origin/feature");
    expect((await squashPrBranch(repo, { headBranch: "feature", baseBranch: "main", message: "test" })).status).toBe("error");
    expect(git(repo, "ls-remote", "origin", "refs/heads/feature").split("\t")[0]).toBe(before);
  } finally { cleanup(); }
});

test("commit message uses prose or distinct subjects", () => {
  expect(squashCommitMessage({ title: " KEY-1 work ", body: "# Summary\n\nDescribe the work.\n\nMore", commitSubjects: [] })).toBe("KEY-1 work\n\nDescribe the work.");
  expect(squashCommitMessage({ title: "Work", body: "", commitSubjects: ["one", "one", "two"] })).toBe("Work\n\n- one\n- two");
});


test("conflicting changes leave the remote branch untouched", async () => {
  const { repo, cleanup } = setup();
  try {
    git(repo, "checkout", "feature"); writeFileSync(join(repo, "file"), "feature\n");
    git(repo, "add", "."); git(repo, "commit", "-m", "feature edit"); git(repo, "push");
    const before = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "main"); writeFileSync(join(repo, "file"), "base edit\n");
    git(repo, "add", "."); git(repo, "commit", "-m", "base edit"); git(repo, "push");
    expect(await squashPrBranch(repo, { headBranch: "feature", baseBranch: "main", message: "test" })).toEqual({ status: "conflict", files: ["file"] });
    expect(git(repo, "ls-remote", "origin", "refs/heads/feature").split("\t")[0]).toBe(before);
  } finally { cleanup(); }
});

test("lease rejects a branch moved after fetch", async () => {
  if (!hasSsh) return;
  const { dir, repo, cleanup } = setup();
  try {
    const key = join(dir, "key");
    expect(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]).status).toBe(0);
    git(repo, "config", "gpg.format", "ssh"); git(repo, "config", "gpg.ssh.program", "ssh-keygen"); git(repo, "config", "user.signingkey", key);
    const moved = git(repo, "rev-parse", "main");
    const hook = join(repo, ".git", "hooks", "pre-push");
    writeFileSync(hook, `#!/bin/sh\ngit --git-dir='${join(dir, "origin.git")}' update-ref refs/heads/feature ${moved}\n`);
    chmodSync(hook, 0o755);
    expect(await squashPrBranch(repo, { headBranch: "feature", baseBranch: "main", message: "test" })).toEqual({ status: "error", error: "the PR branch moved since it was fetched; nothing was pushed" });
    expect(git(repo, "ls-remote", "origin", "refs/heads/feature").split("\t")[0]).toBe(moved);
  } finally { cleanup(); }
});
