import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TackConfig } from "../src/config/schema";
import { readState } from "../src/dashboard/state";
import { configureGithubExec, ghAvailableFor, pushToPr, runGh, type GithubExecDeps } from "../src/projects/github-exec";
import { openSessionPr } from "../src/projects/prs";
import { createDutyExecDeps } from "../src/remote/duty-exec-runtime";
import * as worktree from "../src/worktree/worktree";
import { dutyServerTransport, fakeDutyDeps, staticHello } from "./duty-fake";

let counter = 0;
const config = (duties = true) => {
  const name = `duty-box-${++counter}`;
  return { hosts: [{ name, ssh: name, ...(duties ? { duties: { github: true } } : {}) }] } as unknown as TackConfig;
};
const project = { name: "app", path: "/laptop/app", description: "App", repo: "acme/app" };
const localCalls: Array<{ cwd: string; args: string[] }> = [];
const localGh: GithubExecDeps["localGh"] = async (cwd, args) => { localCalls.push({ cwd, args }); return { code: 0, stdout: "local", stderr: "" }; };
const roots: string[] = [];
afterEach(() => { configureGithubExec(); localCalls.length = 0; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("gh routing", () => {
  test("duties unset runs gh locally and never opens a box connection", async () => {
    let opened = 0;
    configureGithubExec({ localGh, transport: () => { opened++; return staticHello(); } });
    expect(await runGh(config(false), project, ["pr", "list"])).toMatchObject({ stdout: "local" });
    expect(opened).toBe(0);
    expect(localCalls).toEqual([{ cwd: "/laptop/app", args: ["pr", "list"] }]);
  });

  test("duties.github runs gh on the box with argv intact and stdin passed", async () => {
    const calls: unknown[] = [];
    const deps = fakeDutyDeps({ gh: async (repo, args, stdin) => { calls.push({ repo, args, stdin }); return { code: 0, stdout: "box", stderr: "" }; } });
    configureGithubExec({ localGh, transport: () => dutyServerTransport(deps) });
    const result = await runGh(config(), project, ["api", "graphql", "-f", "query=$(evil); x"], { stdin: "{\"a\":1}" });
    expect(result).toEqual({ code: 0, stdout: "box", stderr: "" });
    expect(calls).toEqual([{ repo: "/box/app", args: ["api", "graphql", "-f", "query=$(evil); x"], stdin: "{\"a\":1}" }]);
    expect(localCalls).toEqual([]);
  });

  test("a non-zero exit on the box is returned as-is and does not fall back", async () => {
    configureGithubExec({ localGh, transport: () => dutyServerTransport(fakeDutyDeps({ gh: async () => ({ code: 4, stdout: "", stderr: "not logged in" }) })) });
    expect(await runGh(config(), project, ["pr", "view"])).toEqual({ code: 4, stdout: "", stderr: "not logged in" });
    expect(localCalls).toEqual([]);
  });

  test("an unreachable box falls back to local gh and records a dashboard warning", async () => {
    configureGithubExec({ localGh, transport: () => { throw new Error("offline"); } });
    const cfg = config();
    expect(await runGh(cfg, project, ["pr", "list"])).toMatchObject({ stdout: "local" });
    expect(readState().githubHostWarning).toContain(`devbox ${cfg.hosts![0]!.name} unavailable (offline)`);
  });

  test("a box on another protocol version falls back to local gh and records a warning", async () => {
    configureGithubExec({ localGh, transport: () => staticHello(3) });
    expect(await runGh(config(), project, ["pr", "list"])).toMatchObject({ stdout: "local" });
    expect(localCalls).toHaveLength(1);
    expect(readState().githubHostWarning).toContain("remote protocol 3");
  });

  test("a known-down host is not retried within a minute", async () => {
    let opened = 0;
    configureGithubExec({ localGh, transport: () => { opened++; throw new Error("offline"); } });
    const cfg = config();
    await runGh(cfg, project, ["a"]);
    await runGh(cfg, project, ["b"]);
    expect(opened).toBe(1);
    expect(localCalls).toHaveLength(2);
  });

  test("concurrent requests share one connection and are matched by id", async () => {
    let opened = 0;
    const gate: Array<() => void> = [];
    const deps = fakeDutyDeps({ gh: (_repo, args) => new Promise(resolve => { gate.push(() => resolve({ code: 0, stdout: args[0]!, stderr: "" })); }) });
    configureGithubExec({ localGh, transport: () => { opened++; return dutyServerTransport(deps); } });
    const cfg = config();
    const first = runGh(cfg, project, ["first"]), second = runGh(cfg, project, ["second"]);
    while (gate.length < 2) await new Promise(r => setTimeout(r, 5));
    gate[1]!(); gate[0]!();
    expect((await first).stdout).toBe("first");
    expect((await second).stdout).toBe("second");
    expect(opened).toBe(1);
  });

  test("a lost connection is reopened for the next request", async () => {
    const transports: Array<ReturnType<typeof dutyServerTransport>> = [];
    configureGithubExec({ localGh, transport: () => { const t = dutyServerTransport(fakeDutyDeps({ gh: async () => ({ code: 0, stdout: `conn${transports.length}`, stderr: "" }) })); transports.push(t); return t; } });
    const cfg = config();
    expect((await runGh(cfg, project, ["a"])).stdout).toBe("conn1");
    transports[0]!.close();
    await new Promise(r => setTimeout(r, 20));
    expect((await runGh(cfg, project, ["b"])).stdout).toBe("conn2");
    expect(transports).toHaveLength(2);
    expect(localCalls).toEqual([]);
  });

  test("gh presence is checked on the box when duties.github is set", async () => {
    configureGithubExec({ localGhVersion: () => true, transport: () => dutyServerTransport(fakeDutyDeps({ hello: async () => ({ hostName: "box", gh: false }) })) });
    expect(await ghAvailableFor(config())).toBe(false);
    configureGithubExec({ localGhVersion: () => false });
    expect(await ghAvailableFor(config(false))).toBe(false);
    configureGithubExec({ localGhVersion: () => true });
    expect(await ghAvailableFor(config(false))).toBe(true);
  });
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

type Repos = ReturnType<typeof repos>;
function repos() {
  const root = mkdtempSync(join(tmpdir(), "tack-gh-exec-"));
  roots.push(root);
  const origin = join(root, "origin.git"), box = join(root, "box"), laptop = join(root, "laptop");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "clone", origin, laptop);
  git(laptop, "config", "user.name", "T"); git(laptop, "config", "user.email", "t@example.com"); git(laptop, "config", "commit.gpgsign", "false");
  git(laptop, "commit", "--allow-empty", "-m", "base");
  git(laptop, "push", "origin", "HEAD:refs/heads/main");
  git(root, "clone", origin, box);
  git(box, "config", "user.name", "T"); git(box, "config", "user.email", "t@example.com");
  git(laptop, "checkout", "-b", "work");
  writeFileSync(join(laptop, "f.txt"), "x\n"); git(laptop, "add", "f.txt"); git(laptop, "commit", "-m", "work");
  return { root, origin, box, laptop, head: () => git(laptop, "rev-parse", "refs/heads/work") };
}

const resign = (repo: string, branch: string) => {
  const old = git(repo, "rev-parse", `refs/heads/${branch}`);
  const next = git(repo, "commit-tree", `${old}^{tree}`, "-p", `${old}^`, "-m", "work (signed)");
  git(repo, "update-ref", `refs/heads/${branch}`, next, old);
};

type Sign = NonNullable<NonNullable<Parameters<typeof createDutyExecDeps>[0]>["signCommits"]>;
const boxDeps = (r: Repos, sign: Sign = async () => ({ status: "skipped" })) =>
  createDutyExecDeps({ ensureProject: async () => r.box, ghAvailable: () => true, signCommits: sign });
const signing: Sign = async (repo, branch) => { resign(repo, branch); return { status: "ok", resigned: 1 }; };

const pushOpts = (r: Repos, extra: Partial<Parameters<typeof pushToPr>[0]> = {}) => ({
  config: config(), project: { ...project, path: r.laptop }, repoPath: r.laptop, localRef: "work", remoteBranch: "pr", sessionId: "ses_1", id: "push1", ...extra,
});
const originRef = (r: Repos, ref: string) => { try { return git(r.origin, "rev-parse", ref); } catch { return null; } };
const viaPath = { url: (_h: unknown, path: string) => path };

describe("box pushes", () => {
  test("a push whose ref is not at expectSha is refused and nothing reaches origin", async () => {
    const r = repos();
    git(r.laptop, "push", r.box, "work:refs/tack-push/ses_1/x");
    const result = await boxDeps(r).push(r.box, { type: "push", id: "1", project: "app", ref: "refs/tack-push/ses_1/x", expectSha: "b".repeat(40), remoteBranch: "pr", sign: true });
    expect(result).toMatchObject({ ok: false, refusal: "sha_mismatch" });
    expect(originRef(r, "refs/heads/pr")).toBeNull();
  });

  test("a push whose ref does not exist on the box is refused as a missing ref", async () => {
    const r = repos();
    const result = await boxDeps(r).push(r.box, { type: "push", id: "1", project: "app", ref: "refs/heads/tack/ses_1/none", expectSha: r.head(), remoteBranch: "pr", sign: false });
    expect(result).toMatchObject({ ok: false, refusal: "missing_ref" });
    expect(originRef(r, "refs/heads/pr")).toBeNull();
  });

  test("a laptop-only branch is staged on the box, signed there, pushed, and the laptop ref is updated to the signed tip", async () => {
    const r = repos(), before = r.head();
    const branches: string[] = [];
    configureGithubExec({ ...viaPath, transport: () => dutyServerTransport(boxDeps(r, async (repo, branch) => { branches.push(branch); return signing(repo, branch); })) });
    expect(await pushToPr(pushOpts(r))).toMatchObject({ ok: true, where: "box" });
    const pushed = originRef(r, "refs/heads/pr");
    expect(pushed).not.toBe(before);
    expect(r.head()).toBe(pushed!);
    expect(branches).toHaveLength(1);
    expect(git(r.box, "rev-parse", "refs/tack-push/ses_1/push1")).toBe(pushed!);
  });

  test("an unchanged tip needs no CAS and the laptop ref stays put", async () => {
    const r = repos(), before = r.head();
    configureGithubExec({ ...viaPath, transport: () => dutyServerTransport(boxDeps(r)) });
    expect(await pushToPr(pushOpts(r))).toMatchObject({ ok: true, pushedSha: before });
    expect(originRef(r, "refs/heads/pr")).toBe(before);
    expect(r.head()).toBe(before);
  });

  test("a CAS miss after the push is an error and the laptop branch is not overwritten", async () => {
    const r = repos();
    let moved = "";
    const racing = async (cwd: string, args: string[]) => {
      const out = git(cwd, ...args);
      if (args[0] === "fetch") { git(r.laptop, "commit", "--allow-empty", "-m", "raced"); moved = git(r.laptop, "rev-parse", "refs/heads/work"); }
      return out;
    };
    configureGithubExec({ ...viaPath, git: racing, transport: () => dutyServerTransport(boxDeps(r, signing)) });
    expect(await pushToPr(pushOpts(r))).toMatchObject({ ok: false, casMiss: true });
    expect(r.head()).toBe(moved);
  });

  test("a signing failure on the box is a distinct signing error and nothing is pushed", async () => {
    const r = repos();
    configureGithubExec({ ...viaPath, transport: () => dutyServerTransport(boxDeps(r, async () => ({ status: "error", error: "no key", unsigned: 2 }))) });
    expect(await pushToPr(pushOpts(r))).toMatchObject({ ok: false, where: "box", signingError: "re-signing 2 unsigned commit(s) failed: no key" });
    expect(originRef(r, "refs/heads/pr")).toBeNull();
  });

  test("a rejected push is never forced and leaves the remote branch alone", async () => {
    const r = repos();
    git(r.laptop, "push", "origin", "work:refs/heads/pr");
    git(r.laptop, "commit", "--allow-empty", "-m", "more");
    const other = mkdtempSync(join(tmpdir(), "tack-gh-other-")); roots.push(other);
    git(other, "clone", r.origin, "c");
    const c = join(other, "c");
    git(c, "config", "user.name", "T"); git(c, "config", "user.email", "t@e.com");
    git(c, "checkout", "-b", "pr", "origin/pr");
    git(c, "commit", "--allow-empty", "-m", "theirs"); git(c, "push", "origin", "pr");
    const theirs = originRef(r, "refs/heads/pr");
    configureGithubExec({ ...viaPath, transport: () => dutyServerTransport(boxDeps(r)) });
    const result = await pushToPr(pushOpts(r));
    expect(result).toMatchObject({ ok: false, where: "box" });
    expect(result.ok === false && result.signingError).toBeFalsy();
    expect(originRef(r, "refs/heads/pr")).toBe(theirs);
  });

  test("a remote agent's branch already on the box is pushed directly without staging the laptop ref", async () => {
    const r = repos();
    git(r.laptop, "push", r.box, "work:refs/heads/tack/ses_1/agt_1");
    configureGithubExec({ ...viaPath, transport: () => dutyServerTransport(boxDeps(r)) });
    expect(await pushToPr(pushOpts(r, { remoteAgent: { sessionId: "ses_1", agentId: "agt_1" } }))).toMatchObject({ ok: true, pushedSha: r.head() });
    expect(originRef(r, "refs/heads/pr")).toBe(r.head());
    expect(() => git(r.box, "rev-parse", "refs/tack-push/ses_1/push1")).toThrow();
  });

  test("a directly pushed box branch that was re-signed updates the laptop ref", async () => {
    const r = repos(), before = r.head();
    git(r.laptop, "push", r.box, "work:refs/heads/tack/ses_1/agt_1");
    configureGithubExec({ ...viaPath, transport: () => dutyServerTransport(boxDeps(r, signing)) });
    expect(await pushToPr(pushOpts(r, { remoteAgent: { sessionId: "ses_1", agentId: "agt_1" } }))).toMatchObject({ ok: true });
    expect(r.head()).not.toBe(before);
    expect(r.head()).toBe(originRef(r, "refs/heads/pr")!);
  });

  test("a remote agent whose box branch differs from the laptop head falls through to the laptop-ref push", async () => {
    const r = repos();
    git(r.laptop, "push", r.box, "main:refs/heads/tack/ses_1/agt_1");
    configureGithubExec({ ...viaPath, transport: () => dutyServerTransport(boxDeps(r)) });
    expect(await pushToPr(pushOpts(r, { remoteAgent: { sessionId: "ses_1", agentId: "agt_1" } }))).toMatchObject({ ok: true });
    expect(originRef(r, "refs/heads/pr")).toBe(r.head());
    expect(git(r.box, "rev-parse", "refs/tack-push/ses_1/push1")).toBe(r.head());
  });

  test("an unreachable box falls back to a local re-sign and push with a warning", async () => {
    const r = repos();
    const sign = spyOn(worktree, "ensureSignedCommits").mockResolvedValue({ status: "skipped" });
    try {
      configureGithubExec({ transport: () => { throw new Error("offline"); } });
      expect(await pushToPr(pushOpts(r))).toMatchObject({ ok: true, where: "local", pushedSha: r.head() });
      expect(sign).toHaveBeenCalledWith(r.laptop, "work");
      expect(originRef(r, "refs/heads/pr")).toBe(r.head());
      expect(readState().githubHostWarning).toContain("offline");
    } finally { sign.mockRestore(); }
  });

  test("a local fallback whose re-signing fails reports a local signing error and does not push", async () => {
    const r = repos();
    const sign = spyOn(worktree, "ensureSignedCommits").mockResolvedValue({ status: "error", error: "locked", unsigned: 1 });
    try {
      configureGithubExec({ transport: () => { throw new Error("offline"); } });
      expect(await pushToPr(pushOpts(r))).toMatchObject({ ok: false, where: "local", signingError: expect.stringContaining("locked") });
      expect(originRef(r, "refs/heads/pr")).toBeNull();
    } finally { sign.mockRestore(); }
  });

  test("duties unset pushes locally without touching the box", async () => {
    const r = repos();
    let opened = 0;
    configureGithubExec({ transport: () => { opened++; return staticHello(); } });
    expect(await pushToPr(pushOpts(r, { config: config(false) }))).toMatchObject({ ok: true, where: "local" });
    expect(opened).toBe(0);
    expect(originRef(r, "refs/heads/pr")).toBe(r.head());
  });
});

describe("open_pr through the executor", () => {
  test("pushes via the box and creates the PR with gh there", async () => {
    const r = repos();
    const ghCalls: string[][] = [];
    const deps = createDutyExecDeps({ ensureProject: async () => r.box, ghAvailable: () => true, signCommits: async () => ({ status: "skipped" }),
      run: async (cmd, args, cwd, env, _stdin, timeout) => {
        if (cmd === "gh") { ghCalls.push(args); return { status: 0, stdout: "https://github.com/acme/app/pull/12\n", stderr: "" }; }
        const out = spawnSync(cmd, args, { cwd, env, encoding: "utf8", ...(timeout ? { timeout } : {}) });
        return { status: out.status, stdout: out.stdout, stderr: out.stderr };
      } });
    configureGithubExec({ ...viaPath, localGh, transport: () => dutyServerTransport(deps) });
    const pr = await openSessionPr({ repoPath: r.laptop, localBranch: "work", prBranch: "pr", title: "T", body: "B", config: config(), project: { ...project, path: r.laptop }, sessionId: "ses_1" });
    expect(pr).toEqual({ url: "https://github.com/acme/app/pull/12", number: 12, headBranch: "pr" });
    expect(originRef(r, "refs/heads/pr")).toBe(r.head());
    expect(ghCalls).toEqual([["pr", "create", "--head", "pr", "--title", "T", "--body", "B"]]);
    expect(localCalls).toEqual([]);
  });

  test("a box signing failure refuses the PR and points at the devbox", async () => {
    const r = repos();
    configureGithubExec({ ...viaPath, transport: () => dutyServerTransport(boxDeps(r, async () => ({ status: "error", error: "locked", unsigned: 1 }))) });
    await expect(openSessionPr({ repoPath: r.laptop, localBranch: "work", prBranch: "pr", title: "T", body: "B", config: config(), project: { ...project, path: r.laptop }, sessionId: "ses_1" }))
      .rejects.toThrow("the devbox's commit signing failed");
  });
});
