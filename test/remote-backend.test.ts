import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteBackend, RemoteStageError, agentExecSshArgs, sshAgentTransport, type RemoteTransport } from "../src/agent/remote-backend";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";
import type { AgentExecInput, AgentExecOutput } from "../src/remote/frames";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "tack-backend-"));
  const sent: AgentExecInput[] = [], commands: string[][] = [];
  const frames: AgentExecOutput[] = [
    { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } },
    { type: "project", repoPath: "/box/repo" },
    { type: "prepared", worktreePath: "/box/worktree", branch: "tack/ses_a/agt_a", base: "base" },
    { type: "phase", label: "running" }, { type: "log", chunk: "box log" },
    { type: "rpc", id: "bad", method: "coord", params: { tool: "run_task", args: {} } },
    { type: "event", event: { type: "done", ok: true } }, { type: "finished", ok: true, headSha: "new" },
  ];
  const channel: RemoteTransport = { send: frame => sent.push(frame), next: async () => frames.shift() ?? null, close: () => {} };
  const backend = new RemoteBackend({ host: { name: "box", ssh: "box" }, sessionId: "ses_a", agentId: "agt_a", repoPath: dir, branch: "work",
    project: { name: "app", description: "app", repo: "https://github.com/a/b" }, worktree: { kind: "fresh" },
    run: { type: "run", prompt: "hi", model: { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" }, pricing: {}, resume: false, fork: false, posture: { access: "write", network: "sandbox" }, contextInputs: {}, sandboxOverlay: {} },
    logPath: join(dir, "logs", "agent.log"), transport: () => channel, url: () => "/box/repo", git: (_cwd, args) => { commands.push(args); return args[0] === "rev-parse" && args[2]?.startsWith("refs/heads") ? "old" : args[0] === "rev-parse" ? "new" : ""; } });
  return { dir, sent, commands, frames, backend };
}

test("remote frames preserve events, log locally, reject disallowed RPC, and sync with CAS", async () => {
  const f = fixture();
  try {
    await f.backend.prepare();
    expect(f.commands.some(args => args[0] === "push")).toBe(true);
    expect(await Array.fromAsync(f.backend.run())).toEqual([{ type: "done", ok: true }]);
    expect(readFileSync(join(f.dir, "logs", "agent.log"), "utf8")).toBe("box log");
    expect(f.sent).toContainEqual(expect.objectContaining({ type: "rpc_result", id: "bad", ok: false }));
    expect(f.backend.sync()).toBe("new");
    expect(f.commands.slice(-4)).toEqual([["fetch", "/box/repo", "+refs/heads/tack/ses_a/agt_a:refs/tack-remote/ses_a/agt_a"], ["rev-parse", "refs/tack-remote/ses_a/agt_a"], ["worktree", "list", "--porcelain"], ["update-ref", "refs/heads/work", "new", "old"]]);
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

test("an aborted run sends cancel and waits for the finished frame", async () => {
  const f = fixture(), controller = new AbortController();
  try {
    const original = f.backend.options;
    f.frames.splice(3, f.frames.length - 3, { type: "finished", ok: false, headSha: "parked" });
    const backend = new RemoteBackend({ ...original, signal: controller.signal });
    await backend.prepare();
    controller.abort();
    expect(await Array.fromAsync(backend.run())).toEqual([]);
    expect(f.sent.slice(-2).map(frame => frame.type)).toEqual(["run", "cancel"]);
    backend.close();
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a closed channel without finished is classified as a run failure", async () => {
  const f = fixture();
  try {
    f.frames.splice(3);
    await f.backend.prepare();
    await expect(Array.fromAsync(f.backend.run())).rejects.toThrow("remote channel closed before finished");
  } finally { f.backend.close(); rmSync(f.dir, { recursive: true, force: true }); }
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

test("coordination and gate RPCs use the runner's own ids", async () => {
  const { spyOn } = await import("bun:test");
  const coordination = await import("../src/mcp/coordination-server");
  const gate = await import("../src/gate/check");
  const coord = spyOn(coordination, "callCoordinationTool").mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  const check = spyOn(gate, "gateCheck").mockReturnValue({ code: 0 });
  const f = fixture();
  try {
    f.frames.splice(3, f.frames.length - 3,
      { type: "rpc", id: "coord", method: "coord", params: { tool: "list_agents", args: { sessionId: "forged", agentId: "forged" } } },
      { type: "rpc", id: "gate", method: "gate", params: { raw: "{}", sessionId: "forged", agentId: "forged" } },
      { type: "finished", ok: true, headSha: "head" });
    await f.backend.prepare();
    await Array.fromAsync(f.backend.run());
    expect(coord).toHaveBeenCalledWith("ses_a", "agt_a", "list_agents", { sessionId: "forged", agentId: "forged" });
    expect(check).toHaveBeenCalledWith("{}", "ses_a", "agt_a");
    expect(f.sent.filter(frame => frame.type === "rpc_result")).toHaveLength(2);
  } finally { coord.mockRestore(); check.mockRestore(); f.backend.close(); rmSync(f.dir, { recursive: true, force: true }); }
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

for (const stage of ["connect", "hello", "ensure_project", "push", "prepare"] as const) {
  test(`pre-run ${stage} failures retain their stage`, async () => {
    const f = fixture();
    try {
      if (stage === "hello") f.frames[0] = { type: "hello", protocolVersion: -1, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } };
      if (stage === "ensure_project") f.frames[1] = { type: "error", stage, message: "failed" };
      if (stage === "prepare") f.frames[2] = { type: "error", stage, message: "failed" };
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
