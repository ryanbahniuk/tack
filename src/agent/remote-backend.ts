import { spawn, spawnSync } from "node:child_process";
import type { HostConfig } from "../config/schema";
import { remoteShellWord, SSH_OPTIONS } from "../remote/client";
import { decodeOutputFrame, encodeFrame, FrameDecoder, type AgentExecInput, type AgentExecOutput, type JournalOutput } from "../remote/frames";
import { incompatibility, REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../remote/protocol";
import type { RunSpec } from "../remote/run-spec";
import type { RuntimeKind } from "../config/schema";

export interface RemoteTransport {
  send(frame: AgentExecInput): void;
  next(): Promise<AgentExecOutput | null>;
  close(): void;
}

export function agentExecSshArgs(host: HostConfig): string[] {
  const env = host.remoteTackHome ? `env TACK_HOME=${remoteShellWord(host.remoteTackHome)} ` : "";
  return [...SSH_OPTIONS, "--", host.ssh, `${env}${remoteShellWord(host.remoteTackBin ?? "tack")} __agent-exec`];
}

export interface SshAgentTransportOptions {
  onStderr?: (line: string) => void;
  spawn?: typeof spawn;
}

export function sshAgentTransport(host: HostConfig, options: SshAgentTransportOptions = {}): RemoteTransport {
  const onStderr = options.onStderr ?? ((line: string) => console.warn(`ssh ${host.name}: ${line}`));
  const child = (options.spawn ?? spawn)("ssh", agentExecSshArgs(host), { stdio: ["pipe", "pipe", "pipe"], env: process.env });
  const decoder = new FrameDecoder(decodeOutputFrame);
  const queue: AgentExecOutput[] = [];
  let waiter: (() => void) | undefined, ended = false, failure: Error | undefined;
  const wake = () => { const resolve = waiter; waiter = undefined; resolve?.(); };
  child.stdout.on("data", (data: Buffer) => {
    try { queue.push(...decoder.push(data)); } catch (error) { failure = error as Error; child.kill(); }
    wake();
  });
  let partial = "";
  const emit = (line: string) => { const text = line.replace(/\r$/, ""); if (text.trim()) onStderr(text); };
  child.stderr.on("data", (data: Buffer | string) => {
    const lines = (partial + data.toString()).split("\n");
    partial = lines.pop() ?? "";
    lines.forEach(emit);
  });
  child.stderr.on("end", () => { const rest = partial; partial = ""; emit(rest); });
  child.on("error", error => { failure = error; ended = true; wake(); });
  child.stdout.on("end", () => { try { decoder.finish(); } catch (error) { failure = error as Error; } ended = true; wake(); });
  child.stdin.on("error", error => { failure = error; ended = true; wake(); });
  return {
    send: frame => { if (ended) throw failure ?? new Error("remote channel closed"); child.stdin.write(encodeFrame(frame)); },
    next: async () => { while (!queue.length && !ended) await new Promise<void>(resolve => { waiter = resolve; }); if (queue.length) return queue.shift()!; if (failure) throw failure; return null; },
    close: () => { child.stdin.end(); child.kill(); },
  };
}

export type GitRunner = (cwd: string, args: string[]) => string;
export const remoteGit: GitRunner = (cwd, args) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ClearAllForwardings=yes" } });
  if (result.status !== 0) throw new Error(result.stderr?.trim() || result.error?.message || `git ${args[0]} failed`);
  return result.stdout.trim();
};
export type RemoteUrl = (host: HostConfig, repoPath: string) => string;
export const remoteRepoUrl: RemoteUrl = (host, repoPath) => `${host.ssh}:${repoPath}`;

export class RemoteCasError extends Error {}

export class RemoteStageError extends Error {
  constructor(readonly stage: string, message: string) { super(message); }
}

/** The box reports that the run is gone or its runner died without finishing. */
export class RemoteRunLost extends Error {}

/** A stop was requested while the box was unreachable; it is delivered on the next attach. */
export class RemoteStopQueued extends Error {}

export type InboxMessage = Extract<AgentExecInput, { type: "cancel" | "context" | "amendment_verdict" | "flag_decision" }>;

export interface RemoteBackendOptions {
  host: HostConfig;
  sessionId: string;
  agentId: string;
  repoPath: string;
  branch: string;
  pushBranch?: string;
  /** The commit the local branch pointed at when the run was dispatched (a re-attach restores it). */
  pushed?: string;
  project: Extract<AgentExecInput, { type: "ensure_project" }>["project"];
  worktree: Extract<AgentExecInput, { type: "prepare" }>["worktree"];
  runtime: RuntimeKind;
  spec: (prepared: Extract<AgentExecOutput, { type: "prepared" }>) => Omit<RunSpec, "repoPath">;
  signal?: AbortSignal;
  transport?: (host: HostConfig) => RemoteTransport;
  git?: GitRunner;
  url?: RemoteUrl;
  sleep?: (ms: number) => Promise<void>;
  onPrepared?: (value: Extract<AgentExecOutput, { type: "prepared" }>) => void;
  onReconnect?: (message: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const MAX_BACKOFF_MS = 30_000;

export class RemoteBackend {
  private channel: RemoteTransport | null = null;
  private boxRepo = "";
  private pushed = "";
  private readonly git: GitRunner;
  private readonly url: RemoteUrl;
  private stage = "connect";
  constructor(readonly options: RemoteBackendOptions) { this.git = options.git ?? remoteGit; this.url = options.url ?? remoteRepoUrl; this.pushed = options.pushed ?? ""; }
  get pushedSha(): string { return this.pushed; }
  private async expect(type: AgentExecOutput["type"]): Promise<AgentExecOutput> {
    for (;;) {
      const frame = await this.channel!.next();
      if (!frame) throw new Error("remote channel closed");
      if (frame.type === "error") throw new Error(frame.message);
      if (frame.type === "ack" && type !== "ack") continue;
      if (frame.type !== type) throw new Error(`expected ${type}, received ${frame.type}`);
      return frame;
    }
  }
  private async connect(runtime?: RuntimeKind): Promise<Extract<AgentExecOutput, { type: "hello" }>> {
    const o = this.options;
    this.channel = (o.transport ?? sshAgentTransport)(o.host);
    this.channel.send({ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION });
    this.stage = "hello";
    const hello = await this.expect("hello") as Extract<AgentExecOutput, { type: "hello" }>;
    const mismatch = incompatibility(hello);
    if (mismatch) throw new Error(mismatch);
    if (runtime && !hello.runtimes[runtime]) throw new Error(`runtime ${runtime} is unavailable`);
    this.stage = "ensure_project";
    this.channel.send({ type: "ensure_project", project: o.project });
    this.boxRepo = (await this.expect("project") as Extract<AgentExecOutput, { type: "project" }>).repoPath;
    return hello;
  }
  /** Connects, pushes the branch, prepares the box worktree and dispatches the run. The box run then outlives this channel. */
  async prepare(): Promise<void> {
    const o = this.options;
    try {
      await this.connect(o.runtime);
      this.stage = "push";
      try { this.pushed = this.git(o.repoPath, ["rev-parse", "--verify", `refs/heads/${o.branch}`]); } catch { this.pushed = ""; }
      const pushBranch = o.pushBranch ?? o.branch;
      let pushHead = this.pushed;
      if (pushBranch !== o.branch) {
        try { pushHead = this.git(o.repoPath, ["rev-parse", "--verify", `refs/heads/${pushBranch}`]); } catch { pushHead = ""; }
      }
      if (pushHead) this.git(o.repoPath, ["push", this.url(o.host, this.boxRepo), `+refs/heads/${pushBranch}:refs/heads/tack/${o.sessionId}/${o.agentId}`]);
      this.stage = "prepare";
      this.channel!.send({ type: "prepare", sessionId: o.sessionId, agentId: o.agentId, worktree: o.worktree });
      const prepared = await this.expect("prepared") as Extract<AgentExecOutput, { type: "prepared" }>;
      o.onPrepared?.(prepared);
      this.stage = "dispatch";
      this.channel!.send({ type: "dispatch", spec: o.spec(prepared) as RunSpec });
      await this.expect("dispatched");
    } catch (error) { this.close(); throw new RemoteStageError(this.stage, error instanceof Error ? error.message : String(error)); }
  }

  /** Yields the run's journal frames after `afterSeq` in order, reconnecting with backoff when the channel drops. Ends after `finished`. */
  async *follow(afterSeq: number, options: { pendingCancel?: () => boolean } = {}): AsyncGenerator<JournalOutput> {
    const o = this.options, sleep = o.sleep ?? defaultSleep;
    let cursor = afterSeq, backoff = 1000, failures = 0;
    for (;;) {
      try {
        if (!this.channel) await this.connect();
        this.channel!.send({ type: "attach", sessionId: o.sessionId, agentId: o.agentId, afterSeq: cursor });
        const attached = await this.expect("attached") as Extract<AgentExecOutput, { type: "attached" }>;
        failures = 0; backoff = 1000;
        if (attached.state === "missing") throw new RemoteRunLost("the box has no record of this run");
        if (options.pendingCancel?.()) this.channel!.send({ type: "cancel", sessionId: o.sessionId, agentId: o.agentId });
        for (;;) {
          const frame = await this.channel!.next();
          if (!frame) throw new Error("remote channel closed");
          if (frame.type === "ack") continue;
          if (frame.type === "error") throw new RemoteStageError(frame.stage, frame.message);
          if (frame.type === "attach_end") throw new RemoteRunLost(attached.state === "finished" ? "run finished without its final frame" : "the box run died before finishing");
          if (!("seq" in frame)) continue;
          if (frame.seq <= cursor) continue;
          cursor = frame.seq;
          yield frame;
          if (frame.type === "finished") return;
        }
      } catch (error) {
        if (error instanceof RemoteRunLost) throw error;
        this.close();
        failures++;
        if (o.signal?.aborted && failures >= 2) throw new RemoteStopQueued(error instanceof Error ? error.message : String(error));
        o.onReconnect?.(error instanceof Error ? error.message : String(error));
        await sleep(backoff);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
  }

  /** Sends an inbox message over the live channel, or a short one of its own. False when the box cannot be reached. */
  async deliver(message: InboxMessage): Promise<boolean> {
    if (this.channel) { try { this.channel.send(message); return true; } catch { this.close(); } }
    const o = this.options;
    let channel: RemoteTransport | undefined;
    try {
      channel = (o.transport ?? sshAgentTransport)(o.host);
      channel.send({ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION });
      const timeout = new Promise<null>(resolve => { const timer = setTimeout(() => resolve(null), 20_000); timer.unref?.(); });
      const hello = await Promise.race([channel.next(), timeout]);
      if (hello?.type !== "hello") return false;
      channel.send(message);
      const reply = await Promise.race([channel.next(), timeout]);
      return reply?.type === "ack";
    } catch { return false; }
    finally { channel?.close(); }
  }

  sync(): string {
    const o = this.options, remoteRef = `refs/tack-remote/${o.sessionId}/${o.agentId}`;
    this.git(o.repoPath, ["fetch", this.url(o.host, this.boxRepo), `+refs/heads/tack/${o.sessionId}/${o.agentId}:${remoteRef}`]);
    const head = this.git(o.repoPath, ["rev-parse", remoteRef]);
    let current = "";
    try { current = this.git(o.repoPath, ["rev-parse", "--verify", `refs/heads/${o.branch}`]); } catch {}
    if (current === head) { this.pushed = head; return head; }
    const worktrees = this.git(o.repoPath, ["worktree", "list", "--porcelain"]);
    for (const entry of worktrees.split("\n\n")) {
      const lines = entry.split("\n");
      const path = lines.find(line => line.startsWith("worktree "))?.slice(9);
      if (path && lines.includes(`branch refs/heads/${o.branch}`) && this.git(path, ["status", "--porcelain"]))
        throw new RemoteCasError(`Branch ${o.branch} has uncommitted changes in ${path}`);
    }
    try { this.git(o.repoPath, ["update-ref", `refs/heads/${o.branch}`, head, this.pushed || "0".repeat(40)]); }
    catch (error) { throw new RemoteCasError(error instanceof Error ? error.message : String(error)); }
    this.pushed = head;
    return head;
  }
  close(): void { this.channel?.close(); this.channel = null; }
}
