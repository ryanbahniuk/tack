import { spawnSync } from "node:child_process";

export type GitEnv = Record<string, string | undefined>;

export const BATCH_SSH_COMMAND = "ssh -o BatchMode=yes";

const CONFIG_ARGS = ["config", "--get", "core.sshCommand"];

/** A GIT_SSH or GIT_SSH_COMMAND the user exported wins over core.sshCommand, and
 * ours would override both, so any of the three means "leave ssh alone". */
function userChoseSsh(base: GitEnv): boolean {
  return base.GIT_SSH_COMMAND !== undefined || base.GIT_SSH !== undefined;
}

function finish(base: GitEnv, sshConfigured: boolean): GitEnv {
  const env: GitEnv = { ...base, GIT_TERMINAL_PROMPT: "0" };
  if (!sshConfigured) env.GIT_SSH_COMMAND = BATCH_SSH_COMMAND;
  return env;
}

/**
 * Env for a Tack-run git command that contacts a remote (fetch, push, ls-remote,
 * clone) from `cwd`. Neither git's credential prompt nor ssh's passphrase or
 * host-key prompt may reach the terminal, where it would draw over the dashboard
 * and block until someone answers. `core.sshCommand` is resolved from `cwd` so
 * local and includeIf config count. Returns a copy; `process.env` is untouched.
 */
export function networkGitEnv(cwd: string, base: GitEnv = process.env): GitEnv {
  if (userChoseSsh(base)) return finish(base, true);
  const r = spawnSync("git", CONFIG_ARGS, { cwd, env: base, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return finish(base, r.status === 0);
}

/** `networkGitEnv` for callers that must not block (MCP servers, watchers). */
export async function networkGitEnvAsync(cwd: string, base: GitEnv = process.env): Promise<GitEnv> {
  if (userChoseSsh(base)) return finish(base, true);
  try {
    const proc = Bun.spawn(["git", ...CONFIG_ARGS], { cwd, env: base, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    return finish(base, (await proc.exited) === 0);
  } catch {
    return finish(base, false);
  }
}
