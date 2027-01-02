import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readArtifact } from "../src/artifacts/store";
import type { Model, TackConfig } from "../src/config/schema";
import {
  assignPrFeedback, createAgent, createSession, deleteSession, getDb, getSessionFeedCursor, insertPrFeedback, listSessionEvents,
  listSessionPrs, setSessionResumeRef, upsertSessionPr, type SessionEventRow,
} from "../src/db";
import { prepareAgent, runAgent } from "../src/agent/execute";
import { createCoordinationServer } from "../src/mcp/coordination-server";
import { createSupervisorServer } from "../src/mcp/supervisor-server";
import { runOpsServer } from "../src/mcp/ops-server";
import { ingestSupervisorTranscript } from "../src/monitor/supervisor-feed";
import { finishPrFixRun, recordPrFixRunStarted } from "../src/prwatch/watch";
import { isSandboxDenial } from "../src/session/events";
import { supervisorCwd } from "../src/paths";
import { claudeTranscriptPath } from "../src/runtimes/claude-paths";
import { ClaudeRuntime } from "../src/runtimes/claude";
import * as availability from "../src/runtimes/availability";
import * as resolution from "../src/runtimes/resolve";
import * as worktrees from "../src/worktree/worktree";
import type { AgentEvent } from "../src/runtimes/types";
import { McpServer as Server } from "@modelcontextprotocol/sdk/server/mcp.js";

const sessions: string[] = [];
const clients: Client[] = [];
const dirs: string[] = [];
const mocks: Array<{ mockRestore(): void }> = [];
afterEach(async () => {
  for (const m of mocks.splice(0).reverse()) m.mockRestore();
  for (const c of clients.splice(0)) await c.close();
  for (const id of sessions.splice(0)) deleteSession(id);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newSession(input: Parameters<typeof createSession>[0] = {}) {
  const session = createSession(input);
  sessions.push(session.id);
  return session;
}
async function connect(server: McpServer) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "events-test", version: "1" });
  clients.push(client);
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}
const brief = (e: SessionEventRow) => ({ source: e.source, type: e.type, agent: e.agent_id, summary: e.summary });
const model: Model = { key: "opus", id: "claude-opus", runtime: "claude", provider: "anthropic", name: "Opus", version: "1" };
const config = {
  models: [model], projects: [{ name: "app", path: "/tmp", description: "App" }], roles: { agent: ["opus"], supervisor: ["opus"], summary: ["opus"] },
  prWatch: { enabled: false },
  personas: [
    { name: "builder", description: "Build", model: ["opus"], runtime: "claude", permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
    { name: "monitor", description: "Watch", model: ["opus"], runtime: "claude", permissions: { access: "read", canOpenPr: false, network: "none" } },
  ],
} as unknown as TackConfig;

test("the denial heuristic matches sandbox and permission denials on failed results only", () => {
  for (const preview of [
    "cp: /etc/hosts: Operation not permitted",
    "bash: /Users/me/.ssh/id: Permission denied",
    "Error: EACCES: permission denied, open '/x'",
    "mkdir: /private/var: Read-only file system",
    "The sandbox denied network access to github.com",
    "Blocked by hook: write outside worktree",
    "<sandbox_violations>deny file-write</sandbox_violations>",
    "Permission to use Bash has been denied.",
    "Claude requested permissions to use WebFetch, but you haven't granted it yet.",
    "error: An internal error occurred (CouldntReadCurrentDirectory)",
  ]) expect(isSandboxDenial(false, preview)).toBe(true);
  for (const preview of ["Tests failed: 3 of 10", "TypeError: undefined is not a function", "file not found", ""])
    expect(isSandboxDenial(false, preview)).toBe(false);
  expect(isSandboxDenial(true, "Operation not permitted")).toBe(false);
});

test("runAgent records prompt, tool calls with full input, results, denials, text, output, diff and status", async () => {
  const session = newSession();
  const agent = prepareAgent({ session, project: config.projects[0]!, model, prompt: "Do the task", persona: "builder" });
  mocks.push(spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }));
  mocks.push(spyOn(resolution, "resolveRuntime").mockReturnValue({ kind: "claude", bin: "claude", version: "test", policy: "off", satisfied: true }));
  mocks.push(spyOn(worktrees, "acquirePrimaryForBranch").mockReturnValue({ repo: "/tmp", path: "/tmp", branch: "b", base: "HEAD" }));
  mocks.push(spyOn(worktrees, "worktreeDiff").mockReturnValue("diff --git a/x b/x\n+x\n"));
  mocks.push(spyOn(ClaudeRuntime.prototype, "run").mockImplementation(async function* (): AsyncGenerator<AgentEvent> {
    yield { type: "session", ref: "conv" };
    yield { type: "text", text: "Looking around" };
    yield { type: "tool_call", tool: "Bash", input: { command: "cat ~/.aws/credentials", description: "read" } };
    yield { type: "tool_result", tool: "Bash", ok: false, preview: "cat: Operation not permitted" };
    yield { type: "tool_result", tool: "Read", ok: true, preview: "contents" };
    yield { type: "done", ok: true, summary: "Finished" };
  }));
  for await (const _ of runAgent(agent.id, config)) {}
  const events = listSessionEvents(session.id, { agentId: agent.id });
  expect(events.map(e => e.type)).toEqual(["status", "status", "prompt", "text", "tool_call", "tool_result", "denial", "tool_result", "output", "status", "diff", "status"]);
  expect(events[0]!.summary).toContain("placement: local");
  expect(events.every(e => e.source === "agent")).toBe(true);
  const call = events.find(e => e.type === "tool_call")!;
  expect(call.summary).toBe("Bash: cat ~/.aws/credentials");
  expect(JSON.parse(readArtifact(call.body_ref))).toEqual({ tool: "Bash", input: { command: "cat ~/.aws/credentials", description: "read" } });
  expect(readArtifact(events.find(e => e.type === "prompt")!.body_ref)).toBe("Do the task");
  expect(readArtifact(events.find(e => e.type === "diff")!.body_ref)).toContain("+x");
  expect(events.at(-1)!.summary).toBe(`${agent.id} done`);
});

test("every supervisor tool call is recorded with its arguments and result or error, without changing the result", async () => {
  const session = newSession();
  const client = await connect(createSupervisorServer(session.id, config, join(tmpdir(), "tack-missing-config.ts")));
  const listed = await client.callTool({ name: "list_projects", arguments: {} });
  expect(JSON.parse((listed.content as Array<{ text: string }>)[0]!.text)[0].name).toBe("app");
  const refused = await client.callTool({ name: "spawn_agent", arguments: { project: "app", prompt: "Go", persona: "builder" } });
  expect(refused.isError).toBe(true);
  const events = listSessionEvents(session.id, { types: ["tool_call"] });
  expect(events.map(brief)).toEqual([
    { source: "supervisor", type: "tool_call", agent: null, summary: expect.stringMatching(/^list_projects: \[ \{ "name": "app"/) },
    { source: "supervisor", type: "tool_call", agent: null, summary: expect.stringMatching(/^spawn_agent failed: Plan not approved yet/) },
  ]);
  expect(JSON.parse(readArtifact(events[1]!.body_ref))).toMatchObject({ tool: "spawn_agent", args: { project: "app", prompt: "Go", persona: "builder" }, ok: false });
});

test("shared-context sets and amendment proposals and resolutions are recorded", async () => {
  const session = newSession();
  const worker = createAgent({ sessionId: session.id, projectName: "app", persona: "builder" });
  const supervisor = await connect(createSupervisorServer(session.id, config, join(tmpdir(), "tack-missing-config.ts")));
  await supervisor.callTool({ name: "set_shared_context", arguments: { body: "CONTRACT v1" } });
  const agent = await connect(createCoordinationServer(session.id, worker.id, { amendment: { waitMs: 0 } }).server);
  const reply = await agent.callTool({ name: "propose_amendment", arguments: { proposal: "Use v2" } });
  const id = (reply.content as Array<{ text: string }>)[0]!.text.match(/amd_[0-9a-f]+/)![0];
  await supervisor.callTool({ name: "resolve_amendment", arguments: { id, decision: "accept", note: "ok", newContext: "CONTRACT v2" } });
  const events = listSessionEvents(session.id).filter(e => e.source !== "supervisor");
  expect(events.map(brief)).toEqual([
    { source: "shared_context", type: "message", agent: null, summary: "shared contract v1 set: CONTRACT v1" },
    { source: "amendment", type: "message", agent: worker.id, summary: `amendment ${id} proposed: Use v2` },
    { source: "amendment", type: "message", agent: null, summary: `amendment ${id} accepted (contract v2): ok` },
    { source: "shared_context", type: "message", agent: null, summary: "shared contract v2 set: CONTRACT v2" },
  ]);
});

test("PR feedback decisions and PR-fix run start and finish are recorded", async () => {
  const session = newSession();
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/o/r/pull/7", projectName: "app", number: 7, state: "open", headBranch: "h" });
  const pr = listSessionPrs(session.id)[0]!;
  const fix = createAgent({ sessionId: session.id, projectName: "app", sessionPrId: pr.id, fixOrigin: "supervisor" });
  const item = insertPrFeedback({ sessionPrId: pr.id, sourceId: "RT_1", sourceKind: "review_thread", url: "https://github.com/o/r/pull/7#c1" });
  assignPrFeedback([item.id], fix.id);
  recordPrFixRunStarted(pr, { origin: "supervisor", conflict: false }, { agent: fix, lineage: "fresh", items: 1 });
  const agent = await connect(createCoordinationServer(session.id, fix.id).server);
  const reported = await agent.callTool({ name: "report_pr_feedback", arguments: { items: [{ sourceId: "RT_1", decision: "fixed", reply: "Renamed it" }] } });
  expect(reported.isError).not.toBe(true);
  finishPrFixRun(fix, "pushed", "0123456789abcdef");
  expect(listSessionEvents(session.id).map(brief)).toEqual([
    { source: "pr_fix_run", type: "status", agent: fix.id, summary: "fix run started on PR #7 (supervisor, fresh, 1 item(s))" },
    { source: "pr_feedback", type: "message", agent: fix.id, summary: "RT_1 fixed: Renamed it" },
    { source: "pr_fix_run", type: "status", agent: fix.id, summary: "fix run finished: pushed (0123456789ab)" },
  ]);
});

test("ops actions that target a session are recorded; read-only ops are not", async () => {
  const session = newSession();
  mocks.push(spyOn(Server.prototype, "connect").mockResolvedValue());
  const register = spyOn(Server.prototype, "registerTool");
  mocks.push(register);
  await runOpsServer();
  const handlers = new Map(register.mock.calls.map(c => [c[0], c[2] as unknown as (args: unknown, extra: unknown) => Promise<unknown>]));
  await handlers.get("hold_session")!({ sessionId: session.id }, {});
  await handlers.get("show_session")!({ sessionId: session.id }, {});
  expect(listSessionEvents(session.id).map(brief)).toEqual([{ source: "ops", type: "tool_call", agent: null, summary: 'ops hold_session: "ok"' }]);
});

test("a Claude supervisor's transcript is tailed into the feed from a saved read position", () => {
  const home = mkdtempSync(join(tmpdir(), "tack-home-")); dirs.push(home);
  const session = newSession({ runtime: "claude" } as Parameters<typeof createSession>[0]);
  getDb().prepare("UPDATE sessions SET runtime = 'claude' WHERE id = ?").run(session.id);
  setSessionResumeRef(session.id, "conv-1");
  const path = claudeTranscriptPath(supervisorCwd(session.id), "conv-1", home);
  mkdirSync(join(path, ".."), { recursive: true });
  const line = (content: unknown[]) => JSON.stringify({ type: "assistant", message: { content } }) + "\n";
  writeFileSync(path, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n" +
    line([{ type: "text", text: "Planning the work" }, { type: "tool_use", name: "mcp__tack-supervisor__spawn_agent", input: { project: "app" } }]) +
    line([{ type: "text", text: "partial" }]).slice(0, 20));
  expect(ingestSupervisorTranscript(session.id, { home })).toBe(2);
  expect(listSessionEvents(session.id).map(brief)).toEqual([
    { source: "supervisor", type: "message", agent: null, summary: "Planning the work" },
    { source: "supervisor", type: "message", agent: null, summary: 'tool_use mcp__tack-supervisor__spawn_agent {"project":"app"}' },
  ]);
  expect(ingestSupervisorTranscript(session.id, { home })).toBe(0);
  appendFileSync(path, "\n" + line([{ type: "text", text: "Done" }]));
  expect(ingestSupervisorTranscript(session.id, { home })).toBe(1);
  expect(listSessionEvents(session.id).at(-1)!.summary).toBe("Done");
  expect(Number(getSessionFeedCursor(session.id, "supervisor_transcript:conv-1"))).toBeGreaterThan(0);
});

test("a monitor attached late starts the supervisor transcript at its end instead of replaying the backlog", () => {
  const home = mkdtempSync(join(tmpdir(), "tack-home-")); dirs.push(home);
  const session = newSession();
  getDb().prepare("UPDATE sessions SET runtime = 'claude' WHERE id = ?").run(session.id);
  setSessionResumeRef(session.id, "conv-2");
  const path = claudeTranscriptPath(supervisorCwd(session.id), "conv-2", home);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "old" }] } }) + "\n");
  expect(ingestSupervisorTranscript(session.id, { home, startAtEnd: true })).toBe(0);
  appendFileSync(path, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "new" }] } }) + "\n");
  expect(ingestSupervisorTranscript(session.id, { home, startAtEnd: true })).toBe(1);
  expect(listSessionEvents(session.id).map(e => e.summary)).toEqual(["new"]);
});

test("a Codex supervisor's transcript is not tailed; its tool calls reach the feed through the supervisor MCP server", () => {
  const session = newSession();
  getDb().prepare("UPDATE sessions SET runtime = 'codex' WHERE id = ?").run(session.id);
  setSessionResumeRef(session.id, "thread-1");
  const home = mkdtempSync(join(tmpdir(), "tack-home-")); dirs.push(home);
  expect(ingestSupervisorTranscript(session.id, { home })).toBe(0);
  expect(listSessionEvents(session.id)).toEqual([]);
});
