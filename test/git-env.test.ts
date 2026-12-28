import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession, deleteSession, releasePrimaryLock } from "../src/db";
import { defaultRunner, materializeRepo, type CommandRunner } from "../src/projects/clone";
import { pushBranch } from "../src/projects/prs";
import { BATCH_SSH_COMMAND, networkGitEnv, networkGitEnvAsync, type GitEnv } from "../src/worktree/git-env";
import {
  acquirePrimaryWorktree, createManualPrWorktree, createPrWorktree, remoteReviewStart, sessionWorktreesRoot,
} from "../src/worktree/worktree";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "tack-git-env-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const caseDir = () => { const dir = join(scratch, `case-${++n}`); mkdirSync(dir); return dir; };

const isolated = (extra: GitEnv = {}): GitEnv => ({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...extra });

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: isolated() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const variants: Array<[string, (cwd: string, base: GitEnv) => Promise<GitEnv>]> = [
  ["networkGitEnv", async (cwd, base) => networkGitEnv(cwd, base)],
  ["networkGitEnvAsync", networkGitEnvAsync],
];

describe.each(variants)("%s", (_name, envFor) => {
  test("disables git's prompt and puts ssh in batch mode when the user configured no ssh command", async () => {
    const repo = caseDir();
    git(repo, "init", "-q");
    const base = isolated();
    const env = await envFor(repo, base);
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_SSH_COMMAND).toBe(BATCH_SSH_COMMAND);
    expect(env.PATH).toBe(base.PATH);
    expect(base).toEqual(isolated());
  });

  test("keeps the user's GIT_SSH_COMMAND exactly as exported", async () => {
    const env = await envFor(caseDir(), isolated({ GIT_SSH_COMMAND: "ssh -i ~/.ssh/work" }));
    expect(env.GIT_SSH_COMMAND).toBe("ssh -i ~/.ssh/work");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  test("adds no GIT_SSH_COMMAND over the user's GIT_SSH, which it would otherwise override", async () => {
    const env = await envFor(caseDir(), isolated({ GIT_SSH: "/usr/local/bin/my-ssh" }));
    expect(env.GIT_SSH).toBe("/usr/local/bin/my-ssh");
    expect("GIT_SSH_COMMAND" in env).toBe(false);
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  test("defers to core.sshCommand in the repository's own config", async () => {
    const repo = caseDir();
    git(repo, "init", "-q");
    git(repo, "config", "core.sshCommand", "ssh -i repo-key");
    const env = await envFor(repo, isolated());
    expect("GIT_SSH_COMMAND" in env).toBe(false);
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  test("resolves core.sshCommand from the directory, so includeIf config applies only where it matches", async () => {
    const dir = caseDir();
    const work = join(dir, "work");
    const other = join(dir, "other");
    git(dir, "init", "-q", work);
    git(dir, "init", "-q", other);
    writeFileSync(join(dir, "work.gitconfig"), "[core]\n\tsshCommand = ssh -i work-key\n");
    writeFileSync(join(dir, "global"), `[includeIf "gitdir:${work}/"]\n\tpath = ${join(dir, "work.gitconfig")}\n`);
    const base = isolated({ GIT_CONFIG_GLOBAL: join(dir, "global") });
    expect("GIT_SSH_COMMAND" in await envFor(work, base)).toBe(false);
    expect((await envFor(other, base)).GIT_SSH_COMMAND).toBe(BATCH_SSH_COMMAND);
  });

  test("reads global core.sshCommand from a directory outside any repository, as a clone's parent is", async () => {
    const dir = caseDir();
    writeFileSync(join(dir, "global"), "[core]\n\tsshCommand = ssh -i global-key\n");
    const env = await envFor(dir, isolated({ GIT_CONFIG_GLOBAL: join(dir, "global") }));
    expect("GIT_SSH_COMMAND" in env).toBe(false);
  });
});

type Seen = { program: string; prompt: string; sshCommand: string };

/** Points origin's upload-pack/receive-pack at scripts that log the env git hands
 * the transport, which is the env the fetch or push itself ran with. */
function remoteFixture() {
  const dir = caseDir();
  const log = join(dir, "transport.log");
  const recorder = (name: string, real: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\nprintf '%s|%s|%s\\n' ${name} "\${GIT_TERMINAL_PROMPT-unset}" "\${GIT_SSH_COMMAND-unset}" >> '${log}'\nexec ${real} "$@"\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const uploadPack = recorder("upload-pack", "git-upload-pack");
  const receivePack = recorder("receive-pack", "git-receive-pack");
  const origin = join(dir, "origin.git");
  const repo = join(dir, "repo");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", repo);
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main", "main:feature");
  git(repo, "fetch", "-q", "origin");
  git(repo, "config", "remote.origin.uploadpack", uploadPack);
  git(repo, "config", "remote.origin.receivepack", receivePack);
  const seen = (): Seen[] => existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map(line => {
      const [program, prompt, sshCommand] = line.split("|") as [string, string, string];
      return { program, prompt, sshCommand };
    })
    : [];
  return { dir, origin, repo, uploadPack, seen };
}

const batch = (program: string): Seen => ({ program, prompt: "0", sshCommand: BATCH_SSH_COMMAND });

describe("network git commands Tack runs", () => {
  const keys = ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT"] as const;
  let saved: Partial<Record<(typeof keys)[number], string | undefined>> = {};
  const cleanups: Array<() => void> = [];
  beforeEach(() => {
    saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    for (const k of keys) delete process.env[k];
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_NOSYSTEM = "1";
  });
  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
  const worktreeSession = (id: string) => { cleanups.push(() => rmSync(sessionWorktreesRoot(id), { recursive: true, force: true })); return id; };

  test("acquirePrimaryWorktree fetches the PR branch without prompting", () => {
    const { repo, seen } = remoteFixture();
    const session = createSession({});
    cleanups.push(() => deleteSession(session.id));
    worktreeSession(session.id);
    acquirePrimaryWorktree(repo, session.id, "app", "feature", "agt_holder", process.pid);
    releasePrimaryLock(session.id, "app", "agt_holder");
    expect(seen()).toEqual([batch("upload-pack")]);
  });

  test("createPrWorktree fetches the PR head without prompting", () => {
    const { repo, seen } = remoteFixture();
    createPrWorktree(repo, worktreeSession(`ses_env${n}`), "agt_fix", "feature");
    expect(seen()).toEqual([batch("upload-pack")]);
  });

  test("createManualPrWorktree fetches the branch without prompting", () => {
    const { repo, seen } = remoteFixture();
    createManualPrWorktree(repo, worktreeSession(`ses_env${n}`), "agt_manual", "feature");
    expect(seen()).toEqual([batch("upload-pack")]);
  });

  test("remoteReviewStart fetches head and base without prompting", () => {
    const { repo, seen } = remoteFixture();
    remoteReviewStart(repo, "feature", "main");
    expect(seen()).toEqual([batch("upload-pack"), batch("upload-pack")]);
  });

  test("pushBranch pushes without prompting", async () => {
    const { repo, seen } = remoteFixture();
    expect(await pushBranch(repo, "main", "pushed")).toEqual({ ok: true });
    expect(seen()).toEqual([batch("receive-pack")]);
  });

  test("project clone runs git clone without prompting", () => {
    const { dir, origin, uploadPack, seen } = remoteFixture();
    const run: CommandRunner = (cmd, args, cwd) =>
      defaultRunner(cmd, args[0] === "clone" ? ["clone", "-u", uploadPack, origin, args.at(-1)!] : args, cwd);
    const dest = join(dir, "projects", "widgets");
    const ref = { owner: "acme", repo: "widgets", canonicalUrl: "https://github.com/acme/widgets" };
    expect(materializeRepo("git@github.com:acme/widgets.git", ref, dest, run)).toEqual({ status: "cloned", path: dest });
    expect(seen()).toEqual([batch("upload-pack")]);
  });

  test("a repository's own core.sshCommand reaches the fetch unchanged", () => {
    const { repo, seen } = remoteFixture();
    git(repo, "config", "core.sshCommand", "ssh -i repo-key");
    remoteReviewStart(repo, "feature", "main");
    expect(seen().map(s => s.sshCommand)).toEqual(["unset", "unset"]);
  });

  test("leaves process.env as it was, so human shells and agents are unaffected", async () => {
    const { repo } = remoteFixture();
    const before = { ...process.env };
    remoteReviewStart(repo, "feature", "main");
    await pushBranch(repo, "main", "pushed");
    expect(process.env).toEqual(before);
    expect(process.env.GIT_SSH_COMMAND).toBeUndefined();
  });
});
