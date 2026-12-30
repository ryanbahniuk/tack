import { prependPath, resolveNvmNodeBin } from "./node-toolchain";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { effectiveAgentSandbox, agentPersona } from "../config/load";
import { resolveSandboxPaths } from "../config/sandbox-paths";
import type { TackConfig } from "../config/schema";
import { getAgent, getPrimaryLock } from "../db";
import { primaryWorktreePath } from "../worktree/worktree";
import { LOGS_DIR } from "../paths";

export function validateTaskCommand(command: string, allowed: string[]): string[] {
  const reject = () => {
    const shown = command.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim().slice(0, 200);
    const entries = allowed.length ? `Allowed entries: ${allowed.join(", ")}` : "Allowed entries: none configured for this project";
    throw new Error(`Invalid task command \`${shown}\`. ${entries}. run_task only runs those listed commands; run anything else (tests, typecheck, lint) in your own shell. If your shell can't run it because of the sandbox, report the exact command in your final message so the human can add it to agentSandbox.unsandboxedCommands, and keep working.`);
  };
  if (/[\x00-\x1f\x7f-\x9f;&|<>$`(){}\\'"*?~]/.test(command)) reject();
  const argv = command.trim().split(/\s+/).filter(Boolean);
  if (!argv.length) reject();
  const pathCommand = argv[0]!.includes("/");
  if (pathCommand && (isAbsolute(argv[0]!) || argv[0]!.split("/").some((part) => !part || part === "." || part === ".."))) reject();
  const joined = argv.join(" ");
  if (!allowed.some((entry) => {
    // Command globs span slashes in arguments; the stand-in cannot occur in input.
    if (/[*?\[\]{}]/.test(entry)) return !pathCommand && new Bun.Glob(entry.replaceAll("/", "\x01")).match(joined.replaceAll("/", "\x01"));
    const prefix = entry.trim().split(/\s+/).filter(Boolean);
    return prefix.length > 0 && prefix.every((word, i) => word === argv[i]);
  })) reject();
  return argv;
}

export interface TaskExit {
  exitCode: number | null;
  signal?: string;
}

export type TaskSpawner = (argv: string[], options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  onOutput: (text: string) => void;
}) => { exited: Promise<TaskExit>; kill: () => void };

const spawnTask: TaskSpawner = (argv, options) => {
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: options.cwd, env: options.env, shell: false, detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", options.onOutput);
  child.stderr.setEncoding("utf8").on("data", options.onOutput);
  return {
    exited: new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (exitCode, signal) => resolve({ exitCode, ...(signal ? { signal } : {}) }));
    }),
    kill: () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    },
  };
};

export interface TaskDeps {
  loadConfig: () => Promise<TackConfig>;
  spawn?: TaskSpawner;
  timeoutMs?: number;
  logPath?: string;
  box?: { worktreePath: string; access: "read" | "write"; network: "none" | "sandbox"; unsandboxedCommands: string[] };
}

export const TASK_TIMEOUT_MS = 20 * 60_000;

const active = new Map<string, () => void>();
export function stopTask(agentId: string): void { active.get(agentId)?.(); }

export async function runAgentTask(sessionId: string, agentId: string, command: string, deps: TaskDeps) {
  if (active.has(agentId)) throw new Error("A task is already running for this agent.");
  let cancelled = false;
  active.set(agentId, () => { cancelled = true; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const agent = deps.box ? null : getAgent(agentId);
    if (!deps.box && (!agent || agent.session_id !== sessionId || agent.workspace_type === "screenshot")) throw new Error("Task requires a worktree agent in this session.");
    const worktreePath = deps.box?.worktreePath ?? agent?.worktree_path;
    if (!worktreePath) throw new Error("Agent has no worktree_path for the task.");
    if (agent && worktreePath === primaryWorktreePath(sessionId, agent.project_name) &&
        getPrimaryLock(sessionId, agent.project_name)?.holder_agent_id !== agentId)
      throw new Error("This agent no longer holds its primary worktree lock, so it can't run tasks there.");
    const config = deps.box ? null : await deps.loadConfig();
    const permissions = deps.box ?? agentPersona(config!, agent!).permissions;
    if (permissions.access !== "write") throw new Error("This persona does not have permission to run tasks that can write.");
    if (permissions.network === "none") throw new Error("This persona cannot run unsandboxed tasks while network access is disabled.");
    if (cancelled) throw new Error("Task cancelled during shutdown.");
    const commands = deps.box?.unsandboxedCommands ?? resolveSandboxPaths(effectiveAgentSandbox(config!, agent!.project_name)).sandbox?.unsandboxedCommands ?? [];
    const argv = validateTaskCommand(command, commands);
    const loggedCommand = argv.join(" ");
    if (argv[0]!.includes("/")) {
      const executable = argv[0]!;
      try {
        const root = realpathSync(worktreePath);
        const target = realpathSync(resolve(worktreePath, executable));
        const rel = relative(root, target);
        if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel) || !statSync(target).isFile()) throw new Error();
        argv[0] = target;
      } catch {
        throw new Error(`Executable ${executable} is not a file inside this agent's worktree`);
      }
    }
    const logPath = deps.logPath ?? join(LOGS_DIR, sessionId, `${agentId}.log`);
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `\n$ run_task ${loggedCommand}\n`);
    const started = Date.now();
    const limit = 30_000;
    const marker = "[output truncated; full output in agent log]\n";
    let output = "";
    let truncated = false;
    let timedOut = false;
    const nodeToolchain = resolveNvmNodeBin(worktreePath);
    const proc = (deps.spawn ?? spawnTask)(argv, {
      cwd: worktreePath, env: nodeToolchain ? prependPath(process.env, nodeToolchain.bin) : process.env,
      onOutput: (text) => {
        appendFileSync(logPath, text);
        output += text;
        if (output.length > limit) truncated = true;
        if (truncated) output = output.slice(-(limit - marker.length));
      },
    });
    active.set(agentId, proc.kill);
    timer = setTimeout(() => { timedOut = true; proc.kill(); }, deps.timeoutMs ?? TASK_TIMEOUT_MS);
    const result = await proc.exited;
    return { ...result, timedOut, durationMs: Date.now() - started, output: (truncated ? marker : "") + output };
  } finally {
    clearTimeout(timer);
    active.delete(agentId);
  }
}
