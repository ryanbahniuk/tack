import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteBackend, RemoteRunLost, RemoteStageError, RemoteStopQueued, agentExecSshArgs, sshAgentTransport, type RemoteTransport } from "../src/agent/remote-backend";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";
import { runSpec } from "./remote-spec-fixture";
import type { AgentExecInput, AgentExecOutput } from "../src/remote/frames";

const ATTACHED = (lastSeq = 0, state: "running" | "finished" | "lost" | "missing" = "running"): AgentExecOutput => ({ type: "attached", state, lastSeq });

function fixture(channels?: () => RemoteTransport) {
  const dir = mkdtempSync(join(tmpdir(), "tack-backend-"));
  const sent: AgentExecInput[] = [], commands: string[][] = [];
  const frames: AgentExecOutput[] = [
    { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } },
    { type: "project", repoPath: "/box/repo" },
    { type: "prepared", worktreePath: "/box/worktree", branch: "tack/ses_a/agt_a", base: "base" },
    { type: "dispatched", state: "running" },
  ];
  const channel: RemoteTransport = { send: frame => sent.push(frame), next: async () => frames.shift() ?? null, close: () => {} };
  const backend = new RemoteBackend({ host: { name: "box", ssh: "box" }, sessionId: "ses_a", agentId: "agt_a", repoPath: dir, branch: "work", runtime: "codex",
    project: { name: "app", description: "app", repo: "https://github.com/a/b" }, worktree: { kind: "fresh" },
    spec: () => runSpec({ sessionId: "ses_a", agentId: "agt_a" }), sleep: async () => {},
    transport: channels ?? (() => channel), url: () => "/box/repo", git: (_cwd, args) => { commands.push(args); return args[0] === "rev-parse" && args[2]?.startsWith("refs/heads") ? "old" : args[0] === "rev-parse" ? "new" : ""; } });
  return { dir, sent, commands, frames, backend };
}

test("prepare pushes the branch, prepares the box worktree and dispatches a self-contained spec, then sync fast-forwards with CAS", async () => {
  const f = fixture();
  try {
    await f.backend.prepare();
    expect(f.commands.some(args => args[0] === "push")).toBe(true);
    expect(f.sent.map(frame => frame.type)).toEqual(["hello", "ensure_project", "prepare", "dispatch"]);
    expect(f.sent.at(-1)).toMatchObject({ type: "dispatch", spec: { agentId: "agt_a", prompt: "Add the feature" } });
    expect(f.backend.sync()).toBe("new");
    expect(f.commands.slice(-5)).toEqual([["fetch", "/box/repo", "+refs/heads/tack/ses_a/agt_a:refs/tack-remote/ses_a/agt_a"], ["rev-parse", "refs/tack-remote/ses_a/agt_a"], ["rev-parse", "--verify", "refs/heads/work"], ["worktree", "list", "--porcelain"], ["update-ref", "refs/heads/work", "new", "old"]]);
  } finally { f.backend.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("remote hello rejects a missing runtime before project preparation", async () => {
  const f = fixture();
  try {
    f.frames[0] = { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: {} };
    await expect(f.backend.prepare()).rejects.toBeInstanceOf(RemoteStageError);
    expect(f.sent.map(frame => frame.type)).toEqual(["hello"]);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("remote ssh command quotes the configured binary and home", () => {
  expect(agentExecSshArgs({ name: "box", ssh: "alias", remoteTackHome: "~/tack home", remoteTackBin: "~/bin/tack" }).at(-1)).toBe('env TACK_HOME="$HOME"\'/tack home\' "$HOME"\'/bin/tack\' __agent-exec');
});

const journal = (seq: number): AgentExecOutput => ({ type: "phase", seq, label: `step ${seq}` });
const finished = (seq: number): AgentExecOutput => ({ type: "finished", seq, ok: true, headSha: "new" });

test("follow applies frames once in seq order, skipping replays at or below the cursor", async () => {
  const f = fixture();
  try {
    f.frames.push(ATTACHED(), journal(1), journal(2), journal(2), journal(3), finished(4));
    await f.backend.prepare();
    const seen = await Array.fromAsync(f.backend.follow(1));
    expect(seen.map(frame => frame.seq)).toEqual([2, 3, 4]);
    expect(f.sent.at(-1)).toEqual({ type: "attach", sessionId: "ses_a", agentId: "agt_a", afterSeq: 1 });
  } finally { f.backend.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("a dropped channel reconnects and re-attaches after the last applied seq without dispatching again", async () => {
  const sent: AgentExecInput[][] = [];
  const scripts: AgentExecOutput[][] = [
    [{ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } }, { type: "project", repoPath: "/box/repo" },
      { type: "prepared", worktreePath: "/w", branch: "tack/ses_a/agt_a", base: "base" }, { type: "dispatched", state: "running" }, ATTACHED(), journal(1), journal(2)],
    [{ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } }, { type: "project", repoPath: "/box/repo" }, ATTACHED(2), journal(3), finished(4)],
  ];
  const f = fixture(() => { const script = scripts.shift()!; const log: AgentExecInput[] = []; sent.push(log); return { send: frame => log.push(frame), next: async () => script.shift() ?? null, close: () => {} }; });
  const reconnects: string[] = [];
  try {
    const backend = new RemoteBackend({ ...f.backend.options, onReconnect: message => reconnects.push(message) });
    await backend.prepare();
    const seen = await Array.fromAsync(backend.follow(0));
    expect(seen.map(frame => frame.seq)).toEqual([1, 2, 3, 4]);
    expect(reconnects).toHaveLength(1);
    expect(sent.flat().filter(frame => frame.type === "dispatch")).toHaveLength(1);
    expect(sent[1]!.at(-1)).toEqual({ type: "attach", sessionId: "ses_a", agentId: "agt_a", afterSeq: 2 });
    backend.close();
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a stop requested while the box is unreachable is queued instead of waiting forever", async () => {
  const controller = new AbortController();
  const f = fixture(() => { throw new Error("offline"); });
  try {
    const backend = new RemoteBackend({ ...f.backend.options, signal: controller.signal, pushed: "old" });
    controller.abort();
    await expect(Array.fromAsync(backend.follow(0))).rejects.toBeInstanceOf(RemoteStopQueued);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a queued stop is delivered as cancel right after the re-attach", async () => {
  const f = fixture();
  try {
    f.frames.push(ATTACHED(), finished(1));
    await f.backend.prepare();
    await Array.fromAsync(f.backend.follow(0, { pendingCancel: () => true }));
    expect(f.sent.map(frame => frame.type).slice(-2)).toEqual(["attach", "cancel"]);
  } finally { f.backend.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("a run the box no longer knows, or whose runner died, is lost rather than retried", async () => {
  const missing = fixture();
  try {
    missing.frames.push(ATTACHED(0, "missing"));
    await missing.backend.prepare();
    await expect(Array.fromAsync(missing.backend.follow(0))).rejects.toBeInstanceOf(RemoteRunLost);
  } finally { missing.backend.close(); rmSync(missing.dir, { recursive: true, force: true }); }
  const lost = fixture();
  try {
    lost.frames.push(ATTACHED(0, "lost"), journal(1), { type: "attach_end" });
    await lost.backend.prepare();
    await expect(Array.fromAsync(lost.backend.follow(0))).rejects.toThrow("died before finishing");
  } finally { lost.backend.close(); rmSync(lost.dir, { recursive: true, force: true }); }
});

test("deliver reports an unreachable box instead of throwing", async () => {
  const f = fixture(() => { throw new Error("offline"); });
  try { expect(await f.backend.deliver({ type: "cancel", sessionId: "ses_a", agentId: "agt_a" })).toBe(false); }
  finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a CAS miss is surfaced and never overwrites the branch", async () => {
  const f = fixture();
  try {
    const backend = new RemoteBackend({ ...f.backend.options, git: (_cwd, args) => {
      if (args[0] === "rev-parse") return args[1] === "--verify" ? "old" : "new";
      if (args[0] === "update-ref") throw new Error("cannot lock ref: expected old");
      return "";
    } });
    await backend.prepare();
    expect(() => backend.sync()).toThrow("cannot lock ref");
    backend.close();
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("push and fetch synchronize real local bare repository refs", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { remoteGit } = await import("../src/agent/remote-backend");
  const f = fixture(), local = join(f.dir, "local"), box = join(f.dir, "box.git"), worker = join(f.dir, "worker");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    mkdirSync(local);
    git(f.dir, "init", "--bare", box);
    git(local, "init");
    writeFileSync(join(local, "file"), "base\n");
    git(local, "add", "file");
    git(local, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "base");
    git(local, "branch", "work");
    const original = git(local, "rev-parse", "work");
    const backend = new RemoteBackend({ ...f.backend.options, repoPath: local, git: (cwd, args) => remoteGit(cwd, args), url: () => box });
    await backend.prepare();
    expect(git(f.dir, "--git-dir", box, "rev-parse", "refs/heads/tack/ses_a/agt_a")).toBe(original);
    git(f.dir, "clone", "--no-checkout", box, worker);
    git(worker, "checkout", "tack/ses_a/agt_a");
    writeFileSync(join(worker, "file"), "changed\n");
    git(worker, "add", "file");
    git(worker, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "change");
    git(worker, "push", "origin", "HEAD:refs/heads/tack/ses_a/agt_a");
    const expected = git(worker, "rev-parse", "HEAD");
    expect(backend.sync()).toBe(expected);
    expect(git(local, "rev-parse", "work")).toBe(expected);
    expect(git(local, "diff", original, "work")).toContain("+changed");
    backend.close();
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

for (const stage of ["connect", "hello", "ensure_project", "push", "prepare", "dispatch"] as const) {
  test(`pre-dispatch ${stage} failures retain their stage`, async () => {
    const f = fixture();
    try {
      if (stage === "hello") f.frames[0] = { type: "hello", protocolVersion: -1, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } };
      if (stage === "ensure_project") f.frames[1] = { type: "error", stage, message: "failed" };
      if (stage === "prepare") f.frames[2] = { type: "error", stage, message: "failed" };
      if (stage === "dispatch") f.frames[3] = { type: "error", stage, message: "failed" };
      const backend = new RemoteBackend({ ...f.backend.options,
        ...(stage === "connect" ? { transport: () => { throw new Error("offline"); } } : {}),
        ...(stage === "push" ? { git: (_cwd: string, args: string[]) => { if (args[0] === "push") throw new Error("failed"); return "old"; } } : {}),
      });
      try { await backend.prepare(); throw new Error("expected failure"); }
      catch (error) { expect(error).toBeInstanceOf(RemoteStageError); expect((error as RemoteStageError).stage).toBe(stage); }
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });
}

test("sync refuses to move a branch checked out with uncommitted changes", async () => {
  const f = fixture();
  try {
    const backend = new RemoteBackend({ ...f.backend.options, git: (_cwd, args) => {
      if (args[0] === "rev-parse") return args[1] === "--verify" ? "old" : "new";
      if (args[0] === "worktree") return "worktree /dirty\nbranch refs/heads/work\n";
      if (args[0] === "status") return " M file";
      if (args[0] === "update-ref") throw new Error("must not update");
      return "";
    } });
    await backend.prepare();
    expect(() => backend.sync()).toThrow("uncommitted changes");
    backend.close();
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("ssh args clear forwardings that come from the user's ssh config", () => {
  const args = agentExecSshArgs({ name: "box", ssh: "alias" });
  expect(args.join(" ")).toContain("-o ClearAllForwardings=yes");
});

function fakeSsh() {
  const stdout = new PassThrough(), stderr = new PassThrough(), stdin = new PassThrough();
  const child = Object.assign(new (require("node:events").EventEmitter)(), { stdout, stderr, stdin, kill: () => true });
  return { child, stderr, spawnFn: (() => child) as unknown as typeof spawn };
}

test("transport stderr reaches onStderr line by line, joins lines split across chunks, and never touches process.stderr", async () => {
  const { stderr, spawnFn } = fakeSsh();
  const raw = spyOn(process.stderr, "write");
  const lines: string[] = [];
  sshAgentTransport({ name: "box", ssh: "alias" }, { onStderr: line => lines.push(line), spawn: spawnFn });
  stderr.write("bind [127.0.0.1]:38100: Addr");
  stderr.write("ess already in use\n\nCould not request local forwarding.\nConnection clo");
  stderr.end("sed by host");
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(lines).toEqual(["bind [127.0.0.1]:38100: Address already in use", "Could not request local forwarding.", "Connection closed by host"]);
  expect(raw).not.toHaveBeenCalled();
  raw.mockRestore();
});

test("transport stderr goes to console.warn tagged with the host by default", async () => {
  const { stderr, spawnFn } = fakeSsh();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  sshAgentTransport({ name: "box", ssh: "alias" }, { spawn: spawnFn });
  stderr.write("oops\n");
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(warn).toHaveBeenCalledWith("ssh box: oops");
  warn.mockRestore();
});
