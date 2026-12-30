import type { HostConfig } from "../config/schema";

export const SSH_OPTIONS = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ClearAllForwardings=yes"];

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
