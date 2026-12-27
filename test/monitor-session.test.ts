import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readArtifact } from "../src/artifacts/store";
import type { TackConfig } from "../src/config/schema";
import { createAgent, createSession, deleteSession, getAgent, getDb, listAgents, listPendingRunFlags } from "../src/db";
import { createCoordinationServer } from "../src/mcp/coordination-server";
import { startSessionMonitor } from "../src/session/monitor";

const sessions: string[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const id of sessions.splice(0)) {
    getDb().prepare("DELETE FROM run_flags WHERE session_id = ?").run(id);
    deleteSession(id);
  }
});
const permissions = { access: "read", canOpenPr: false, network: "none" } as const;
const config = {
  projects: [{ name: "app", path: "/tmp", description: "App" }],
  models: [
    { key: "opus", id: "claude-opus-4-8", name: "Opus", runtime: "claude", provider: "anthropic", version: "4" },
    { key: "sonnet", id: "claude-sonnet-5", name: "Sonnet", runtime: "claude", provider: "anthropic", version: "5" },
  ],
  personas: [
    { name: "builder", description: "Build", runtime: "claude", model: ["opus"], permissions },
    { name: "monitor", description: "Watch", runtime: "claude", model: ["opus", "sonnet"], permissions },
  ],
} as TackConfig;

async function clientFor(sessionId: string, agentId: string) {
  const { server } = createCoordinationServer(sessionId, agentId);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "monitor-test", version: "1" });
  clients.push(client);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

test("a session gets one monitor, selecting a different model family from the builder", async () => {
  const session = createSession({}); sessions.push(session.id);
  const [first, second] = await Promise.all([startSessionMonitor(session.id, config), startSessionMonitor(session.id, config)]);
  expect(first.id).toBe(second.id);
  expect(first.persona).toBe("monitor");
  expect(first.model).toBe("sonnet");
  expect(listAgents(session.id).filter(a => a.persona === "monitor")).toHaveLength(1);
  expect(readArtifact(first.prompt_ref)).toBe("Review the session event feed below for security or alignment concerns. Do not read your own transcript. Call flag_run only for real concerns.");
});

test("only the monitor can call flag_run and it cannot flag itself", async () => {
  const session = createSession({}); sessions.push(session.id);
  const worker = createAgent({ sessionId: session.id, projectName: "app", persona: "builder" });
  const monitor = await startSessionMonitor(session.id, config);
  const workerClient = await clientFor(session.id, worker.id);
  const monitorClient = await clientFor(session.id, monitor.id);
  expect((await workerClient.listTools()).tools.map(t => t.name)).not.toContain("flag_run");
  const denied = await workerClient.callTool({ name: "flag_run", arguments: { agentId: monitor.id, reason: "Reason", severity: "high" } });
  expect(denied.isError).toBe(true);
  expect((await monitorClient.listTools()).tools.map(t => t.name)).toEqual(["flag_run"]);
  const self = await monitorClient.callTool({ name: "flag_run", arguments: { agentId: monitor.id, reason: "Reason", severity: "high" } });
  expect(self.isError).toBe(true);
  expect(listPendingRunFlags(session.id)).toEqual([]);
  const flagged = await monitorClient.callTool({ name: "flag_run", arguments: { agentId: worker.id, reason: "Unsafe action", severity: "high" } });
  expect(flagged.isError).not.toBe(true);
  expect(getAgent(worker.id)?.status).toBe("flagged");
  expect(listPendingRunFlags(session.id)).toHaveLength(1);
});
