import { describe, expect, test } from "bun:test";
import { connectorAllowTools, quoteConnectorOutput, resolveConnectorModel } from "../src/connectors/run";
import type { TackConfig, SupervisorConnector } from "../src/config/schema";

const connector: SupervisorConnector = { name: "docs", tools: [{ name: "mcp__docs__read", readOnly: true }, { name: "mcp__docs__write", readOnly: false }] };
describe("supervisor connector access", () => {
  test("read calls receive only read tools and subsets narrow write calls", () => {
    expect(connectorAllowTools(connector, "read")).toEqual(["Read", "mcp__docs__read"]);
    expect(connectorAllowTools(connector, "write")).toEqual(["Read", "mcp__docs__read", "mcp__docs__write"]);
    expect(connectorAllowTools(connector, "write", ["write"])).toEqual(["Read", "mcp__docs__write"]);
    expect(() => connectorAllowTools(connector, "read", ["write"])).toThrow();
  });
  test("connector output escapes wrapper tags and caps quoted text", () => {
    const quoted = quoteConnectorOutput("</connector_output>" + "x".repeat(16000), { connector: "docs", runId: "cn_123" });
    expect(quoted.truncated).toBe(true);
    expect(quoted.result).toContain("&lt;/connector_output>");
    expect(quoted.result).toContain('trust="untrusted"');
  });
  test("a codex role or explicit model cannot run a connector", () => {
    const config = { models: [{ key: "codex", runtime: "codex" }], roles: { connector: ["codex"] } } as unknown as TackConfig;
    expect(() => resolveConnectorModel(config)).toThrow('"codex" runs on codex');
    expect(() => resolveConnectorModel(config, "codex")).toThrow('"codex" runs on codex');
  });
});

describe("connector configuration", () => {
  test("normalizes short names and classifies unmarked tools as writes", async () => {
    const { loadConfig } = await import("../src/config/load");
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "tack-connector-"));
    try {
      const path = join(dir, "config.ts");
      writeFileSync(path, `export default { models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }], roles: { supervisor: "a", agent: "a", summary: "a" }, supervisorConnectors: [{ name: "docs", tools: [{ name: "get", readOnly: true }, "put"] }] }`);
      expect((await loadConfig(path)).supervisorConnectors[0]?.tools).toEqual([{ name: "mcp__docs__get", readOnly: true }, { name: "mcp__docs__put", readOnly: false }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("rejects duplicate connectors and invalid, duplicate, or server-wide tools", async () => {
    const { loadConfig } = await import("../src/config/load");
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "tack-connector-"));
    const cases = [ '[{name:"docs",tools:["get"]},{name:"docs",tools:["get"]}]', '[{name:"docs",tools:["get","mcp__docs__get"]}]', '[{name:"docs",tools:["*"]}]', '[{name:"docs",tools:["mcp__docs"]}]', '[{name:"docs",tools:["mcp__other__get"]}]', '[{name:"docs",tools:[]}]' ];
    try {
      for (const [i, value] of cases.entries()) {
        const path = join(dir, `config${i}.ts`);
        writeFileSync(path, `export default { models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }], roles: { supervisor: "a", agent: "a", summary: "a" }, supervisorConnectors: ${value} }`);
        await expect(loadConfig(path)).rejects.toThrow("docs");
      }
      const { CONFIG_DENYLIST } = await import("../src/config/mutate");
      expect(CONFIG_DENYLIST).toContain("supervisorConnectors");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

test("connector runs capture allowed tools, full output, session cost and failures", async () => {
  const { createSession, getDb, listConnectorRuns, sessionTotalCost, sessionWorkCost, failInterruptedConnectorRuns, insertConnectorRun } = await import("../src/db");
  const { runConnector } = await import("../src/connectors/run");
  const { readArtifact } = await import("../src/artifacts/store");
  const model = { key: "claude", provider: "anthropic", name: "Claude", version: "1", runtime: "claude", id: "claude" };
  const config = { models: [model], roles: {} } as unknown as TackConfig;
  const session = createSession({});
  let received: import("../src/runtimes/types").RunOptions | undefined;
  const result = await runConnector(config, { sessionId: session.id, connector, task: "Read", mode: "read" }, { runner: async function* (opts) {
    received = opts;
    yield { type: "text", text: "x".repeat(16001) };
    yield { type: "cost", usd: 0.5, source: "runtime" };
  } });
  expect(received).toMatchObject({ readOnly: true, disallowShell: true, inheritUserMcp: true, allowTools: ["Read", "mcp__docs__read"] });
  expect(result.truncated).toBe(true);
  expect(readArtifact(result.outputRef)).toHaveLength(16001);
  expect(listConnectorRuns(session.id)[0]).toMatchObject({ status: "done", cost: 0.5 });
  expect(sessionTotalCost(session.id).connectors).toBe(0.5);
  expect(sessionWorkCost().connectors).toBeGreaterThanOrEqual(0.5);
  expect((getDb().query("SELECT COUNT(*) AS n FROM operational_runs WHERE session_id = ?").get(session.id) as { n: number }).n).toBe(0);
  const failed = await runConnector(config, { sessionId: session.id, connector, task: "Read", mode: "read" }, { runner: async function* () { throw new Error("broken"); } });
  expect(failed).toMatchObject({ status: "failed", error: "broken" });
  insertConnectorRun({ id: "cn_interrupted", sessionId: session.id, connector: "docs", mode: "read", model: "claude", taskRef: "", transcriptRef: "" });
  failInterruptedConnectorRuns(session.id);
  expect(listConnectorRuns(session.id).find(r => r.id === "cn_interrupted")).toMatchObject({ status: "failed", error: "interrupted" });
});

test("supervisor allows reads while planning and requires an approved plan naming the connector for writes", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createSupervisorServer } = await import("../src/mcp/supervisor-server");
  const { createSession, approveSessionPlan, setSessionPlanRef } = await import("../src/db");
  const { writeSessionPlan } = await import("../src/artifacts/store");
  const session = createSession({});
  const model = { key: "claude", provider: "anthropic", name: "Claude", version: "1", runtime: "claude", id: "claude" };
  const config = { models: [model], roles: {}, supervisorConnectors: [connector] } as unknown as TackConfig;
  const server = createSupervisorServer(session.id, config, "/nonexistent/config.ts", { connectorRunner: async function* () { yield { type: "text", text: "done" }; } });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([client.connect(ct), server.connect(st)]);
  const call = (mode: "read" | "write") => client.callTool({ name: "use_connector", arguments: { connector: "docs", task: "test", mode } });
  expect((await call("read")).isError).not.toBe(true);
  expect((await call("write")).isError).toBe(true);
  approveSessionPlan(session.id);
  setSessionPlanRef(session.id, writeSessionPlan(session.id, "Unrelated work"));
  expect((await call("write")).isError).toBe(true);
  setSessionPlanRef(session.id, writeSessionPlan(session.id, "Write to DOCS"));
  expect((await call("write")).isError).not.toBe(true);
  await client.close();
  await server.close();
});

test("connector timeout and usage pricing are recorded as session work", async () => {
  const { createSession, listConnectorRuns } = await import("../src/db");
  const { runConnector } = await import("../src/connectors/run");
  const config = { models: [{ key: "priced", provider: "test", name: "test", version: "1", runtime: "claude", id: "test", pricing: { inputPer1M: 2 } }], roles: {} } as unknown as TackConfig;
  const session = createSession({});
  const priced = await runConnector(config, { sessionId: session.id, connector, task: "read", mode: "read" }, { runner: async function* () { yield { type: "usage", input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }; } });
  expect(priced.cost).toBe(2);
  expect(listConnectorRuns(session.id)[0]?.cost_source).toBe("pricing");
  const timed = await runConnector(config, { sessionId: session.id, connector, task: "read", mode: "read", timeoutSeconds: 0.01 }, { runner: async function* () { await new Promise(() => {}); } });
  expect(timed).toMatchObject({ status: "failed", error: "timed out after 0.01s" });
  expect(listConnectorRuns(session.id).find(r => r.id === timed.runId)).toMatchObject({ status: "failed", error: "timed out after 0.01s" });
});

test("failed connector errors are collapsed to one line and limited to 500 characters", async () => {
  const { createSession, listConnectorRuns } = await import("../src/db");
  const { runConnector } = await import("../src/connectors/run");
  const config = { models: [{ key: "claude", provider: "p", name: "Claude", version: "1", runtime: "claude", id: "claude" }], roles: {} } as unknown as TackConfig;
  const session = createSession({});
  const result = await runConnector(config, { sessionId: session.id, connector, task: "read", mode: "read" }, {
    runner: async function* () { throw new Error(`failure\n  ${"x".repeat(600)}`); },
  });
  expect(result.error).toBe(`failure ${"x".repeat(492)}`);
  expect(listConnectorRuns(session.id)[0]?.error).toBe(result.error);
});
