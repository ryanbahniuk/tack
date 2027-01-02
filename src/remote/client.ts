import { spawn } from "node:child_process";
import type { HostConfig } from "../config/schema";

export const SSH_OPTIONS = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ClearAllForwardings=yes"];

export interface SshResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
export type SshRunner = (args: string[], stdin: string) => Promise<SshResult>;

export const sshRunner = (timeoutMs: number): SshRunner => (args, stdin) =>
  new Promise((resolve) => {
    const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"], timeout: timeoutMs });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, stdout, stderr });
    };
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (error) => { stderr += error.message; finish(null); });
    child.on("close", finish);
    // A ControlPersist master can hold the pipes open long after ssh itself exits.
    child.on("exit", (code) => setTimeout(() => finish(code), 500));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });

export const runSsh: SshRunner = sshRunner(60_000);

/** Quotes one word for the remote shell, still letting a leading `~/` mean the remote home. */
export function remoteShellWord(value: string): string {
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  if (value === "~") return `"$HOME"`;
  if (value.startsWith("~/")) return `"$HOME"${quote(value.slice(1))}`;
  return quote(value);
}

export function remoteCommand(host: HostConfig): string {
  const env = host.remoteTackHome ? `env TACK_HOME=${remoteShellWord(host.remoteTackHome)} ` : "";
  return `${env}${remoteShellWord(host.remoteTackBin ?? "tack")} __agent-exec`;
}

export function sshArgs(host: HostConfig): string[] {
  return [...SSH_OPTIONS, "--", host.ssh, remoteCommand(host)];
}
