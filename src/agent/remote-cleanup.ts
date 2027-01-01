import type { AgentRow } from "../db";
import type { TackConfig } from "../config/schema";
import { loadConfig } from "../config/load";
import { sshAgentTransport, type RemoteTransport } from "./remote-backend";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../remote/protocol";

export async function cleanupRemoteAgents(sessionId: string, agents: AgentRow[], config?: TackConfig | null, transport: typeof sshAgentTransport = sshAgentTransport): Promise<void> {
  const names = new Set(agents.filter(agent => agent.placement === "remote" && agent.placement_host).map(agent => agent.placement_host!));
  const resolved = config ?? await loadConfig().catch(() => null);
  if (!resolved) return;
  const first = resolved.hosts?.[0];
  if (first?.duties?.github) names.add(first.name);
  if (!names.size) return;
  await Promise.all([...names].map(async name => {
    const host = resolved.hosts?.find(item => item.name === name);
    if (!host) return;
    let channel: RemoteTransport | undefined;
    try {
      channel = transport(host);
      channel.send({ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const reply = await Promise.race([channel.next(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5000); timer.unref(); })]);
      if (timer) clearTimeout(timer);
      if (reply?.type !== "hello") return;
      channel.send({ type: "cleanup", sessionId });
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, 250); timer.unref(); });
    } catch {} finally { channel?.close(); }
  }));
}
