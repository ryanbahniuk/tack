import { hostname } from "node:os";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { loadConfig, runtimeHasPreActionGate } from "../config/load";
import { ensureStarterConfig } from "../config/ensure";
import { AgentSandboxSchema, DEFAULT_UNSANDBOXED_COMMANDS, type Model, type RuntimeKind, type TackConfig } from "../config/schema";
import { resolveSandboxPaths, pruneDescendants } from "../config/sandbox-paths";
import { claudeReadDenies } from "../config/claude-policy";
import { blockedTlsTrust } from "../config/tls-trust";
import { unreadablePathDirs } from "../config/path-access";
import { writeContextFile } from "../artifacts/store";
import { buildAgentContext, type AgentContextParts } from "../context/build";
import { prependPath, resolveNvmNodeBin } from "../agent/node-toolchain";
import { runAgentTask, stopTask, TASK_TIMEOUT_MS } from "../agent/task";
import { expandHome, LOGS_DIR, TACK_HOME } from "../paths";
import { selfCommand } from "../process/self";
import { resolveModelRuntime, runtimeBin, runtimeVersion, selectRuntime } from "../runtimes";
import { idKeys } from "../runtimes/pricing-sync";
import { freshAgentEnv } from "../runtimes/gateway";
import { worktreeGitPaths } from "../worktree/git-paths";
import { parkPrimary } from "../worktree/worktree";
import { cleanupAgentSession, isScratch, prepareAgentWorktree, prepareScratchDir, runGit } from "./agent-worktree";
import { localHello, serveAgentExec, type AgentExecDeps } from "./agent-exec";
import { ensureProjectByRepo } from "./materialize";
import { startAgentRelaySocket } from "./relay";

const ContextInputsSchema = z.object({
  sharedContext: z.string().optional(), review: z.boolean().optional(), prFix: z.boolean().optional(), bootConfigured: z.boolean().optional(),
  monitor: z.object({ context: z.string() }).optional(),
  persona: z.object({ name: z.string(), description: z.string() }).optional(),
  reviewedAgent: z.object({ id: z.string(), branch: z.string(), base: z.string() }).optional(),
  reviewedPr: z.object({ number: z.number().nullable(), url: z.string(), headBranch: z.string(), base: z.string() }).optional(),
});

export interface AgentExecRuntimeOptions {
  loadConfig?: () => Promise<TackConfig>;
  selectRuntime?: typeof selectRuntime;
  resolveModelRuntime?: typeof resolveModelRuntime;
  runtimeVersions?: Partial<Record<RuntimeKind, string>>;
  socketDir?: string;
  logDir?: string;
  worktreesDir?: string;
  ensureProject?: typeof ensureProjectByRepo;
}

export function createAgentExecDeps(options: AgentExecRuntimeOptions = {}): AgentExecDeps {
  const load = options.loadConfig ?? loadConfig;
  let sessionId = "", agentId = "", projectName = "";
  const pending = new Map<string, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  const deps: AgentExecDeps = {
    hello: async () => {
      const config = await load();
      const runtimes: Partial<Record<RuntimeKind, string>> = { ...options.runtimeVersions };
      if (!options.runtimeVersions) for (const kind of ["claude", "codex", "grok"] as const) {
        try { runtimes[kind] = runtimeVersion(runtimeBin(config, kind), kind); } catch {}
      }
      return localHello(hostname(), runtimes);
    },
    ensureProject: async project => { projectName = project.name; return (options.ensureProject ?? ensureProjectByRepo)(project); },
    prepare: async (repo, frame) => {
      sessionId = frame.sessionId; agentId = frame.agentId;
      if (frame.worktree.kind === "scratch") return prepareScratchDir(frame, options.worktreesDir);
      return prepareAgentWorktree(repo!, frame, { root: options.worktreesDir });
    },
    cleanup: async id => {
      const config = await load();
      try { cleanupAgentSession(config.projects.map(project => project.path), id, options.worktreesDir); }
      catch (error) { console.error(`Cleanup: ${(error as Error).message}`); }
    },
    rpcResult: frame => {
      const waiter = pending.get(frame.id);
      if (!waiter) return;
      pending.delete(frame.id);
      if (frame.ok) waiter.resolve(frame.result); else waiter.reject(new Error(frame.error ?? "Relay failed"));
    },
    run: async (frame, worktree, signal, emit) => {
      const config = await load();
      const contextInputs = ContextInputsSchema.parse(frame.contextInputs);
      const overlay = AgentSandboxSchema.parse(frame.sandboxOverlay);
      const own = config.agentSandbox;
      const union = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])];
      const merged = {
        readPaths: union(own?.readPaths, overlay.readPaths.map(expandHome)), writePaths: union(own?.writePaths, overlay.writePaths.map(expandHome)),
        allowedDomains: union(own?.allowedDomains, overlay.allowedDomains),
        unsandboxedCommands: union(own?.unsandboxedCommands ?? DEFAULT_UNSANDBOXED_COMMANDS, overlay.unsandboxedCommands),
        allowLocalBinding: !!(own?.allowLocalBinding || overlay.allowLocalBinding),
      };
      const resolvedSandbox = resolveSandboxPaths(merged);
      const human = resolvedSandbox.sandbox ?? merged;
      const gitPaths = worktreeGitPaths(worktree.worktreePath);
      const sandbox = {
        humanPaths: { readPaths: human.readPaths, writePaths: human.writePaths },
        readPaths: pruneDescendants([...human.readPaths, ...gitPaths.readPaths]),
        writePaths: pruneDescendants([...human.writePaths, ...gitPaths.writePaths]),
        allowedDomains: human.allowedDomains, unsandboxedCommands: human.unsandboxedCommands ?? [], allowLocalBinding: human.allowLocalBinding,
      };
      const node = resolveNvmNodeBin(worktree.worktreePath);
      const env = node ? { PATH: prependPath(process.env, node.bin).PATH } : undefined;
      const denies = frame.model.runtime === "claude" ? claudeReadDenies() : [];
      const scratch = isScratch(worktree);
      if (scratch && !contextInputs.monitor) throw new Error("A scratch run needs monitor context");
      if (scratch && (frame.posture.access !== "read" || frame.posture.network !== "none")) throw new Error("A scratch run must be read-only with no network");
      const contextFile = scratch ? writeContextFile(sessionId, `${agentId}.md`, contextInputs.monitor!.context) : buildAgentContext({ ...contextInputs, sessionId, agentId, projectName, runtime: frame.model.runtime, sandbox: human, gitPaths,
        unmatchedSandboxPatterns: resolvedSandbox.unmatched, tooBroadSandboxPatterns: resolvedSandbox.tooBroad, claudeReadDenies: denies,
        tlsTrustBlocked: frame.model.runtime === "claude" ? blockedTlsTrust(denies) : [],
        pathUnreadable: frame.model.runtime === "claude" ? unreadablePathDirs([...sandbox.readPaths, ...sandbox.writePaths], env ?? process.env) : undefined,
        nodeToolchain: node ?? undefined } satisfies AgentContextParts);
      const socketDir = options.socketDir ?? join(TACK_HOME, "run");
      mkdirSync(socketDir, { recursive: true, mode: 0o700 });
      chmodSync(socketDir, 0o700);
      const socketPath = join(socketDir, `${agentId}.sock`);
      const logPath = join(options.logDir ?? LOGS_DIR, sessionId, `${agentId}.log`);
      mkdirSync(join(options.logDir ?? LOGS_DIR, sessionId), { recursive: true });
      writeFileSync(logPath, "");
      const relay = await startAgentRelaySocket(socketPath, {
        fixer: contextInputs.prFix,
        monitor: scratch,
        forward: async request => {
          const id = crypto.randomUUID();
          return new Promise((resolve, reject) => {
            const cancel = () => { pending.delete(id); reject(new Error("Run stopped")); };
            if (signal.aborted) return cancel();
            signal.addEventListener("abort", cancel, { once: true });
            pending.set(id, { resolve: value => { signal.removeEventListener("abort", cancel); resolve(value); }, reject: error => { signal.removeEventListener("abort", cancel); reject(error); } });
            emit({ type: "rpc", id, method: request.method as "coord" | "gate", params: request });
          });
        },
        runTask: async args => {
          const parsed = z.object({ command: z.string() }).parse(args);
          const result = await runAgentTask(sessionId, agentId, parsed.command, { loadConfig: async () => config, logPath,
            box: { worktreePath: worktree.worktreePath, access: frame.posture.access, network: frame.posture.network, unsandboxedCommands: sandbox.unsandboxedCommands } });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      });
      let offset = 0, ok = false;
      const logDecoder = new TextDecoder();
      const flushLog = () => {
        if (!existsSync(logPath)) return;
        let buffer: Buffer;
        try { buffer = readFileSync(logPath); } catch { return; }
        while (offset < buffer.length) {
          const end = Math.min(offset + 64 * 1024, buffer.length);
          const chunk = logDecoder.decode(buffer.subarray(offset, end), { stream: true });
          if (chunk) emit({ type: "log", chunk });
          offset = end;
        }
      };
      const timer = setInterval(flushLog, 100);
      const stopBoxTask = () => { try { stopTask(agentId); } catch (error) { console.error(`Could not stop task: ${(error as Error).message}`); } };
      signal.addEventListener("abort", stopBoxTask, { once: true });
      try {
        if (signal.aborted) throw new Error("Run cancelled");
        const model: Model = frame.model.gateway ? { ...frame.model, launcher: { bin: config.gateways?.openrouter?.[frame.model.runtime as "claude" | "codex"]?.bin ?? "ori", args: config.gateways?.openrouter?.[frame.model.runtime as "claude" | "codex"]?.args ?? [frame.model.runtime] } } : frame.model;
        const runtime = (options.selectRuntime ?? selectRuntime)(model.runtime), bin = (options.resolveModelRuntime ?? resolveModelRuntime)(config, model).bin;
        const coordination = selfCommand(["__agent-relay", socketPath]);
        emit({ type: "phase", label: `starting ${model.runtime}` });
        for await (const event of runtime.run({ prompt: frame.prompt, cwd: worktree.worktreePath, baseEnv: freshAgentEnv(), ...(env ? { env } : {}), model, bin,
          routedPricing: id => {
            const entries = Object.entries(frame.pricing);
            return entries.find(([key]) => key.toLowerCase() === id.toLowerCase())?.[1]
              ?? entries.find(([key]) => idKeys(key).at(-1) === idKeys(id).at(-1))?.[1];
          }, sessionRef: frame.sessionRef, resume: frame.resume, fork: frame.fork, contextFile, agentSandbox: true,
          ...(frame.posture.access === "write" && runtimeHasPreActionGate(model.runtime) ? { gateCheck: selfCommand(["__gate-relay", socketPath]) } : {}),
          mcpServers: [{ name: "tack", command: coordination.command, args: coordination.args, toolTimeoutSec: TASK_TIMEOUT_MS / 1000 + 60 }], logPath,
          ...(frame.posture.access === "read" ? { readOnly: true, disallowShell: true } : { sandbox: { ...sandbox, ...(frame.posture.network === "none" ? { allowedDomains: [], allowLocalBinding: false, unsandboxedCommands: [] } : {}) } }), signal })) {
          if (event.type === "done") ok = event.ok;
          emit({ type: "event", event });
        }
      } catch (error) { emit({ type: "event", event: { type: "error", message: error instanceof Error ? error.message : String(error) } }); }
      finally {
        clearInterval(timer); signal.removeEventListener("abort", stopBoxTask);
        stopBoxTask();
        flushLog();
        const lastLog = logDecoder.decode(); if (lastLog) emit({ type: "log", chunk: lastLog });
        for (const [id, waiter] of pending) { pending.delete(id); waiter.reject(new Error("Run ended")); }
        try { await relay.close(); } finally { if (!scratch) parkPrimary(worktree.worktreePath, worktree.branch, agentId); }
      }
      if (scratch) return { ok, headSha: "" };
      const headSha = runGit(worktree.worktreePath, ["rev-parse", "HEAD"]);
      runGit(worktree.worktreePath, ["checkout", "--detach", headSha]);
      return { ok, headSha };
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
