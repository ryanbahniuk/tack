import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { addProjectsToConfig } from "../config/edit";
import { loadConfig } from "../config/load";
import { readDutiesLock } from "../duties/lock";
import { CONFIG_PATH, DUTIES_LOCK, REPOS_DIR, TACK_HOME, collapseHome } from "../paths";
import { isAlive } from "../process/self";
import { parseGitHubRepo, sameGitHubRepo, type CommandResult } from "../projects/clone";
import { networkGitEnvAsync } from "../worktree/git-env";

export type AsyncRunner = (cmd: string, args: string[], cwd?: string) => Promise<CommandResult>;

export const CLONE_LOCKS_DIR = join(TACK_HOME, "clone-locks");

export interface MaterializeDeps {
  run?: AsyncRunner;
  lockDir?: string;
  configPath?: string;
  dutiesLockPath?: string;
  alive?: (pid: number) => boolean;
  signal?: (pid: number, signal: NodeJS.Signals) => void;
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

async function cloneInto(dest: string, ref: NonNullable<ReturnType<typeof parseGitHubRepo>>, run: AsyncRunner): Promise<void> {
  const slug = `${ref.owner}/${ref.repo}`;
  const parent = dirname(resolve(dest));
  mkdirSync(parent, { recursive: true });
  let result = await run("gh", ["repo", "clone", slug, resolve(dest)], parent);
  if (result.status !== 0) {
    rmSync(dest, { recursive: true, force: true });
    result = await run("git", ["clone", ref.canonicalUrl, resolve(dest)], parent);
  }
  if (result.status !== 0) throw new Error(`clone of ${slug} failed: ${result.stderr.trim() || `exit ${result.status}`}`);
}

export async function ensureProjectByRepo(source: { name: string; repo: string; description: string }, deps: MaterializeDeps = {}): Promise<string> {
  const ref = parseGitHubRepo(source.repo);
  if (!ref) throw new Error(`Project ${source.name} has no valid GitHub repo`);
  const slug = `${ref.owner}/${ref.repo}`;
  const configPath = deps.configPath ?? CONFIG_PATH;
  const run = deps.run ?? defaultAsyncRunner;
  return withRepoLock(slug, deps, async () => {
    const config = await loadConfig(configPath);
    const existing = config.projects.find(project => project.repo && sameGitHubRepo(project.repo, ref));
    if (existing) return existing.path;
    if (config.projects.some(project => project.name === source.name)) throw new Error(`Project name ${source.name} is already in use`);
    const dest = join(config.projectsDir ?? REPOS_DIR, ref.owner, ref.repo);
    if (existsSync(dest)) {
      if (!(await isCloneOf(dest, ref, run))) throw new Error(`${dest} exists and is not a clone of ${slug}`);
    } else {
      await cloneInto(dest, ref, run);
    }
    const added = await addProjectsToConfig(configPath, [{ ...source, path: collapseHome(dest) }]);
    if (!added.length) throw new Error(`Could not add ${source.name}: its path is already used by another project`);
    const holder = readDutiesLock(deps.dutiesLockPath ?? DUTIES_LOCK);
    if (holder?.kind === "serve" && (deps.alive ?? isAlive)(holder.pid)) (deps.signal ?? process.kill)(holder.pid, "SIGHUP");
    return dest;
  });
}
