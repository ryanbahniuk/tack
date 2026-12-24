import { spawnSync } from "node:child_process";
import type { HostConfig } from "../config/schema";
import { insideTmux } from "../session/tmux";
import { remoteShellWord } from "./client";

export function remoteAttachCommand(host: HostConfig, id: string, nested = insideTmux()): string {
  if (id.length !== 12 || !/^ses_[0-9a-f]{8}$/.test(id)) throw new Error(`Invalid remote session id: ${id}`);
  const env = [host.remoteTackHome ? `TACK_HOME=${remoteShellWord(host.remoteTackHome)}` : "", nested ? "TACK_OUTER_TMUX=1" : ""].filter(Boolean);
  return `${env.length ? `env ${env.join(" ")} ` : ""}${remoteShellWord(host.remoteTackBin ?? "tack")} session resume ${remoteShellWord(id)}`;
}

export function attachRemote(host: HostConfig, id: string, spawn: typeof spawnSync = spawnSync): void {
  const command = remoteAttachCommand(host, id);
  const result = spawn("ssh", ["-t", "-o", "ConnectTimeout=15", "--", host.ssh, command], { stdio: "inherit", env: { ...process.env } });
  if (result.error) throw result.error;
  if (result.status === 255) throw new Error(`SSH failed for ${host.name}; run tack host check ${host.name}`);
  if (result.status !== 0) throw new Error(`Remote session exited with ${result.status === null ? `signal ${result.signal}` : `status ${result.status}`}`);
  console.log(`Rejoin with tack session resume ${id} --host ${host.name}`);
}
