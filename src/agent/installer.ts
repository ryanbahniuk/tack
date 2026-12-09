import { prependPath, resolveNvmNodeBin } from "./node-toolchain";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { effectiveAgentSandbox } from "../config/load";
import { resolveSandboxPaths } from "../config/sandbox-paths";
import type { TackConfig } from "../config/schema";
import { getAgent } from "../db";
import { LOGS_DIR } from "../paths";

export function validateInstallerCommand(command: string, allowed: string[]): string[] {
  const reject = () => { throw new Error(`Invalid installer command. Allowed entries: ${allowed.join(", ") || "(none)"}`); };
  if (/[\x00-\x1f\x7f-\x9f;&|<>$`(){}\\'"*?~]/.test(command)) reject();
  const argv = command.trim().split(/\s+/).filter(Boolean);
  if (!argv.length || argv[0]!.includes("/")) reject();
  const joined = argv.join(" ");
  if (!allowed.some((entry) => {
    // Command globs span slashes in arguments; the stand-in cannot occur in input.
    if (/[*?\[\]{}]/.test(entry)) return new Bun.Glob(entry.replaceAll("/", "\x01")).match(joined.replaceAll("/", "\x01"));
    const prefix = entry.trim().split(/\s+/).filter(Boolean);
    return prefix.length > 0 && prefix.every((word, i) => word === argv[i]);
  })) reject();
  return argv;
}

export interface InstallerExit {
  exitCode: number | null;
  signal?: string;
}

export type InstallerSpawner = (argv: string[], options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  onOutput: (text: string) => void;
}) => { exited: Promise<InstallerExit>; kill: () => void };

const spawnInstaller: InstallerSpawner = (argv, options) => {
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

export interface InstallerDeps {
  loadConfig: () => Promise<TackConfig>;
  spawn?: InstallerSpawner;
  timeoutMs?: number;
}

const active = new Map<string, () => void>();
export function stopInstaller(agentId: string): void { active.get(agentId)?.(); }

export async function runAgentInstaller(sessionId: string, agentId: string, command: string, deps: InstallerDeps) {
  if (active.has(agentId)) throw new Error("An installer is already running for this agent.");
  let cancelled = false;
  active.set(agentId, () => { cancelled = true; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const agent = getAgent(agentId);
    if (!agent || agent.session_id !== sessionId || agent.kind === "screenshot") throw new Error("Installer requires a worktree agent in this session.");
    if (!agent.worktree_path) throw new Error("Agent has no worktree_path for the installer.");
    const config = await deps.loadConfig();
    if (cancelled) throw new Error("Installer cancelled during shutdown.");
    const { sandbox } = resolveSandboxPaths(effectiveAgentSandbox(config, agent.project_name));
    const argv = validateInstallerCommand(command, sandbox?.unsandboxedCommands ?? []);
    const logPath = join(LOGS_DIR, sessionId, `${agentId}.log`);
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `\n$ run_installer ${argv.join(" ")}\n`);
    const started = Date.now();
    const limit = 30_000;
    const marker = "[output truncated; full output in agent log]\n";
    let output = "";
    let truncated = false;
    let timedOut = false;
    const nodeToolchain = resolveNvmNodeBin(agent.worktree_path);
    const proc = (deps.spawn ?? spawnInstaller)(argv, {
      cwd: agent.worktree_path, env: nodeToolchain ? prependPath(process.env, nodeToolchain.bin) : process.env,
      onOutput: (text) => {
        appendFileSync(logPath, text);
        output += text;
        if (output.length > limit) truncated = true;
        if (truncated) output = output.slice(-(limit - marker.length));
      },
    });
    active.set(agentId, proc.kill);
    timer = setTimeout(() => { timedOut = true; proc.kill(); }, deps.timeoutMs ?? 20 * 60_000);
    const result = await proc.exited;
    return { ...result, timedOut, durationMs: Date.now() - started, output: (truncated ? marker : "") + output };
  } finally {
    clearTimeout(timer);
    active.delete(agentId);
  }
}
