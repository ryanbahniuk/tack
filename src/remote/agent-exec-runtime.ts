import { hostname } from "node:os";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { loadConfig } from "../config/load";
import { ensureStarterConfig } from "../config/ensure";
import type { RuntimeKind, TackConfig } from "../config/schema";
import { TACK_HOME, WORKTREES_DIR } from "../paths";
import { isAlive, selfInvocation } from "../process/self";
import { runtimeBin, runtimeVersion } from "../runtimes";
import { cleanupAgentSession, prepareAgentWorktree } from "./agent-worktree";
import { localHello, serveAgentExec, type AgentExecDeps, type InboxFrame } from "./agent-exec";
import { ensureProjectByRepo } from "./materialize";
import { JournalTail } from "./journal-tail";
import { readJournal, RunJournal, runJournalDir } from "./journal";
import { decideBoxFlag } from "./flag-store";
import type { AgentExecOutput, RunState } from "./frames";
import { applyFeed, startBoxMonitor } from "./box-monitor";

export interface AgentExecRuntimeOptions {
  loadConfig?: () => Promise<TackConfig>;
  runtimeVersions?: Partial<Record<RuntimeKind, string>>;
  home?: string;
  worktreesDir?: string;
  ensureProject?: typeof ensureProjectByRepo;
  /** Starts the detached runner; tests replace it so no process is spawned. */
  startRunner?: (specPath: string, runDir: string) => number | undefined;
  startMonitor?: (specPath: string, runDir: string) => number | undefined;
  alive?: (pid: number | null | undefined) => boolean;
  pollMs?: number;
}

const STARTING_GRACE_MS = 60_000;

interface RunStatus { status?: string; pid?: number | null }

function readStatus(dir: string): RunStatus | null {
  try { return JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as RunStatus; } catch { return null; }
}

/** What the box knows about a run: finished, running, lost (its runner died unfinished) or missing. */
export function runState(dir: string, alive: (pid: number | null | undefined) => boolean = isAlive): RunState {
  if (!existsSync(join(dir, "spec.json"))) return "missing";
  try { if (readJournal(dir).some(frame => frame.type === "finished")) return "finished"; } catch { return "lost"; }
  const status = readStatus(dir);
  if (!status) return Date.now() - statSync(join(dir, "spec.json")).mtimeMs < STARTING_GRACE_MS ? "running" : "lost";
  if (status.status === "finished") return "finished";
  return alive(status.pid) ? "running" : "lost";
}

export function writeInbox(dir: string, message: InboxFrame): void {
  const inbox = join(dir, "inbox");
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  const name = `${String(Date.now()).padStart(15, "0")}-${randomUUID().slice(0, 8)}`;
  const temporary = join(inbox, `${name}.tmp`);
  writeFileSync(temporary, JSON.stringify(message), { mode: 0o600 });
  renameSync(temporary, join(inbox, `${name}.json`));
}

function spawnDetached(args: string[], logPath: string): number | undefined {
  const fd = openSync(logPath, "a");
  const { command, args: base } = selfInvocation();
  try {
    const child = spawn(command, [...base, ...args], { detached: true, stdio: ["ignore", fd, fd], env: process.env });
    child.on("error", () => {});
    child.unref();
    return child.pid;
  } finally { closeSync(fd); }
}

export function createAgentExecDeps(options: AgentExecRuntimeOptions = {}): AgentExecDeps {
  const load = options.loadConfig ?? loadConfig;
  const home = options.home ?? TACK_HOME;
  const alive = options.alive ?? isAlive;
  const startRunner = options.startRunner ?? ((specPath, dir) => spawnDetached(["__run-agent", "--spec", specPath], join(dir, "runner.log")));
  const startMonitor = options.startMonitor ?? ((specPath, dir) => spawnDetached(["__monitor", "--spec", specPath], join(dir, "runner.log")));
  const deps: AgentExecDeps = {
    hello: async () => {
      const config = await load();
      const runtimes: Partial<Record<RuntimeKind, string>> = { ...options.runtimeVersions };
      if (!options.runtimeVersions) for (const kind of ["claude", "codex", "grok"] as const) {
        try { runtimes[kind] = runtimeVersion(runtimeBin(config, kind), kind); } catch {}
      }
      return localHello(hostname(), runtimes);
    },
    ensureProject: async project => (options.ensureProject ?? ensureProjectByRepo)(project),
    prepare: async (repo, frame) => prepareAgentWorktree(repo, frame, { root: options.worktreesDir }),
    dispatch: async (frame, repo) => {
      const dir = runJournalDir(frame.spec.sessionId, frame.spec.agentId, home);
      const state = runState(dir, alive);
      if (state === "running") return state;
      rmSync(dir, { recursive: true, force: true });
      const journal = new RunJournal(dir);
      const specPath = journal.writeSpec({ ...frame.spec, repoPath: repo });
      startRunner(specPath, dir);
      return "running";
    },
    attach: async (frame, emit, signal) => {
      const dir = runJournalDir(frame.sessionId, frame.agentId, home);
      const tail = new JournalTail(dir, frame.afterSeq);
      const initial = runState(dir, alive);
      emit({ type: "attached", state: initial, lastSeq: frame.afterSeq });
      if (initial === "missing") return;
      const pause = () => new Promise<void>(resolve => { const timer = setTimeout(resolve, options.pollMs ?? 200); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); });
      for (;;) {
        const frames = tail.read();
        for (const frame of frames) emit(frame as unknown as AgentExecOutput);
        if (frames.some(frame => frame.type === "finished")) { emit({ type: "attach_end" }); return; }
        if (signal.aborted) return;
        if (!frames.length && runState(dir, alive) === "lost") {
          for (const frame of tail.read()) emit(frame as unknown as AgentExecOutput);
          emit({ type: "attach_end" });
          return;
        }
        await pause();
      }
    },
    inbox: (frame: InboxFrame) => {
      if (frame.type === "flag_decision") decideBoxFlag(frame.sessionId, frame.flagId, frame.decision, home);
      const dir = runJournalDir(frame.sessionId, frame.agentId, home);
      if (existsSync(join(dir, "spec.json"))) writeInbox(dir, frame);
    },
    monitorStart: async frame => startBoxMonitor(frame, { home, alive, start: startMonitor }),
    feed: frame => applyFeed(frame, home),
    cleanup: async id => {
      const config = await load();
      try { cleanupAgentSession(config.projects.map(project => project.path), id, options.worktreesDir ?? WORKTREES_DIR); }
      catch (error) { console.error(`Cleanup: ${(error as Error).message}`); }
      const runs = join(home, "runs", id);
      if (existsSync(runs)) {
        for (const agent of readdirSync(runs)) {
          const pid = readStatus(join(runs, agent))?.pid;
          if (pid && alive(pid)) try { process.kill(pid, "SIGTERM"); } catch {}
        }
      }
      rmSync(runs, { recursive: true, force: true });
    },
  };
  return deps;
}

export async function runAgentExec(): Promise<void> {
  const originalLog = console.log;
  console.log = (...args: unknown[]) => console.error(...args);
  const controller = new AbortController();
  let outputClosed = false;
  const stop = () => { controller.abort(); process.stdin.destroy(); };
  const outputError = () => { outputClosed = true; stop(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.stdout.on("error", outputError);
  try {
    ensureStarterConfig();
    await serveAgentExec(Bun.stdin.stream(), data => {
      if (outputClosed) return;
      try { process.stdout.write(data); } catch { outputError(); }
    }, createAgentExecDeps(), controller.signal);
  } finally {
    process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop);
    process.stdout.removeListener("error", outputError); console.log = originalLog;
  }
}
