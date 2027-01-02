import type { HostConfig } from "../config/schema";
import { saveRemoteHost } from "../db";
import { sshAgentTransport, type RemoteTransport } from "../agent/remote-backend";
import { incompatibility, REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "./protocol";
import type { AgentExecOutput } from "./frames";
import { SSH_OPTIONS, sshRunner, type SshRunner } from "./client";

export type AgentTransportFactory = (host: HostConfig) => RemoteTransport;
export type HelloFrame = Extract<AgentExecOutput, { type: "hello" }>;

export async function helloFrame(host: HostConfig, transport: AgentTransportFactory = sshAgentTransport): Promise<HelloFrame> {
  const channel = transport(host);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    channel.send({ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION });
    const frame = await Promise.race([channel.next(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 30_000); })]);
    if (!frame) throw new Error("agent host did not answer hello");
    if (frame.type === "error") throw new Error(frame.message);
    if (frame.type !== "hello") throw new Error(`expected hello, received ${frame.type}`);
    return frame;
  } finally { if (timer) clearTimeout(timer); channel.close(); }
}

export async function helloHost(host: HostConfig, transport: AgentTransportFactory = sshAgentTransport): Promise<HelloFrame> {
  const frame = await helloFrame(host, transport);
  const mismatch = incompatibility(frame);
  if (mismatch) throw new Error(mismatch);
  return frame;
}

export const quietTransport: AgentTransportFactory = host => sshAgentTransport(host, { onStderr: () => {} });

const PING_TIMEOUT_MS = 20_000;

export async function pingAgentHosts(hosts: HostConfig[], runner: SshRunner = sshRunner(PING_TIMEOUT_MS)): Promise<void> {
  await Promise.all(hosts.map(async host => {
    const result = await runner([...SSH_OPTIONS, "--", host.ssh, "true"], "");
    if (result.code === 0) {
      saveRemoteHost({ name: host.name, status: "ok", error: null, seenAt: new Date().toISOString(), info: null });
      return;
    }
    const lastLine = result.stderr.split("\n").map(line => line.trim()).filter(Boolean).pop();
    const error = lastLine ?? (result.code === null ? "timed out" : `ssh exited with code ${result.code}`);
    saveRemoteHost({ name: host.name, status: "unreachable", error, seenAt: null, info: null });
  }));
}
