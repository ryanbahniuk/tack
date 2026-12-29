import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gateRelay, relayRequest, startAgentRelaySocket } from "../src/remote/relay";

test("relay forwards allowlisted tools and runs tasks on the box", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-relay-")), path = join(dir, "relay.sock");
  const forwarded: unknown[] = [], tasks: unknown[] = [];
  const server = await startAgentRelaySocket(path, {
    forward: async request => { forwarded.push(request); return { value: "forwarded" }; },
    runTask: async args => { tasks.push(args); return { value: "box" }; },
  });
  try {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await relayRequest(path, { method: "coord", tool: "read_shared_context", args: {} })).toEqual({ value: "forwarded" });
    expect(await relayRequest(path, { method: "coord", tool: "run_task", args: { command: "bun test" } })).toEqual({ value: "box" });
    await expect(relayRequest(path, { method: "coord", tool: "stop_session", args: {} })).rejects.toThrow("not allowed");
    expect(forwarded).toHaveLength(1);
    expect(tasks).toEqual([{ command: "bun test" }]);
    expect(await gateRelay(path, "{}")).toEqual({ code: 2, message: "gate relay error: action needs human approval" });
  } finally { await server.close(); rmSync(dir, { recursive: true, force: true }); }
  expect((await gateRelay(path, "{}" )).code).toBe(2);
});

test("box task uses its supplied worktree and command allowlist without local agent state", async () => {
  const { runAgentTask } = await import("../src/agent/task");
  const dir = mkdtempSync(join(tmpdir(), "agent-task-box-"));
  let cwd = "";
  try {
    const result = await runAgentTask("ses_box", "agt_box", "bun test", {
      loadConfig: async () => { throw new Error("must not load local config"); },
      logPath: join(dir, "task.log"),
      box: { worktreePath: dir, access: "write", network: "sandbox", unsandboxedCommands: ["bun test"] },
      spawn: (_argv, options) => { cwd = options.cwd; return { exited: Promise.resolve({ exitCode: 0 }), kill: () => {} }; },
    });
    expect(result.exitCode).toBe(0);
    expect(cwd).toBe(dir);
    await expect(runAgentTask("ses_box", "agt_box", "bun test", {
      loadConfig: async () => { throw new Error("must not load local config"); },
      logPath: join(dir, "task.log"),
      box: { worktreePath: dir, access: "write", network: "none", unsandboxedCommands: ["bun test"] },
    })).rejects.toThrow("network access is disabled");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("relayed MCP tools use the coordination schemas and send calls through the relay", async () => {
  const { createCoordinationServer } = await import("../src/mcp/coordination-server");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const calls: unknown[] = [];
  const coordination = createCoordinationServer("ses_remote", "agt_remote", {
    fixer: true,
    relay: async (name, args) => { calls.push({ name, args }); return { content: [{ type: "text", text: "ok" }] }; },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  try {
    await Promise.all([coordination.server.connect(serverTransport), client.connect(clientTransport)]);
    const tools = await client.listTools();
    expect(tools.tools.map(tool => tool.name)).toContain("report_pr_feedback");
    await client.callTool({ name: "read_shared_context", arguments: {} });
    await client.callTool({ name: "run_task", arguments: { command: "bun test" } });
    expect(calls).toEqual([{ name: "read_shared_context", args: {} }, { name: "run_task", args: { command: "bun test" } }]);
  } finally { await client.close(); await coordination.server.close(); coordination.cleanup(); }
});

test("laptop coordination dispatch requires the runner's session and allowlisted tool", async () => {
  const { createAgent, createSession, deleteSession } = await import("../src/db");
  const { callCoordinationTool } = await import("../src/mcp/coordination-server");
  const session = createSession({});
  try {
    const agent = createAgent({ sessionId: session.id, projectName: "app" });
    const result = await callCoordinationTool(session.id, agent.id, "read_shared_context", {});
    expect(result.content[0]?.text).toBe("(no shared context yet)");
    await expect(callCoordinationTool("wrong", agent.id, "read_shared_context", {})).rejects.toThrow("agent in this session");
    await expect(callCoordinationTool(session.id, agent.id, "run_task", { command: "bun test" })).rejects.toThrow("not allowed");
  } finally { deleteSession(session.id); }
});

test("gate relay hidden command fails closed without a socket", () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/tack.ts"), "__gate-relay", join(tmpdir(), "missing-tack-relay.sock")], {
    stdin: new TextEncoder().encode('{}'), stdout: "pipe", stderr: "pipe", env: process.env,
  });
  expect(result.exitCode).toBe(2);
  expect(result.stdout.toString()).toBe("");
});

test("hidden agent relay serves shared schemas over stdio and forwards through the socket", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const dir = mkdtempSync(join(tmpdir(), "agent-relay-cli-")), socket = join(dir, "relay.sock");
  const forwarded: unknown[] = [], tasks: unknown[] = [];
  const server = await startAgentRelaySocket(socket, {
    fixer: true,
    forward: async request => { forwarded.push(request); return { content: [{ type: "text", text: "forwarded" }] }; },
    runTask: async args => { tasks.push(args); return { content: [{ type: "text", text: "box" }] }; },
  });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dir, "../bin/tack.ts"), "__agent-relay", socket], env: process.env as Record<string, string>, stderr: "pipe" });
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain("report_pr_feedback");
    expect((await client.callTool({ name: "read_shared_context", arguments: {} })).content).toEqual([{ type: "text", text: "forwarded" }]);
    expect((await client.callTool({ name: "run_task", arguments: { command: "bun test" } })).content).toEqual([{ type: "text", text: "box" }]);
    expect(forwarded).toEqual([{ method: "coord", tool: "read_shared_context", args: {} }]);
    expect(tasks).toEqual([{ command: "bun test" }]);
  } finally { await client.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
});
