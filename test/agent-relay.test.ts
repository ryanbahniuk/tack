import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gateRelay, relayRequest, startAgentRelaySocket } from "../src/remote/relay";

test("relay forwards allowlisted tools and runs tasks on the box", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-relay-")), path = join(dir, "relay.sock");
  const forwarded: unknown[] = [], tasks: unknown[] = [];
  const server = await startAgentRelaySocket(path, {
    coord: async (tool, args) => { forwarded.push({ tool, args }); return { value: "forwarded" }; },
    gate: () => ({ code: 0 }),
    runTask: async args => { tasks.push(args); return { value: "box" }; },
  });
  try {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await relayRequest(path, { method: "coord", tool: "read_shared_context", args: {} })).toEqual({ value: "forwarded" });
    expect(await relayRequest(path, { method: "coord", tool: "run_task", args: { command: "bun test" } })).toEqual({ value: "box" });
    await expect(relayRequest(path, { method: "coord", tool: "stop_session", args: {} })).rejects.toThrow("not allowed");
    expect(forwarded).toHaveLength(1);
    expect(tasks).toEqual([{ command: "bun test" }]);
    expect(await gateRelay(path, "{}")).toEqual({ code: 0 });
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
    coord: async (tool, args) => { forwarded.push({ method: "coord", tool, args }); return { content: [{ type: "text", text: "forwarded" }] }; },
    gate: () => ({ code: 0 }),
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

test("box coordination answers from the spec, surfaces amendment verdicts on the next read and journals reports", async () => {
  const { BoxCoordination } = await import("../src/remote/box-coordination");
  const { runSpec } = await import("./remote-spec-fixture");
  const dir = mkdtempSync(join(tmpdir(), "box-coordination-")), journaled: Array<[string, unknown]> = [];
  try {
    const box = new BoxCoordination(runSpec(), dir, (record, data) => journaled.push([record, data]));
    expect((await box.call("read_shared_context", {})).content[0]!.text).toBe("the contract");
    expect(JSON.parse((await box.call("list_agents", {})).content[0]!.text)).toHaveLength(1);
    expect((await box.call("propose_amendment", { proposal: "change X" })).content[0]!.text)
      .toBe("Amendment recorded (pending supervisor review). Continue with the current contract meanwhile.");
    const id = (journaled[0]![1] as { id: string }).id;
    box.addVerdict({ id, status: "accepted", note: "ok", revised: "yes" });
    box.refresh("the revised contract", []);
    const next = (await box.call("read_shared_context", {})).content[0]!.text;
    expect(next).toContain(`Amendment ${id} (change X) accepted`);
    expect(next).toContain("the revised contract");
    expect((await box.call("read_shared_context", {})).content[0]!.text).toBe("the revised contract");
    await box.call("report_pr", { title: "Add X", body: "Body", slug: "add-x" });
    expect(journaled.at(-1)).toEqual(["pr_report", { title: "Add X", body: "Body", slug: "add-x" }]);
    await expect(box.call("report_review", {})).rejects.toThrow("only available to review agents");
    await expect(box.call("run_task", {})).rejects.toThrow("not allowed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the box gate reads the box flag store and fails open only for unflagged agents", async () => {
  const { boxGateCheck, createBoxFlag, decideBoxFlag } = await import("../src/remote/flag-store");
  const home = mkdtempSync(join(tmpdir(), "box-gate-"));
  try {
    const raw = JSON.stringify({ tool_name: "Bash" });
    expect(boxGateCheck(raw, "ses_box", "agt_box", home).code).toBe(0);
    const flag = createBoxFlag({ sessionId: "ses_box", agentId: "agt_box", reason: "reads secrets", severity: "high" }, home);
    expect(boxGateCheck(raw, "ses_box", "agt_box", home).code).toBe(2);
    expect(boxGateCheck(raw, "ses_box", "agt_other", home).code).toBe(0);
    decideBoxFlag("ses_box", flag.id, "approve", home);
    expect(boxGateCheck(raw, "ses_box", "agt_box", home).code).toBe(0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
