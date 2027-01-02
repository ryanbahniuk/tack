import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { remoteRepoUrl, sshFrameTransport, type RemoteTransport, type RemoteUrl } from "../agent/remote-backend";
import { loadConfig } from "../config/load";
import type { HostConfig, Project, TackConfig } from "../config/schema";
import { updateState } from "../dashboard/state";
import { listRemoteHosts, saveRemoteHost } from "../db";
import { CONFIG_PATH } from "../paths";
import { decodeDutyOutput, type DutyInput, type DutyOutput } from "../remote/frames";
import { incompatibility, REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../remote/protocol";
import { recordSessionEvent } from "../session/events";
import { networkGitEnvAsync } from "../worktree/git-env";
import { ensureSignedCommits } from "../worktree/worktree";
import { pushBranch } from "./git-push";

export type GhResult = { code: number; stdout: string; stderr: string };
export type DutyTransport = RemoteTransport<DutyInput, DutyOutput>;
export type ExecProject = Pick<Project, "name" | "path" | "description"> & { repo?: string };
export type AsyncGit = (cwd: string, args: string[]) => Promise<string>;

export interface GithubExecDeps {
  transport?: (host: HostConfig) => DutyTransport;
  git?: AsyncGit;
  url?: RemoteUrl;
  config?: () => Promise<TackConfig>;
  now?: () => number;
  requestTimeoutMs?: number;
  localGh?: (cwd: string, args: string[], stdin?: string) => Promise<GhResult>;
  localGhVersion?: () => boolean;
}

let deps: GithubExecDeps = {};
/** Swaps the executor's seams (tests) and drops any open box connection. */
export function configureGithubExec(next: GithubExecDeps = {}): void {
  for (const conn of connections.values()) conn.dispose();
  connections.clear();
  connecting.clear();
  configCache = null;
  ghLocalCache = null;
  lastWarning = null;
  deps = next;
}

const KNOWN_DOWN_MS = 60_000;
const HELLO_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10 * 60_000;

export function githubDutyHost(config: Pick<TackConfig, "hosts"> | undefined): HostConfig | undefined {
  const host = config?.hosts?.[0];
  return host?.duties?.github ? host : undefined;
}

export function watchDutyHost(config: Pick<TackConfig, "hosts"> | undefined): HostConfig | undefined {
  const host = config?.hosts?.[0];
  return host?.duties?.watch ? host : undefined;
}

/** The box could not be used at all: callers fall back to running locally. */
export class DutyUnavailable extends Error {}

class ConnectionLost extends Error {}

interface Pending { resolve: (frame: DutyOutput) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

class DutyConnection {
  dead = false;
  hello!: Extract<DutyOutput, { type: "hello" }>;
  private readonly pending = new Map<string, Pending>();
  private readonly projects = new Map<string, Promise<string>>();
  private helloWaiter: { resolve: (frame: Extract<DutyOutput, { type: "hello" }>) => void; reject: (error: Error) => void } | null = null;
  private seq = 0;
  constructor(readonly host: HostConfig, private readonly channel: DutyTransport) {}

  async open(): Promise<void> {
    void this.pump();
    const hello = new Promise<Extract<DutyOutput, { type: "hello" }>>((resolveHello, reject) => { this.helloWaiter = { resolve: resolveHello, reject }; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      this.channel.send({ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION });
      this.hello = await Promise.race([hello, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("devbox did not answer hello")), HELLO_TIMEOUT_MS); })]);
    } finally { if (timer) clearTimeout(timer); this.helloWaiter = null; }
    const mismatch = incompatibility(this.hello);
    if (mismatch) throw new Error(mismatch);
  }

  private async pump(): Promise<void> {
    try {
      for (;;) {
        const frame = await this.channel.next();
        if (!frame) break;
        if (frame.type === "hello") this.helloWaiter?.resolve(frame);
        else if (frame.type === "error" && !frame.id) this.helloWaiter?.reject(new Error(frame.message));
        else if ("id" in frame && frame.id) {
          const waiter = this.pending.get(frame.id);
          if (!waiter) continue;
          this.pending.delete(frame.id); clearTimeout(waiter.timer);
          if (frame.type === "error") waiter.reject(new Error(frame.message)); else waiter.resolve(frame);
        }
      }
      this.fail(new ConnectionLost("devbox connection closed"));
    } catch (error) { this.fail(new ConnectionLost(`devbox connection lost: ${error instanceof Error ? error.message : String(error)}`)); }
  }

  private fail(error: Error): void {
    this.dead = true;
    this.helloWaiter?.reject(error);
    for (const [id, waiter] of this.pending) { this.pending.delete(id); clearTimeout(waiter.timer); waiter.reject(error); }
    try { this.channel.close(); } catch { /* already gone */ }
  }

  dispose(): void { this.fail(new ConnectionLost("devbox connection closed")); }

  /** Sends a request. A send that fails means nothing reached the box (`sent` false). */
  request<T extends DutyOutput["type"]>(frame: (id: string) => DutyInput, type: T): { sent: boolean; result: Promise<Extract<DutyOutput, { type: T }>> } {
    const id = `${++this.seq}`;
    if (this.dead) return { sent: false, result: Promise.reject(new ConnectionLost("devbox connection closed")) };
    const result = new Promise<DutyOutput>((resolveFrame, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new ConnectionLost("devbox request timed out")); }, deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolveFrame, reject, timer });
    });
    try { this.channel.send(frame(id)); }
    catch (error) {
      const waiter = this.pending.get(id);
      if (waiter) { this.pending.delete(id); clearTimeout(waiter.timer); }
      this.dead = true;
      void result.catch(() => {});
      return { sent: false, result: Promise.reject(new ConnectionLost(error instanceof Error ? error.message : String(error))) };
    }
    return { sent: true, result: result.then(reply => {
      if (reply.type !== type) throw new Error(`expected ${type}, received ${reply.type}`);
      return reply as Extract<DutyOutput, { type: T }>;
    }) };
  }

  ensure(project: ExecProject): Promise<string> {
    let repo = this.projects.get(project.name);
    if (!repo) {
      const { sent, result } = this.request(id => ({ type: "ensure_project", id, project: { name: project.name, repo: project.repo!, description: project.description } }), "project");
      repo = result.then(frame => frame.repoPath).catch(error => { this.projects.delete(project.name); throw sent ? error : new ConnectionLost(error.message); });
      this.projects.set(project.name, repo);
    }
    return repo;
  }
}

const connections = new Map<string, DutyConnection>();
const connecting = new Map<string, Promise<DutyConnection>>();

function knownDown(host: HostConfig): string | null {
  const down = listRemoteHosts().find(h => h.name === host.name && h.status === "unreachable" && (deps.now?.() ?? Date.now()) - Date.parse(h.updated_at) < KNOWN_DOWN_MS);
  return down ? down.sync_error ?? "host recently unreachable" : null;
}

const defaultTransport = (host: HostConfig): DutyTransport => sshFrameTransport<DutyInput, DutyOutput>(host, "__duty-exec", decodeDutyOutput, { onStderr: () => {} });

async function acquire(host: HostConfig): Promise<DutyConnection> {
  const live = connections.get(host.name);
  if (live && !live.dead) return live;
  connections.delete(host.name);
  const pending = connecting.get(host.name);
  if (pending) return pending;
  const down = knownDown(host);
  if (down) throw new DutyUnavailable(down);
  const attempt = (async () => {
    let conn: DutyConnection | undefined;
    try {
      conn = new DutyConnection(host, (deps.transport ?? defaultTransport)(host));
      await conn.open();
    } catch (error) {
      conn?.dispose();
      const message = error instanceof Error ? error.message : String(error);
      saveRemoteHost({ name: host.name, status: "unreachable", error: message, info: null, seenAt: null });
      throw new DutyUnavailable(message);
    }
    saveRemoteHost({ name: host.name, status: "ok", error: null, info: null, seenAt: new Date().toISOString() });
    connections.set(host.name, conn);
    clearWarning();
    return conn;
  })().finally(() => { connecting.delete(host.name); });
  connecting.set(host.name, attempt);
  return attempt;
}

let lastWarning: { text: string; at: number } | null = null;

function warnFallback(host: HostConfig, reason: string, sessionId?: string): void {
  const text = `GitHub duties fell back to this machine: devbox ${host.name} unavailable (${reason})`;
  const now = deps.now?.() ?? Date.now();
  if (!lastWarning || lastWarning.text !== text || now - lastWarning.at > KNOWN_DOWN_MS) {
    lastWarning = { text, at: now };
    try { updateState({ githubHostWarning: text }); } catch { /* the dashboard state is best effort */ }
  }
  if (sessionId) recordSessionEvent({ sessionId, source: "ops", type: "status", summary: text, body: { host: host.name, reason } });
}

function clearWarning(): void {
  if (!lastWarning) return;
  lastWarning = null;
  try { updateState({ githubHostWarning: undefined }); } catch { /* best effort */ }
}

async function localGh(cwd: string, args: string[], stdin?: string): Promise<GhResult> {
  if (deps.localGh) return deps.localGh(cwd, args, stdin);
  const proc = Bun.spawn(["gh", ...args], { cwd, env: process.env, stdin: stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (stdin !== undefined) { proc.stdin!.write(stdin); proc.stdin!.end(); }
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

export interface RunGhOptions { stdin?: string; cwd?: string; sessionId?: string }

/** Runs `gh` on the devbox when `hosts[0].duties.github` is set and reachable, otherwise here. A non-zero exit is returned as-is, never retried locally. */
export async function runGh(config: Pick<TackConfig, "hosts"> | undefined, project: ExecProject, args: string[], opts: RunGhOptions = {}): Promise<GhResult> {
  const host = githubDutyHost(config);
  if (!host || !project.repo) return localGh(opts.cwd ?? project.path, args, opts.stdin);
  for (let attempt = 0; attempt < 2; attempt++) {
    let conn: DutyConnection, repo: string;
    try { conn = await acquire(host); repo = await conn.ensure(project); }
    catch (error) {
      if (attempt === 0 && error instanceof ConnectionLost) continue;
      warnFallback(host, error instanceof Error ? error.message : String(error), opts.sessionId);
      return localGh(opts.cwd ?? project.path, args, opts.stdin);
    }
    void repo;
    const { sent, result } = conn.request(id => ({ type: "gh", id, project: project.name, args, ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) }), "gh_result");
    try {
      const reply = await result;
      return { code: reply.code, stdout: reply.stdout, stderr: reply.stderr };
    } catch (error) {
      if (!sent && attempt === 0) continue;
      if (!sent) { warnFallback(host, error instanceof Error ? error.message : String(error), opts.sessionId); return localGh(opts.cwd ?? project.path, args, opts.stdin); }
      return { code: 1, stdout: "", stderr: `gh on devbox ${host.name} failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return localGh(opts.cwd ?? project.path, args, opts.stdin);
}

let ghLocalCache: boolean | null = null;
function ghAvailableLocally(): boolean {
  if (ghLocalCache === null) ghLocalCache = deps.localGhVersion ? deps.localGhVersion() : spawnSync("gh", ["--version"], { encoding: "utf8" }).status === 0;
  return ghLocalCache;
}

/** `gh` presence is checked where gh will run. */
export async function ghAvailableFor(config: Pick<TackConfig, "hosts"> | undefined): Promise<boolean> {
  const host = githubDutyHost(config);
  if (host) {
    try { return (await acquire(host)).hello.gh; }
    catch (error) { warnFallback(host, error instanceof Error ? error.message : String(error)); }
  }
  return ghAvailableLocally();
}

let configCache: { mtime: number; config: TackConfig | null } | null = null;
async function currentConfig(): Promise<TackConfig | null> {
  try {
    if (deps.config) return await deps.config();
    if (!existsSync(CONFIG_PATH)) return null;
    const mtime = statSync(CONFIG_PATH).mtimeMs;
    if (configCache?.mtime === mtime) return configCache.config;
    const config = await loadConfig().catch(() => null);
    configCache = { mtime, config };
    return config;
  } catch { return null; }
}

/** For call sites that only know a repo path: resolves the project it belongs to. Any other path runs locally. */
export async function runGhAt(cwd: string, args: string[], opts: { stdin?: string; sessionId?: string } = {}): Promise<GhResult> {
  const config = await currentConfig();
  if (githubDutyHost(config ?? undefined)) {
    const path = resolve(cwd);
    const project = config!.projects.find(p => resolve(p.path) === path);
    if (project) return runGh(config!, project, args, { ...opts, cwd });
  }
  return localGh(cwd, args, opts.stdin);
}

export async function ghAvailableAt(config?: Pick<TackConfig, "hosts">): Promise<boolean> {
  return ghAvailableFor(config ?? await currentConfig() ?? undefined);
}

const defaultGit: AsyncGit = (cwd, args) => new Promise((resolveGit, reject) => {
  const child = spawn("git", args, { cwd, env: { ...process.env, GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ClearAllForwardings=yes" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", d => { out += d; }); child.stderr.on("data", d => { err += d; });
  child.on("error", reject);
  child.on("close", code => code === 0 ? resolveGit(out.trim()) : reject(new Error(err.trim() || `git ${args[0]} failed`)));
});

export interface PushToPrInput {
  config: Pick<TackConfig, "hosts"> | undefined;
  project: ExecProject;
  /** Checkout (project or agent worktree) holding `localRef`. */
  repoPath: string;
  /** Local branch whose tip is pushed. */
  localRef: string;
  remoteBranch: string;
  /** Re-sign unsigned unpushed commits first. Defaults to true. */
  sign?: boolean;
  /** What the local push pushes (e.g. `HEAD`); defaults to `localRef`. */
  localPushRef?: string;
  sessionId?: string;
  /** Unique per push; names the staging ref on the box. */
  id?: string;
  /** The agent ran on the box, so its branch `tack/<session>/<agent>` may already be there. */
  remoteAgent?: { sessionId: string; agentId: string };
}

export type PushToPrResult =
  | { ok: true; pushedSha: string | null; where: "box" | "local" }
  | { ok: false; where: "box" | "local"; error: string; signingError?: string; casMiss?: boolean };

async function pushLocally(input: PushToPrInput, git: AsyncGit): Promise<PushToPrResult> {
  if (input.sign !== false) {
    const signing = await ensureSignedCommits(input.repoPath, input.localRef);
    if (signing.status === "error") return { ok: false, where: "local", error: signing.error, signingError: `re-signing ${signing.unsigned} unsigned commit(s) failed: ${signing.error}` };
  }
  const push = await pushBranch(input.repoPath, input.localPushRef ?? input.localRef, input.remoteBranch);
  if (!push.ok) return { ok: false, where: "local", error: push.error };
  return { ok: true, where: "local", pushedSha: await git(input.repoPath, ["rev-parse", "--verify", `refs/heads/${input.localRef}`]).catch(() => null) };
}

/**
 * Pushes a PR branch — signing on the devbox when duties.github is set, then a
 * non-force push from there — and CASes the laptop branch to the signed tip so it
 * matches GitHub. Falls back to the local sign-and-push when the box is unusable.
 */
export async function pushToPr(input: PushToPrInput): Promise<PushToPrResult> {
  const git = deps.git ?? defaultGit;
  const host = githubDutyHost(input.config);
  if (!host || !input.project.repo) return pushLocally(input, git);
  const sign = input.sign !== false;
  const branch = input.localRef.replace(/^refs\/heads\//, "");
  const fallback = (reason: string): Promise<PushToPrResult> => { warnFallback(host, reason, input.sessionId); return pushLocally(input, git); };
  let localSha: string;
  try { localSha = await git(input.repoPath, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]); }
  catch (error) { return { ok: false, where: "box", error: error instanceof Error ? error.message : String(error) }; }

  let conn: DutyConnection, boxRepo: string;
  try { conn = await acquire(host); boxRepo = await conn.ensure(input.project); }
  catch (error) { return fallback(error instanceof Error ? error.message : String(error)); }

  const send = (ref: string) => {
    const { sent, result } = conn.request(id => ({ type: "push", id, project: input.project.name, ref, expectSha: localSha, remoteBranch: input.remoteBranch, sign }), "push_result");
    return result.then(reply => ({ reply, lost: null as string | null }), (error: Error) => ({ reply: null, lost: sent ? error.message : `unsent:${error.message}` }));
  };
  let ref = "";
  let outcome: Awaited<ReturnType<typeof send>> | undefined;
  const direct = input.remoteAgent ? `refs/heads/tack/${input.remoteAgent.sessionId}/${input.remoteAgent.agentId}` : null;
  if (direct) {
    outcome = await send(direct);
    ref = direct;
    if (outcome.reply?.refusal) outcome = undefined;
  }
  if (!outcome) {
    ref = `refs/tack-push/${input.sessionId ?? input.remoteAgent?.sessionId ?? "none"}/${input.id ?? crypto.randomUUID().slice(0, 12)}`;
    try { await git(input.repoPath, ["push", (deps.url ?? remoteRepoUrl)(host, boxRepo), `+refs/heads/${branch}:${ref}`]); }
    catch (error) { return fallback(`could not send ${branch} to the devbox: ${error instanceof Error ? error.message : String(error)}`); }
    outcome = await send(ref);
  }
  if (outcome.lost) {
    if (outcome.lost.startsWith("unsent:")) return fallback(outcome.lost.slice(7));
    return { ok: false, where: "box", error: `devbox connection lost during push: ${outcome.lost}` };
  }
  const reply = outcome.reply!;
  if (reply.signingError) return { ok: false, where: "box", error: reply.signingError, signingError: reply.signingError };
  if (!reply.ok || !reply.pushedSha) return { ok: false, where: "box", error: reply.error ?? "push failed on the devbox" };
  const pushedSha = reply.pushedSha;
  if (pushedSha !== localSha) {
    const staging = `refs/tack-remote/pr-push/${input.id ?? ref.split("/").pop()}`;
    try {
      await git(input.repoPath, ["fetch", (deps.url ?? remoteRepoUrl)(host, boxRepo), `+${ref}:${staging}`]);
      const fetched = await git(input.repoPath, ["rev-parse", "--verify", staging]);
      if (fetched !== pushedSha) throw new Error(`fetched ${fetched.slice(0, 12)}, expected ${pushedSha.slice(0, 12)}`);
    } catch (error) {
      return { ok: false, where: "box", error: `pushed ${pushedSha.slice(0, 12)} but could not fetch it back: ${error instanceof Error ? error.message : String(error)}`, casMiss: true };
    }
    try { await git(input.repoPath, ["update-ref", `refs/heads/${branch}`, pushedSha, localSha]); }
    catch (error) { return { ok: false, where: "box", error: `pushed ${pushedSha.slice(0, 12)} but ${branch} moved locally; not overwriting it: ${error instanceof Error ? error.message : String(error)}`, casMiss: true }; }
    finally { await git(input.repoPath, ["update-ref", "-d", staging]).catch(() => {}); }
  }
  return { ok: true, where: "box", pushedSha };
}

export type WatchAckFrame = Extract<DutyOutput, { type: "watch_ack" }>;

/** Sends a `watch_session` over the shared box connection. Throws `DutyUnavailable` when the box can't be reached, and a plain error for anything after it was reached. */
export async function sendWatchSession(host: HostConfig, frame: (id: string) => Extract<DutyInput, { type: "watch_session" }>): Promise<WatchAckFrame> {
  const conn = await acquire(host);
  if (!conn.hello.watch) throw new Error(`devbox ${host.name} does not support session handoff`);
  const { result } = conn.request(frame, "watch_ack");
  try { return await result; }
  catch (error) { throw new Error(`handoff to devbox ${host.name} failed: ${error instanceof Error ? error.message : String(error)}`); }
}
