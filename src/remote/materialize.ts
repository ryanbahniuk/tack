import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { addProjectsToConfig } from "../config/edit";
import { loadConfig } from "../config/load";
import type { Project } from "../config/schema";
import { readDutiesLock } from "../duties/lock";
import { CONFIG_PATH, DUTIES_LOCK, TACK_HOME, collapseHome } from "../paths";
import { isAlive } from "../process/self";
import { parseGitHubRepo, sameGitHubRepo, type CommandResult } from "../projects/clone";
import { networkGitEnvAsync } from "../worktree/git-env";
import { PENDING_DIR, readPending, removePending } from "./pending";

export type AsyncRunner = (cmd: string, args: string[], cwd?: string) => Promise<CommandResult>;

export const CLONE_WAIT_MS = 45_000;
export const CLONE_LOCKS_DIR = join(TACK_HOME, "clone-locks");

export interface MaterializeDeps {
  run?: AsyncRunner;
  pendingDir?: string;
  lockDir?: string;
  configPath?: string;
  dutiesLockPath?: string;
  alive?: (pid: number) => boolean;
  signal?: (pid: number, signal: NodeJS.Signals) => void;
  waitMs?: number;
  lockPollMs?: number;
}

export const defaultAsyncRunner: AsyncRunner = async (cmd, args, cwd) => {
  const network = cmd === "gh" || (cmd === "git" && ["clone", "fetch", "ls-remote"].includes(args[0] ?? ""));
  const env = network ? await networkGitEnvAsync(cwd ?? process.cwd()) : process.env;
  return new Promise((resolveRun) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(cmd, args, { cwd, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (error) => resolveRun({ status: null, stdout, stderr: error.message }));
    child.on("close", (status) => resolveRun({ status, stdout, stderr }));
  });
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function withRepoLock<T>(slug: string, deps: MaterializeDeps, fn: () => Promise<T>): Promise<T> {
  const dir = deps.lockDir ?? CLONE_LOCKS_DIR;
  const alive = deps.alive ?? isAlive;
  const file = join(dir, `${slug.toLowerCase().replace("/", "__")}.lock`);
  mkdirSync(dir, { recursive: true });
  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
      if (!Number.isInteger(holder) || (holder !== process.pid && !alive(holder))) {
        rmSync(file, { force: true });
        continue;
      }
      await sleep(deps.lockPollMs ?? 100);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(file, { force: true });
  }
}

async function isCloneOf(dest: string, ref: NonNullable<ReturnType<typeof parseGitHubRepo>>, run: AsyncRunner): Promise<boolean> {
  const top = await run("git", ["rev-parse", "--show-toplevel"], dest);
  if (top.status !== 0) return false;
  try {
    if (realpathSync(top.stdout.trim()) !== realpathSync(dest)) return false;
  } catch {
    return false;
  }
  const origin = await run("git", ["remote", "get-url", "origin"], dest);
  return origin.status === 0 && sameGitHubRepo(origin.stdout.trim(), ref);
}

const ghMissing = (r: CommandResult) => r.status === null || r.status === 127;

async function cloneInto(dest: string, ref: NonNullable<ReturnType<typeof parseGitHubRepo>>, run: AsyncRunner): Promise<void> {
  const slug = `${ref.owner}/${ref.repo}`;
  const parent = dirname(resolve(dest));
  mkdirSync(parent, { recursive: true });
  let result = await run("gh", ["repo", "clone", slug, resolve(dest)], parent);
  if (ghMissing(result)) result = await run("git", ["clone", ref.canonicalUrl, resolve(dest)], parent);
  if (result.status !== 0) throw new Error(`clone of ${slug} failed: ${result.stderr.trim() || `exit ${result.status}`}`);
}

export type MaterializeOutcome = "added" | "present" | "unknown";

export async function materializeProject(sessionId: string, name: string, deps: MaterializeDeps = {}): Promise<MaterializeOutcome> {
  const pendingDir = deps.pendingDir ?? PENDING_DIR;
  const configPath = deps.configPath ?? CONFIG_PATH;
  const run = deps.run ?? defaultAsyncRunner;
  const source = readPending(sessionId, pendingDir).find((p) => p.name === name);
  if (!source) return "unknown";
  const ref = parseGitHubRepo(source.repo);
  if (!ref) throw new Error(`Project ${name} has no valid GitHub repo`);
  const slug = `${ref.owner}/${ref.repo}`;
  return withRepoLock(slug, deps, async () => {
    const current = await loadConfig(configPath);
    if (current.projects.some((p) => p.name === name)) {
      removePending(sessionId, name, pendingDir);
      return "present";
    }
    const dest = source.path;
    if (existsSync(dest)) {
      if (!(await isCloneOf(dest, ref, run))) throw new Error(`${dest} exists and is not a clone of ${slug}`);
    } else {
      await cloneInto(dest, ref, run);
    }
    const entry: Project = {
      name,
      path: collapseHome(dest),
      repo: source.repo,
      description: source.description,
      ...(source.metadata ? { metadata: source.metadata } : {}),
      ...(source.frontend !== undefined ? { frontend: source.frontend } : {}),
      ...(source.prWatch ? { prWatch: source.prWatch } : {}),
    };
    const added = await addProjectsToConfig(configPath, [entry]);
    if (!added.length) throw new Error(`Could not add ${name}: its path ${entry.path} is already used by another project`);
    removePending(sessionId, name, pendingDir);
    const holder = readDutiesLock(deps.dutiesLockPath ?? DUTIES_LOCK);
    if (holder?.kind === "serve" && (deps.alive ?? isAlive)(holder.pid)) (deps.signal ?? process.kill)(holder.pid, "SIGHUP");
    return "added";
  });
}

export type MaterializeStatus = { status: "ready" } | { status: "cloning" };

const inflight = new Map<string, Promise<void>>();
const failures = new Map<string, Error>();

/** A clone still running after `waitMs` keeps going in the background; the next call reports its result. */
export async function materializeWithin(sessionId: string, name: string, deps: MaterializeDeps = {}): Promise<MaterializeStatus> {
  const key = `${sessionId}\0${name}`;
  const failed = failures.get(key);
  if (failed) {
    failures.delete(key);
    throw failed;
  }
  let running = inflight.get(key);
  if (!running) {
    running = materializeProject(sessionId, name, deps).then(
      () => { inflight.delete(key); },
      (error) => { inflight.delete(key); failures.set(key, error as Error); },
    );
    inflight.set(key, running);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), deps.waitMs ?? CLONE_WAIT_MS); });
  const outcome = await Promise.race([running.then(() => "done" as const), timeout]);
  clearTimeout(timer);
  if (outcome === "timeout") return { status: "cloning" };
  const error = failures.get(key);
  if (error) {
    failures.delete(key);
    throw error;
  }
  return { status: "ready" };
}
