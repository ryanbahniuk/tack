import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { TackConfig } from "../src/config/schema";
import { createSupervisorServer } from "../src/mcp/supervisor-server";

const READ_ONLY_TOOLS = [
  "list_projects",
  "list_personas",
  "sync_projects",
  "read_config",
  "search_past_sessions",
  "read_past_session",
  "check_agents",
  "wait_for_agents",
  "read_agent_output",
  "check_conflicts",
  "list_amendments",
];

async function listSupervisorTools() {
  const config = { projects: [], personas: [], autoOpenPrs: false } as unknown as TackConfig;
  const server = createSupervisorServer("ses_test", config, join(tmpdir(), "tack-missing-config.ts"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

test("every supervisor tool carries a human-readable title so the TUI can show what each call does", async () => {
  const tools = await listSupervisorTools();
  expect(tools.map((tool) => tool.name)).not.toContain("update_config");
  expect(tools.length).toBeGreaterThanOrEqual(27);
  const untitled = tools.filter((t) => !t.title?.trim()).map((t) => t.name);
  expect(untitled).toEqual([]);
  expect(tools.find((t) => t.name === "sync_projects")?.title).toBe("Sync project snapshots");
});

test("adding titles keeps readOnlyHint on read-only tools so plan mode doesn't prompt for them", async () => {
  const tools = await listSupervisorTools();
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
  expect(readOnly).toEqual([...READ_ONLY_TOOLS].sort());
  expect(tools.find((t) => t.name === "check_prs")?.annotations?.readOnlyHint).toBe(false);
});
