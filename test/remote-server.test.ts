import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { writeSharedContext } from "../src/artifacts/store";
import { addSharedContext, createAgent, createSession, deleteSession, listMirrorAgents, listMirrorPrs, listMirrorSessions, listRemoteHosts, setAgentPid, setAgentWorktree, upsertSessionPr } from "../src/db";
import { createRemoteServer } from "../src/remote/mcp-server";
import { REMOTE_TOOLS } from "../src/remote/protocol";
import { TACK_HOME } from "../src/paths";
import { RemoteMirror } from "../src/remote/mirror";
import { clearMirror } from "./remote-fake";

const created: string[] = [];
afterAll(() => created.forEach(deleteSession));

async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createRemoteServer().connect(b);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(a);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    return result.isError ? { error: text } : JSON.parse(text);
  };
  return { client, call };
}

test("the remote tool list is exactly the allowlist, all read-only", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual([...REMOTE_TOOLS].sort());
  expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
  await client.close();
});

test("reads return session data without host-local paths or pids, scoped to the session", async () => {
  const session = createSession({ title: "remote me" });
  const other = createSession({});
  created.push(session.id, other.id);
  const agent = createAgent({ sessionId: session.id, projectName: "app" });
  setAgentWorktree(agent.id, "/secret/worktree", "branch-a");
  setAgentPid(agent.id, 4242);
  addSharedContext({ sessionId: session.id, bodyRef: writeSharedContext(session.id, 1, "the contract"), authoredBy: "supervisor" });
  const { client, call } = await connect();

  expect(await call("get_server_info")).toMatchObject({ protocolVersion: 1, tackHome: TACK_HOME });
  expect((await call("list_sessions")).sessions.map((s: { id: string }) => s.id)).toContain(session.id);
  expect(await call("get_session", { session_id: session.id })).toMatchObject({ title: "remote me", live: false });
  const listed = await call("list_agents", { session_id: session.id });
  expect(listed.agents[0]).toMatchObject({ id: agent.id, branch: "branch-a" });
  expect(JSON.stringify(listed)).not.toContain("/secret/worktree");
  expect(JSON.stringify(listed)).not.toContain("4242");
  expect(await call("get_agent", { session_id: session.id, agent_id: agent.id })).toMatchObject({ project_name: "app" });
  expect(await call("read_agent_status", { session_id: session.id, agent_id: agent.id })).toMatchObject({ status: "pending" });
  expect((await call("get_agent", { session_id: other.id, agent_id: agent.id })).error).toContain("Unknown agent");
  expect(await call("read_shared_context", { session_id: session.id })).toMatchObject({ version: 1, body: "the contract" });
  expect(await call("list_prs", { session_id: session.id })).toEqual({ prs: [] });
  expect((await call("read_pr_feedback", { session_id: session.id, pr_id: "nope" })).error).toContain("Unknown PR");
  await client.close();
});

test("the mirror accepts what the real server returns", async () => {
  const session = createSession({ title: "round\u001b[2Jtrip" });
  created.push(session.id);
  const agent = createAgent({ sessionId: session.id, projectName: "app" });
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/a/b/pull/1", number: 1 });
  const mirror = new RemoteMirror([{ name: "loop", ssh: "loop" }], {
    transport: () => {
      const [client, remote] = InMemoryTransport.createLinkedPair();
      void createRemoteServer().connect(remote);
      return client;
    },
  });
  await mirror.poll();
  expect(listRemoteHosts().find((h) => h.name === "loop")).toMatchObject({ status: "ok", sync_error: null });
  expect(listMirrorSessions().find((s) => s.id === session.id)).toMatchObject({ title: "round [2Jtrip", sync_error: null });
  expect(listMirrorAgents("loop", session.id).map((a) => a.id)).toEqual([agent.id]);
  expect(listMirrorPrs("loop", session.id).map((p) => p.number)).toEqual([1]);
  await mirror.close();
  clearMirror();
});

test("`tack __remote-mcp` writes only MCP frames to stdout", async () => {
  const child = spawn(process.execPath, [join(import.meta.dir, "..", "bin", "tack.ts"), "__remote-mcp"], {
    env: { ...process.env, TACK_HOME: join(TACK_HOME, "remote-stdio") },
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "list_sessions", arguments: {} } });
  send({ id: 3, method: "tools/call", params: { name: "get_server_info", arguments: {} } });
  child.stdin.end();
  await new Promise((resolve) => child.on("close", resolve));
  const lines = stdout.split("\n").filter(Boolean);
  expect(lines.map((line) => JSON.parse(line)).map((m) => [m.jsonrpc, m.id])).toEqual([["2.0", 1], ["2.0", 2], ["2.0", 3]]);
}, 30_000);

test("artifact resources are scoped and capped without exposing local paths", async () => {
  const session = createSession({ title: "artifacts" });
  const other = createSession({});
  created.push(session.id, other.id);
  const agent = createAgent({ sessionId: session.id, projectName: "app" });
  addSharedContext({ sessionId: session.id, bodyRef: writeSharedContext(session.id, 1, "x".repeat(1024 * 1024 + 100)), authoredBy: "supervisor" });
  const { client } = await connect();
  const uri = `tack://box/sessions/${session.id}/shared-context/1`;
  const result = await client.readResource({ uri });
  const content = result.contents[0]!;
  expect(content.uri).toBe(uri);
  expect("text" in content && typeof content.text === "string" && Buffer.byteLength(content.text)).toBeLessThanOrEqual(1024 * 1024);
  expect("text" in content && content.text).toEndWith("[truncated]");
  expect(JSON.stringify(result)).not.toContain(TACK_HOME);
  await expect(client.readResource({ uri: `tack://box/sessions/${other.id}/agents/${agent.id}/prompt` })).rejects.toThrow();
  await client.close();
});
