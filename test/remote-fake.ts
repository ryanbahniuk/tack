import type { HostConfig } from "../src/config/schema";
import type { AgentTransportFactory } from "../src/remote/health";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";

export const host = (name: string): HostConfig => ({ name, ssh: name });
export function fakeHello(options: { protocolVersion?: number; claude?: boolean; codex?: boolean; down?: boolean } = {}): AgentTransportFactory {
  return () => {
    if (options.down) throw new Error("offline");
    return { send: () => {}, next: async () => ({ type: "hello", protocolVersion: options.protocolVersion ?? REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { ...(options.claude ? { claude: "1" } : {}), ...(options.codex ? { codex: "1" } : {}) } }), close: () => {} };
  };
}
