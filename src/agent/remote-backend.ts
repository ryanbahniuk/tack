import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { HostConfig } from "../config/schema";
import { remoteShellWord, SSH_OPTIONS } from "../remote/client";
import { decodeOutputFrame, encodeFrame, FrameDecoder, type AgentExecInput, type AgentExecOutput } from "../remote/frames";
import { incompatibility, REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../remote/protocol";
import { COORDINATION_RELAY_TOOLS, MONITOR_RELAY_TOOLS } from "../remote/relay";
import { callCoordinationTool, callMonitorTool } from "../mcp/coordination-server";
import { gateCheck } from "../gate/check";
import type { AgentEvent } from "../runtimes";

export interface RemoteTransport<I = AgentExecInput, O = AgentExecOutput> {
  send(frame: I): void;
  next(): Promise<O | null>;
  close(): void;
}

export function agentExecSshArgs(host: HostConfig, subcommand = "__agent-exec"): string[] {
  const env = host.remoteTackHome ? `env TACK_HOME=${remoteShellWord(host.remoteTackHome)} ` : "";
  return [...SSH_OPTIONS, "--", host.ssh, `${env}${remoteShellWord(host.remoteTackBin ?? "tack")} ${subcommand}`];
}

export interface SshAgentTransportOptions {
  onStderr?: (line: string) => void;
  spawn?: typeof spawn;
}

export function sshAgentTransport(host: HostConfig, options: SshAgentTransportOptions = {}): RemoteTransport {
  return sshFrameTransport<AgentExecInput, AgentExecOutput>(host, "__agent-exec", decodeOutputFrame, options);
}

export function sshFrameTransport<I extends Parameters<typeof encodeFrame>[0], O>(host: HostConfig, subcommand: string, decode: (line: string) => O, options: SshAgentTransportOptions = {}): RemoteTransport<I, O> {
  const onStderr = options.onStderr ?? ((line: string) => console.warn(`ssh ${host.name}: ${line}`));
  const child = (options.spawn ?? spawn)("ssh", agentExecSshArgs(host, subcommand), { stdio: ["pipe", "pipe", "pipe"], env: process.env });
  const decoder = new FrameDecoder(decode);
  const queue: O[] = [];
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

export interface RemoteBackendOptions {
  host: HostConfig;
  sessionId: string;
  agentId: string;
  repoPath: string;
  branch: string;
  pushBranch?: string;
  project?: Extract<AgentExecInput, { type: "ensure_project" }>["project"];
  worktree: Extract<AgentExecInput, { type: "prepare" }>["worktree"];
  run: Extract<AgentExecInput, { type: "run" }>;
  logPath: string;
  signal?: AbortSignal;
  transport?: (host: HostConfig) => RemoteTransport;
  git?: GitRunner;
  url?: RemoteUrl;
  onPhase?: (label: string) => void;
  onPrepared?: (value: Extract<AgentExecOutput, { type: "prepared" }>) => void;
}

export class RemoteBackend {
  private channel: RemoteTransport | null = null;
  private boxRepo = "";
  private pushed = "";
  private readonly git: GitRunner;
  private readonly url: RemoteUrl;
  private stage = "connect";
  constructor(readonly options: RemoteBackendOptions) { this.git = options.git ?? remoteGit; this.url = options.url ?? remoteRepoUrl; }
  private async expect(type: AgentExecOutput["type"]): Promise<AgentExecOutput> {
    const frame = await this.channel!.next();
    if (!frame) throw new Error("remote channel closed");
    if (frame.type === "error") throw new Error(frame.message);
    if (frame.type !== type) throw new Error(`expected ${type}, received ${frame.type}`);
    return frame;
  }
  async prepare(): Promise<void> {
    const o = this.options;
    try {
      this.channel = (o.transport ?? sshAgentTransport)(o.host);
      this.channel.send({ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION });
      this.stage = "hello";
      const hello = await this.expect("hello") as Extract<AgentExecOutput, { type: "hello" }>;
      const mismatch = incompatibility(hello);
      if (mismatch) throw new Error(mismatch);
      if (!hello.runtimes[o.run.model.runtime]) throw new Error(`runtime ${o.run.model.runtime} is unavailable`);
      if (o.worktree.kind !== "scratch") {
        this.stage = "ensure_project";
        this.channel.send({ type: "ensure_project", project: o.project! });
        this.boxRepo = (await this.expect("project") as Extract<AgentExecOutput, { type: "project" }>).repoPath;
        this.stage = "push";
        try { this.pushed = this.git(o.repoPath, ["rev-parse", "--verify", `refs/heads/${o.branch}`]); } catch { this.pushed = ""; }
        const pushBranch = o.pushBranch ?? o.branch;
        let pushHead = this.pushed;
        if (pushBranch !== o.branch) {
          try { pushHead = this.git(o.repoPath, ["rev-parse", "--verify", `refs/heads/${pushBranch}`]); } catch { pushHead = ""; }
        }
        if (pushHead) this.git(o.repoPath, ["push", this.url(o.host, this.boxRepo), `+refs/heads/${pushBranch}:refs/heads/tack/${o.sessionId}/${o.agentId}`]);
      }
      this.stage = "prepare";
      this.channel.send({ type: "prepare", sessionId: o.sessionId, agentId: o.agentId, worktree: o.worktree });
      const prepared = await this.expect("prepared") as Extract<AgentExecOutput, { type: "prepared" }>;
      o.onPrepared?.(prepared);
    } catch (error) { this.close(); throw new RemoteStageError(this.stage, error instanceof Error ? error.message : String(error)); }
  }
  sync(): string {
    const o = this.options, remoteRef = `refs/tack-remote/${o.sessionId}/${o.agentId}`;
    this.git(o.repoPath, ["fetch", this.url(o.host, this.boxRepo), `+refs/heads/tack/${o.sessionId}/${o.agentId}:${remoteRef}`]);
    const head = this.git(o.repoPath, ["rev-parse", remoteRef]);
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
  async *run(): AsyncGenerator<AgentEvent> {
    const o = this.options, channel = this.channel!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => { try { channel.send({ type: "cancel" }); } catch {} timer = setTimeout(() => channel.close(), 30_000); };
    o.signal?.addEventListener("abort", cancel, { once: true });
    try {
      channel.send(o.run);
      if (o.signal?.aborted) cancel();
      for (;;) {
        let frame: AgentExecOutput | null;
        try { frame = await channel.next(); }
        catch (error) { throw new RemoteStageError("run", `remote channel closed: ${error instanceof Error ? error.message : String(error)}`); }
        if (!frame) throw new RemoteStageError("run", "remote channel closed before finished");
        if (frame.type === "finished") return;
        if (frame.type === "error") throw new RemoteStageError(frame.stage, frame.message);
        if (frame.type === "event") yield frame.event as AgentEvent;
        else if (frame.type === "phase") o.onPhase?.(frame.label);
        else if (frame.type === "log") { mkdirSync(dirname(o.logPath), { recursive: true }); appendFileSync(o.logPath, frame.chunk); }
        else if (frame.type === "rpc") {
          try {
            const params = frame.params as { tool?: unknown; args?: unknown; raw?: unknown };
            let result: unknown;
            if (frame.method === "coord") {
              const allowed = o.worktree.kind === "scratch" ? MONITOR_RELAY_TOOLS : COORDINATION_RELAY_TOOLS;
              if (typeof params?.tool !== "string" || !allowed.has(params.tool)) throw new Error("Coordination tool is not allowed");
              result = await (o.worktree.kind === "scratch" ? callMonitorTool : callCoordinationTool)(o.sessionId, o.agentId, params.tool, params.args);
            } else {
              if (typeof params?.raw !== "string") throw new Error("Invalid gate request");
              result = gateCheck(params.raw, o.sessionId, o.agentId);
            }
            channel.send({ type: "rpc_result", id: frame.id, ok: true, result });
          } catch (error) { channel.send({ type: "rpc_result", id: frame.id, ok: false, error: error instanceof Error ? error.message : String(error) }); }
        }
      }
    } finally { if (timer) clearTimeout(timer); o.signal?.removeEventListener("abort", cancel); }
  }
  close(): void { this.channel?.close(); this.channel = null; }
}
