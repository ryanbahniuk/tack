import { spawn, spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { ensureStarterConfig } from "../config/ensure";
import { FETCH_TIMEOUT_MS, ensureSignedCommits } from "../worktree/worktree";
import { networkGitEnvAsync } from "../worktree/git-env";
import { serveDutyExec, type DutyExecDeps, type GhResult, type PushResult } from "./duty-exec";
import { applyWatchSession } from "../watch/box";
import { ensureProjectByRepo } from "./materialize";

type Spawned = { status: number | null; stdout: string; stderr: string };

function spawnCapture(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin?: string, timeoutMs?: number): Promise<Spawned> {
  return new Promise(resolve => {
    let stdout = "", stderr = "";
    const child = spawn(cmd, args, { cwd, env, stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"], ...(timeoutMs ? { timeout: timeoutMs } : {}) });
    child.stdout!.on("data", d => { stdout += d; });
    child.stderr!.on("data", d => { stderr += d; });
    child.on("error", error => resolve({ status: null, stdout, stderr: stderr || error.message }));
    child.on("close", status => resolve({ status, stdout, stderr }));
    if (stdin !== undefined) { child.stdin!.on("error", () => {}); child.stdin!.end(stdin); }
  });
}

export interface DutyExecRuntimeOptions {
  ensureProject?: typeof ensureProjectByRepo;
  ghAvailable?: () => boolean;
  run?: typeof spawnCapture;
  signCommits?: typeof ensureSignedCommits;
}

export function createDutyExecDeps(options: DutyExecRuntimeOptions = {}): DutyExecDeps {
  const run = options.run ?? spawnCapture;
  const sign = options.signCommits ?? ensureSignedCommits;
  const git = async (repo: string, args: string[], network = false): Promise<Spawned> =>
    run("git", args, repo, (network ? await networkGitEnvAsync(repo) : { ...process.env, GIT_TERMINAL_PROMPT: "0" }) as NodeJS.ProcessEnv, undefined, network ? FETCH_TIMEOUT_MS : undefined);
  const lastLine = (r: Spawned) => (r.stderr || r.stdout).trim().split("\n").filter(Boolean).pop() ?? `git exited ${r.status}`;
  const ensureProject: DutyExecDeps["ensureProject"] = project => (options.ensureProject ?? ensureProjectByRepo)(project);
  return {
    watchSession: frame => applyWatchSession(frame, ensureProject),
    hello: async () => ({ hostName: hostname(), gh: options.ghAvailable ? options.ghAvailable() : spawnSync("gh", ["--version"], { encoding: "utf8" }).status === 0 }),
    ensureProject,
    gh: async (repo, args, stdin): Promise<GhResult> => {
      const r = await run("gh", args, repo, await networkGitEnvAsync(repo) as NodeJS.ProcessEnv, stdin);
      return { code: r.status ?? 127, stdout: r.stdout, stderr: r.stderr };
    },
    push: async (repo, frame): Promise<PushResult> => {
      const resolved = await git(repo, ["rev-parse", "--verify", "--quiet", `${frame.ref}^{commit}`]);
      if (resolved.status !== 0) return { ok: false, refusal: "missing_ref", error: `${frame.ref} does not exist on the box` };
      if (resolved.stdout.trim() !== frame.expectSha) return { ok: false, refusal: "sha_mismatch", error: `${frame.ref} is ${resolved.stdout.trim().slice(0, 12)} on the box, expected ${frame.expectSha.slice(0, 12)}` };
      if (frame.sign) {
        const fetched = await git(repo, ["fetch", "--quiet", "origin"], true);
        if (fetched.status !== 0) return { ok: false, error: `fetch before signing failed: ${lastLine(fetched)}` };
        const branch = frame.ref.startsWith("refs/heads/") ? frame.ref.slice("refs/heads/".length) : null;
        const scratch = branch ?? `tack-duty/${frame.id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
        if (!branch) await git(repo, ["update-ref", `refs/heads/${scratch}`, frame.expectSha]);
        const signing = await sign(repo, scratch);
        const signedTip = (await git(repo, ["rev-parse", `refs/heads/${scratch}`])).stdout.trim();
        if (!branch) await git(repo, ["update-ref", "-d", `refs/heads/${scratch}`]);
        if (signing.status === "error") return { ok: false, signingError: `re-signing ${signing.unsigned} unsigned commit(s) failed: ${signing.error}` };
        if (!branch && signedTip && signedTip !== frame.expectSha) {
          const moved = await git(repo, ["update-ref", frame.ref, signedTip, frame.expectSha]);
          if (moved.status !== 0) return { ok: false, error: `could not record the signed tip: ${lastLine(moved)}` };
        }
      }
      const tip = (await git(repo, ["rev-parse", `${frame.ref}^{commit}`])).stdout.trim();
      const pushed = await git(repo, ["push", "origin", `${frame.ref}:refs/heads/${frame.remoteBranch}`], true);
      if (pushed.status !== 0) return { ok: false, error: lastLine(pushed) };
      return { ok: true, pushedSha: tip };
    },
  };
}

export async function runDutyExec(): Promise<void> {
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
    await serveDutyExec(Bun.stdin.stream(), data => {
      if (outputClosed) return;
      try { process.stdout.write(data); } catch { outputError(); }
    }, createDutyExecDeps(), controller.signal);
  } finally {
    process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop);
    process.stdout.removeListener("error", outputError); console.log = originalLog;
  }
}
