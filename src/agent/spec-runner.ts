import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { loadConfig, runtimeHasPreActionGate } from "../config/load";
import { AgentSandboxSchema, DEFAULT_UNSANDBOXED_COMMANDS, type Model, type TackConfig } from "../config/schema";
import { resolveSandboxPaths, pruneDescendants } from "../config/sandbox-paths";
import { claudeReadDenies } from "../config/claude-policy";
import { blockedTlsTrust } from "../config/tls-trust";
import { unreadablePathDirs } from "../config/path-access";
import { buildAgentContext, type AgentContextParts } from "../context/build";
import { expandHome, LOGS_DIR, TACK_HOME } from "../paths";
import { selfCommand } from "../process/self";
import { resolveModelRuntime, selectRuntime, type AgentEvent } from "../runtimes";
import { idKeys } from "../runtimes/pricing-sync";
import { freshAgentEnv } from "../runtimes/gateway";
import { worktreeGitPaths } from "../worktree/git-paths";
import { parkPrimary } from "../worktree/worktree";
import { RunJournal } from "../remote/journal";
import { RunSpecSchema, type RunSpec } from "../remote/run-spec";
import { BoxCoordination } from "../remote/box-coordination";
import { boxGateCheck, decideBoxFlag } from "../remote/flag-store";
import { startAgentRelaySocket } from "../remote/relay";
import { runGit } from "../remote/agent-worktree";
import { prependPath, resolveNvmNodeBin } from "./node-toolchain";
import { runAgentTask, stopTask, TASK_TIMEOUT_MS } from "./task";
import { defaultLifecycleDeps, runBuilderLifecycle, type LifecycleDeps } from "./pr-lifecycle";
import { defaultPostFixActDeps, postFixAct, type PostFixActDeps } from "../prwatch/post-fix";
import { isTransientError, MAX_TRANSIENT_RETRIES } from "./transient";

export const INBOX_POLL_MS = 500;

export interface SpecRunnerDeps {
  loadConfig: () => Promise<TackConfig>;
  selectRuntime: typeof selectRuntime;
  resolveModelRuntime: typeof resolveModelRuntime;
  lifecycle: LifecycleDeps;
  postFix: PostFixActDeps;
  sleep: (ms: number) => Promise<void>;
  home: string;
  logDir: string;
  socketDir?: string;
  inboxPollMs: number;
  signal?: AbortSignal;
}

export function defaultSpecRunnerDeps(): SpecRunnerDeps {
  return {
    loadConfig, selectRuntime, resolveModelRuntime, lifecycle: defaultLifecycleDeps, postFix: defaultPostFixActDeps,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), home: TACK_HOME, logDir: LOGS_DIR, inboxPollMs: INBOX_POLL_MS,
  };
}

export function readRunSpec(path: string): RunSpec {
  return RunSpecSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

function mergeSandbox(config: TackConfig, overlayInput: unknown) {
  const overlay = AgentSandboxSchema.parse(overlayInput);
  const own = config.agentSandbox;
  const union = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])];
  return {
    readPaths: union(own?.readPaths, overlay.readPaths.map(expandHome)), writePaths: union(own?.writePaths, overlay.writePaths.map(expandHome)),
    allowedDomains: union(own?.allowedDomains, overlay.allowedDomains),
    unsandboxedCommands: union(own?.unsandboxedCommands ?? DEFAULT_UNSANDBOXED_COMMANDS, overlay.unsandboxedCommands),
    allowLocalBinding: !!(own?.allowLocalBinding || overlay.allowLocalBinding),
  };
}

/** The `__run-agent --spec` entrypoint: runs one agent from a self-contained spec, journals every output, and needs nothing from the laptop. */
export async function runSpecToCompletion(specPath: string, overrides: Partial<SpecRunnerDeps> = {}): Promise<void> {
  const deps = { ...defaultSpecRunnerDeps(), ...overrides };
  const spec = readRunSpec(specPath);
  const dir = dirname(specPath);
  const journal = new RunJournal(dir);
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGTERM", onSignal);
  process.once("SIGHUP", onSignal);
  deps.signal?.addEventListener("abort", onSignal, { once: true });
  const startedAt = new Date().toISOString();
  journal.writeStatus({ status: "running", pid: process.pid, startedAt });
  const coordination = new BoxCoordination(spec, dir, (record, data) => journal.append({ type: "coord", record, data }));
  const inbox = startInbox(dir, spec, coordination, controller, deps);
  let ok = false, headSha = "";
  try {
    ({ ok, headSha } = await runWithRetry(spec, journal, coordination, controller.signal, deps));
  } catch (error) {
    journal.append({ type: "event", event: { type: "error", message: error instanceof Error ? error.message : String(error) } });
  } finally {
    inbox.stop();
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
  }
  journal.append({ type: "finished", ok, headSha });
  journal.writeStatus({ status: "finished", pid: process.pid, startedAt, finishedAt: new Date().toISOString(), ok, headSha });
}

function startInbox(dir: string, spec: RunSpec, coordination: BoxCoordination, controller: AbortController, deps: SpecRunnerDeps): { stop: () => void } {
  const inbox = join(dir, "inbox");
  const drain = () => {
    if (!existsSync(inbox)) return;
    for (const name of readdirSync(inbox).filter(file => file.endsWith(".json")).sort()) {
      const path = join(inbox, name);
      try {
        const message = JSON.parse(readFileSync(path, "utf8")) as { type: string } & Record<string, any>;
        if (message.type === "cancel") controller.abort();
        else if (message.type === "context") coordination.refresh(message.sharedContext, message.agents);
        else if (message.type === "amendment_verdict") coordination.addVerdict({ id: message.id, status: message.status, note: message.note, revised: message.revised });
        else if (message.type === "flag_decision") decideBoxFlag(spec.sessionId, message.flagId, message.decision, deps.home);
      } catch {}
      rmSync(path, { force: true });
    }
  };
  const timer = setInterval(drain, deps.inboxPollMs);
  drain();
  return { stop: () => { clearInterval(timer); drain(); } };
}

async function runWithRetry(spec: RunSpec, journal: RunJournal, coordination: BoxCoordination, signal: AbortSignal, deps: SpecRunnerDeps): Promise<{ ok: boolean; headSha: string }> {
  let sessionRef = spec.sessionRef, resume = spec.resume, fork = spec.fork, prompt = spec.prompt;
  let outcome: { ok: boolean; error: string | null; output: string } = { ok: false, error: null, output: "" };
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) break;
    const state = { ref: sessionRef };
    outcome = await runRuntimeOnce({ spec, prompt, sessionRef, resume, fork }, journal, coordination, signal, deps, ref => { state.ref = ref; });
    if (outcome.ok || signal.aborted || attempt >= MAX_TRANSIENT_RETRIES || !isTransientError(outcome.error)) break;
    const backoffMs = 5000 * 2 ** attempt;
    journal.append({ type: "phase", label: `transient error — retrying (attempt ${attempt + 2}) in ${backoffMs / 1000}s` });
    await deps.sleep(backoffMs);
    if (spec.continuation && state.ref) { sessionRef = state.ref; resume = true; fork = false; prompt = "You were interrupted; continue the task where you left off."; }
    else { sessionRef = crypto.randomUUID(); resume = false; fork = false; prompt = spec.prompt; }
  }
  const worktree = spec.worktree;
  if (outcome.ok && !signal.aborted) await finishLifecycle(spec, journal, coordination, outcome.output, deps);
  try { parkPrimary(worktree.worktreePath, worktree.branch, spec.agentId); } catch {}
  const headSha = runGit(worktree.worktreePath, ["rev-parse", "HEAD"]);
  try { runGit(worktree.worktreePath, ["checkout", "--detach", headSha]); } catch {}
  return { ok: outcome.ok && !signal.aborted, headSha };
}

async function finishLifecycle(spec: RunSpec, journal: RunJournal, coordination: BoxCoordination, output: string, deps: SpecRunnerDeps): Promise<void> {
  const repoPath = spec.repoPath;
  if (!repoPath) return;
  if (spec.role === "builder" && spec.pr) {
    journal.append({ type: "phase", label: spec.pr.autoOpenPrs ? "opening pull request" : "pushing branch" });
    const result = await runBuilderLifecycle({
      repoPath, worktreePath: spec.worktree.worktreePath, branch: spec.worktree.branch, diffBase: spec.worktree.base, sessionId: spec.sessionId,
      pr: spec.pr, report: coordination.current.prReport ?? null, outputText: output,
    }, deps.lifecycle);
    if (result) journal.append({ type: "pr_result", result });
  } else if (spec.role === "fixer" && spec.fix) {
    const fix = spec.fix, reports = coordination.current;
    journal.append({ type: "phase", label: "pushing fix" });
    const result = await postFixAct({
      worktreePath: spec.worktree.worktreePath, branch: spec.worktree.branch, repoPath, diffBase: fix.diffBase ?? spec.worktree.base,
      prHeadBranch: fix.prHeadBranch, prNumber: fix.prNumber, prUrl: fix.prUrl, autoPush: fix.autoPush, replies: fix.replies,
      commitSubject: fix.commitSubject, baseDescription: fix.baseDescription, proposedDescription: reports.prDescription ?? null,
      items: fix.items.map(item => ({ ...item, decision: reports.feedback[item.sourceId]?.decision ?? "pending", reply: reports.feedback[item.sourceId]?.reply ?? null })),
    }, message => console.error(message), deps.postFix);
    journal.append({ type: "post_fix_result", result });
  }
}

async function runRuntimeOnce(
  run: { spec: RunSpec; prompt: string; sessionRef: string | undefined; resume: boolean; fork: boolean },
  journal: RunJournal, coordination: BoxCoordination, signal: AbortSignal, deps: SpecRunnerDeps, onSession: (ref: string) => void,
): Promise<{ ok: boolean; error: string | null; output: string }> {
  const { spec } = run;
  const config = await deps.loadConfig();
  const contextInputs = spec.contextInputs;
  const merged = mergeSandbox(config, spec.sandboxOverlay);
  const resolvedSandbox = resolveSandboxPaths(merged);
  const human = resolvedSandbox.sandbox ?? merged;
  const gitPaths = worktreeGitPaths(spec.worktree.worktreePath);
  const sandbox = {
    humanPaths: { readPaths: human.readPaths, writePaths: human.writePaths },
    readPaths: pruneDescendants([...human.readPaths, ...gitPaths.readPaths]),
    writePaths: pruneDescendants([...human.writePaths, ...gitPaths.writePaths]),
    allowedDomains: human.allowedDomains, unsandboxedCommands: human.unsandboxedCommands ?? [], allowLocalBinding: human.allowLocalBinding,
  };
  const node = resolveNvmNodeBin(spec.worktree.worktreePath);
  const env = node ? { PATH: prependPath(process.env, node.bin).PATH } : undefined;
  const denies = spec.model.runtime === "claude" ? claudeReadDenies() : [];
  const contextFile = buildAgentContext({ ...contextInputs, sessionId: spec.sessionId, agentId: spec.agentId, projectName: spec.projectName, runtime: spec.model.runtime, sandbox: human, gitPaths,
    unmatchedSandboxPatterns: resolvedSandbox.unmatched, tooBroadSandboxPatterns: resolvedSandbox.tooBroad, claudeReadDenies: denies,
    tlsTrustBlocked: spec.model.runtime === "claude" ? blockedTlsTrust(denies) : [],
    pathUnreadable: spec.model.runtime === "claude" ? unreadablePathDirs([...sandbox.readPaths, ...sandbox.writePaths], env ?? process.env) : undefined,
    nodeToolchain: node ?? undefined } satisfies AgentContextParts);
  const socketDir = deps.socketDir ?? join(deps.home, "run");
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  chmodSync(socketDir, 0o700);
  const socketPath = join(socketDir, `${spec.agentId}.sock`);
  const logPath = join(deps.logDir, spec.sessionId, `${spec.agentId}.log`);
  mkdirSync(join(deps.logDir, spec.sessionId), { recursive: true });
  writeFileSync(logPath, "");
  const relay = await startAgentRelaySocket(socketPath, {
    fixer: spec.role === "fixer", builder: spec.role === "builder",
    coord: (tool, args) => coordination.call(tool, args),
    gate: raw => boxGateCheck(raw, spec.sessionId, spec.agentId, deps.home),
    runTask: async args => {
      const parsed = z.object({ command: z.string() }).parse(args);
      const result = await runAgentTask(spec.sessionId, spec.agentId, parsed.command, { loadConfig: async () => config, logPath,
        box: { worktreePath: spec.worktree.worktreePath, access: spec.posture.access, network: spec.posture.network, unsandboxedCommands: sandbox.unsandboxedCommands } });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  });
  let offset = 0, ok = false, error: string | null = null, transcript = "", summary = "";
  const logDecoder = new TextDecoder();
  const flushLog = () => {
    if (!existsSync(logPath)) return;
    let buffer: Buffer;
    try { buffer = readFileSync(logPath); } catch { return; }
    while (offset < buffer.length) {
      const end = Math.min(offset + 64 * 1024, buffer.length);
      const chunk = logDecoder.decode(buffer.subarray(offset, end), { stream: true });
      if (chunk) journal.append({ type: "log", chunk });
      offset = end;
    }
  };
  const timer = setInterval(flushLog, 100);
  const stopBoxTask = () => { try { stopTask(spec.agentId); } catch (e) { console.error(`Could not stop task: ${(e as Error).message}`); } };
  signal.addEventListener("abort", stopBoxTask, { once: true });
  try {
    if (signal.aborted) throw new Error("Run cancelled");
    const model: Model = spec.model.gateway ? { ...spec.model, launcher: { bin: config.gateways?.openrouter?.[spec.model.runtime as "claude" | "codex"]?.bin ?? "ori", args: config.gateways?.openrouter?.[spec.model.runtime as "claude" | "codex"]?.args ?? [spec.model.runtime] } } : spec.model;
    const runtime = deps.selectRuntime(model.runtime), bin = deps.resolveModelRuntime(config, model).bin;
    const coordinationCommand = selfCommand(["__agent-relay", socketPath]);
    journal.append({ type: "phase", label: `starting ${model.runtime}` });
    for await (const event of runtime.run({ prompt: run.prompt, cwd: spec.worktree.worktreePath, baseEnv: freshAgentEnv(), ...(env ? { env } : {}), model, bin,
      routedPricing: id => {
        const entries = Object.entries(spec.pricing);
        return entries.find(([key]) => key.toLowerCase() === id.toLowerCase())?.[1]
          ?? entries.find(([key]) => idKeys(key).at(-1) === idKeys(id).at(-1))?.[1];
      }, sessionRef: run.sessionRef, resume: run.resume, fork: run.fork, contextFile, agentSandbox: true,
      ...(spec.posture.access === "write" && runtimeHasPreActionGate(model.runtime) ? { gateCheck: selfCommand(["__gate-relay", socketPath]) } : {}),
      mcpServers: [{ name: "tack", command: coordinationCommand.command, args: coordinationCommand.args, toolTimeoutSec: TASK_TIMEOUT_MS / 1000 + 60 }], logPath,
      ...(spec.posture.access === "read" ? { readOnly: true, disallowShell: true } : { sandbox: { ...sandbox, ...(spec.posture.network === "none" ? { allowedDomains: [], allowLocalBinding: false, unsandboxedCommands: [] } : {}) } }), signal })) {
      const agentEvent: AgentEvent = event;
      if (agentEvent.type === "session") onSession(agentEvent.ref);
      if (agentEvent.type === "text") transcript += agentEvent.text;
      if (agentEvent.type === "error") error = agentEvent.message;
      if (agentEvent.type === "done") { ok = agentEvent.ok; summary = agentEvent.summary?.trim() ?? ""; }
      journal.append({ type: "event", event: agentEvent });
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    journal.append({ type: "event", event: { type: "error", message: error } });
  } finally {
    clearInterval(timer); signal.removeEventListener("abort", stopBoxTask);
    stopBoxTask();
    flushLog();
    const lastLog = logDecoder.decode(); if (lastLog) journal.append({ type: "log", chunk: lastLog });
    await relay.close();
  }
  return { ok, error, output: summary || transcript.trim() };
}

