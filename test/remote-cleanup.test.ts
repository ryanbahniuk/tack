import { expect, test } from "bun:test";
import type { AgentRow } from "../src/db";
import type { TackConfig } from "../src/config/schema";
import { cleanupRemoteAgents } from "../src/agent/remote-cleanup";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";
import type { AgentExecInput } from "../src/remote/frames";

test("cleanup sends one request per remote host and ignores a transport failure", async () => {
  const agents = [{ placement: "remote", placement_host: "box" }, { placement: "remote", placement_host: "box" }, { placement: "remote", placement_host: "down" }, { placement: "local", placement_host: null }] as AgentRow[];
  const config = { hosts: [{ name: "box", ssh: "box" }, { name: "down", ssh: "down" }] } as TackConfig;
  const frames: AgentExecInput[] = [];
  await cleanupRemoteAgents("ses_a", agents, config, host => {
    if (host.name === "down") throw new Error("offline");
    return { send: frame => frames.push(frame), next: async () => ({ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: {} }), close: () => {} };
  });
  expect(frames.map(frame => frame.type)).toEqual(["hello", "cleanup"]);
  expect(frames[1]).toEqual({ type: "cleanup", sessionId: "ses_a" });
});

test("cleanup also reaches hosts[0] when it runs GitHub duties, even with no remote agents", async () => {
  const config = { hosts: [{ name: "box", ssh: "box", duties: { github: true } }, { name: "other", ssh: "other" }] } as TackConfig;
  const frames: AgentExecInput[] = [];
  await cleanupRemoteAgents("ses_a", [], config, () => ({ send: frame => frames.push(frame), next: async () => ({ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: {} }), close: () => {} }));
  expect(frames.map(frame => frame.type)).toEqual(["hello", "cleanup"]);
});
