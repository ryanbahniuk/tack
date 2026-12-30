import type { HostConfig } from "../config/schema";
import { saveRemoteHost } from "../db";
import { sshAgentTransport, type RemoteTransport } from "../agent/remote-backend";
import { incompatibility, REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "./protocol";
import type { AgentExecOutput } from "./frames";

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

export async function pingAgentHosts(hosts: HostConfig[], transport: AgentTransportFactory = quietTransport): Promise<void> {
  await Promise.all(hosts.map(async host => {
    try {
      const hello = await helloHost(host, transport);
      saveRemoteHost({ name: host.name, status: "ok", error: null, seenAt: new Date().toISOString(), info: { ...hello, tackHome: "", projects: [] } });
    } catch (error) {
      saveRemoteHost({ name: host.name, status: "unreachable", error: error instanceof Error ? error.message : String(error), seenAt: null, info: null });
    }
  }));
}
