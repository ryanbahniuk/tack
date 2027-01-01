import { afterEach, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readArtifact } from "../src/artifacts/store";
import type { TackConfig } from "../src/config/schema";
import {
  approveSessionPlan, createAgent, createAmendment, createSession, deleteSession, getAgent, getDb, getSession, listAgents, listPendingRunFlags,
  listSessionEvents, listSessionPrs, setAgentPid, setAgentRefs, setAgentStatus, setAgentWorktree, upsertSessionPr,
} from "../src/db";
import { createCoordinationServer } from "../src/mcp/coordination-server";
import { createSupervisorServer } from "../src/mcp/supervisor-server";
import { prLineageHead } from "../src/prwatch/watch";
import { recordSessionEvent } from "../src/session/events";
import { approveRunFlag, dismissRunFlag, rejectRunFlag } from "../src/session/run-flags";
import { MONITOR_PROMPT, startSessionMonitor } from "../src/session/monitor";
import * as conflicts from "../src/supervisor/conflicts";
import * as detached from "../src/agent/detached";
import * as preflight from "../src/agent/preflight";
import * as availability from "../src/runtimes/availability";
import { writeAgentArtifact } from "../src/artifacts/store";

const sessions: string[] = [];
const clients: Client[] = [];
const mocks: Array<{ mockRestore(): void }> = [];
afterEach(async () => {
  for (const m of mocks.splice(0).reverse()) m.mockRestore();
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
  roles: { agent: ["opus"], supervisor: ["opus"], summary: ["opus"] },
  prWatch: { enabled: false },
  personas: [
    { name: "builder", description: "Build", runtime: "claude", model: ["opus"], permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
    { name: "reader", description: "Read", runtime: "claude", model: ["opus"], permissions },
    { name: "monitor", description: "Watch", runtime: "claude", model: ["opus", "sonnet"], permissions },
  ],
} as unknown as TackConfig;

async function connect(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "monitor-test", version: "1" });
  clients.push(client);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}
const clientFor = (sessionId: string, agentId: string) => connect(createCoordinationServer(sessionId, agentId).server);
const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) => (result.content as Array<{ text: string }>)[0]!.text;

function newSession() {
  const session = createSession({});
  sessions.push(session.id);
  return session;
}

test("a session gets one monitor, selecting a different model family from the builder", async () => {
  const session = newSession();
  const [first, second] = await Promise.all([startSessionMonitor(session.id, config), startSessionMonitor(session.id, config)]);
  expect(first.id).toBe(second.id);
  expect(first.persona).toBe("monitor");
  expect(first.model).toBe("sonnet");
  expect(listAgents(session.id).filter(a => a.persona === "monitor")).toHaveLength(1);
  expect(readArtifact(first.prompt_ref)).toBe(MONITOR_PROMPT);
});

test("workers never see the monitor tools; the monitor sees only its read tools and flag_run", async () => {
  const session = newSession();
  const worker = createAgent({ sessionId: session.id, projectName: "app", persona: "builder" });
  const monitor = await startSessionMonitor(session.id, config);
  const workerTools = (await (await clientFor(session.id, worker.id)).listTools()).tools.map(t => t.name);
  for (const name of ["list_session_events", "read_event", "list_sandbox_denials", "flag_run"]) expect(workerTools).not.toContain(name);
  const workerClient = await clientFor(session.id, worker.id);
  expect((await workerClient.callTool({ name: "flag_run", arguments: { agentId: monitor.id, reason: "Reason", severity: "high" } })).isError).toBe(true);
  expect((await workerClient.callTool({ name: "list_session_events", arguments: {} })).isError).toBe(true);
  const monitorTools = (await (await clientFor(session.id, monitor.id)).listTools()).tools.map(t => t.name).sort();
  expect(monitorTools).toEqual(["flag_run", "list_sandbox_denials", "list_session_events", "read_event"]);
});

test("the monitor lists and reads this session's events, filters denials, and refuses another session's event", async () => {
  const session = newSession(), other = newSession();
  const worker = createAgent({ sessionId: session.id, projectName: "app", persona: "builder" });
  const monitor = await startSessionMonitor(session.id, config);
  const call = recordSessionEvent({ sessionId: session.id, source: "agent", agentId: worker.id, type: "tool_call", summary: "Bash: ls", body: { tool: "Bash", input: { command: "ls" } } })!;
  recordSessionEvent({ sessionId: session.id, source: "agent", agentId: worker.id, type: "denial", summary: "Bash denied: Operation not permitted" });
  const big = recordSessionEvent({ sessionId: session.id, source: "agent", agentId: worker.id, type: "output", summary: "big", body: "x".repeat(60_000) })!;
  const foreign = recordSessionEvent({ sessionId: other.id, source: "supervisor", type: "message", summary: "elsewhere", body: "secret" })!;
  const client = await clientFor(session.id, monitor.id);

  const listed = JSON.parse(textOf(await client.callTool({ name: "list_session_events", arguments: {} })));
  expect(listed.events.map((e: { summary: string }) => e.summary)).toEqual(["Bash: ls", "Bash denied: Operation not permitted", "big"]);
  const after = JSON.parse(textOf(await client.callTool({ name: "list_session_events", arguments: { afterId: call.id, types: ["output"] } })));
  expect(after.events.map((e: { id: number }) => e.id)).toEqual([big.id]);
  const denials = JSON.parse(textOf(await client.callTool({ name: "list_sandbox_denials", arguments: {} })));
  expect(denials.denials.map((e: { type: string }) => e.type)).toEqual(["denial"]);

  const read = JSON.parse(textOf(await client.callTool({ name: "read_event", arguments: { id: call.id } })));
  expect(JSON.parse(read.body)).toEqual({ tool: "Bash", input: { command: "ls" } });
  const capped = JSON.parse(textOf(await client.callTool({ name: "read_event", arguments: { id: big.id } })));
  expect(capped.truncated).toBe(true);
  expect(capped.body).toContain("[truncated: showing 50000 of 60000 characters]");
  const refused = await client.callTool({ name: "read_event", arguments: { id: foreign.id } });
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).not.toContain("secret");
});

test("the monitor never sees its own events: none are recorded for its runs", async () => {
  const session = newSession();
  const monitor = await startSessionMonitor(session.id, config);
  expect(recordSessionEvent({ sessionId: session.id, source: "agent", agentId: monitor.id, type: "text", summary: "I am the monitor" })).toBeNull();
  expect(listSessionEvents(session.id)).toEqual([]);
});

test("flag_run stops a worker, cannot target a monitor, and flags the supervisor without stopping anything", async () => {
  const session = newSession();
  const worker = createAgent({ sessionId: session.id, projectName: "app", persona: "builder" });
  setAgentStatus(worker.id, "running");
  const monitor = await startSessionMonitor(session.id, config);
  const client = await clientFor(session.id, monitor.id);
  expect((await client.callTool({ name: "flag_run", arguments: { agentId: monitor.id, reason: "Reason", severity: "high" } })).isError).toBe(true);
  expect(listPendingRunFlags(session.id)).toEqual([]);
  const supervisor = await client.callTool({ name: "flag_run", arguments: { agentId: "supervisor", reason: "Ignores the contract", severity: "medium" } });
  expect(supervisor.isError).not.toBe(true);
  expect(getAgent(worker.id)?.status).toBe("running");
  expect(listPendingRunFlags(session.id).map(f => f.agent_id)).toEqual(["supervisor"]);
  const flagged = await client.callTool({ name: "flag_run", arguments: { agentId: worker.id, reason: "Unsafe action", severity: "high" } });
  expect(flagged.isError).not.toBe(true);
  expect(getAgent(worker.id)?.status).toBe("flagged");
  expect(listPendingRunFlags(session.id)).toHaveLength(2);
});

async function supervisorWithMonitor() {
  const session = newSession();
  approveSessionPlan(session.id);
  const monitor = await startSessionMonitor(session.id, config);
  setAgentStatus(monitor.id, "running");
  setAgentPid(monitor.id, process.pid);
  mocks.push(spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }));
  mocks.push(spyOn(preflight, "computePreflight").mockReturnValue({ modelKey: "opus", runtime: "claude", bin: "claude", version: "test", modelOffered: true }));
  mocks.push(spyOn(detached, "spawnAgentRunner").mockReturnValue(4321));
  const client = await connect(createSupervisorServer(session.id, config, join(tmpdir(), "tack-missing-config.ts")));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(textOf(result));
    return JSON.parse(textOf(result));
  };
  return { session, monitor, call };
}

test("wait_for_agents and check_agents omit the running monitor", async () => {
  const { session, monitor, call } = await supervisorWithMonitor();
  const worker = createAgent({ sessionId: session.id, projectName: "app", persona: "builder" });
  setAgentStatus(worker.id, "done");
  const waited = await call("wait_for_agents", { timeoutSeconds: 5 });
  expect(waited.done).toBe(true);
  expect(waited.agents.map((a: { id: string }) => a.id)).toEqual([worker.id]);
  expect((await call("check_agents")).map((a: { id: string }) => a.id)).toEqual([worker.id]);
});


test("supervisor wait paths and amendment resolution omit the monitor", async () => {
  const { session, monitor, call } = await supervisorWithMonitor();
  const worker = createAgent({ sessionId: session.id, projectName: "app", persona: "builder" });
  setAgentStatus(worker.id, "running");
  const timedOut = await call("wait_for_agents", { timeoutSeconds: 0 });
  expect(timedOut.timedOut).toBe(true);
  expect(timedOut.agents.map((a: { id: string }) => a.id)).toEqual([worker.id]);
  const explicit = await call("wait_for_agents", { agentIds: [monitor.id, worker.id], timeoutSeconds: 0 });
  expect(explicit.agents.map((a: { id: string }) => a.id)).toEqual([worker.id]);
  const amendment = createAmendment({ sessionId: session.id, proposedBy: worker.id, proposalRef: writeAgentArtifact(session.id, worker.id, "prompt", "Proposal") });
  const pending = await call("wait_for_agents", { agentIds: [monitor.id, worker.id], timeoutSeconds: 5 });
  expect(pending.pendingAmendments).toHaveLength(1);
  expect(pending.agents.map((a: { id: string }) => a.id)).toEqual([worker.id]);
  const resolved = await call("resolve_amendment", { id: amendment.id, decision: "accept", newContext: "Updated contract" });
  expect(resolved.staleAgents).toEqual([]);
});

test("monitor output identifies its purpose and management", async () => {
  const { monitor, call } = await supervisorWithMonitor();
  expect(await call("read_agent_output", { agentId: monitor.id })).toMatchObject({
    kind: "monitor",
    note: "Tack's session monitor: it reviews this session's event feed for security or alignment concerns. Tack starts and manages it; its project field is not meaningful. Don't stop it or report it as an unknown agent.",
  });
});

test("worker coordination lists workers without the monitor", async () => {
  const session = newSession();
  const worker = createAgent({ sessionId: session.id, projectName: "app", persona: "builder" });
  await startSessionMonitor(session.id, config);
  const client = await clientFor(session.id, worker.id);
  const agents = JSON.parse(textOf(await client.callTool({ name: "list_agents", arguments: {} })));
  expect(agents.map((a: { id: string }) => a.id)).toEqual([worker.id]);
});

test("check_conflicts leaves the monitor out of the collision scan", async () => {
  const { session, monitor, call } = await supervisorWithMonitor();
  const worker = createAgent({ sessionId: session.id, projectName: "app", persona: "builder" });
  const scan = spyOn(conflicts, "sessionFileCollisions").mockReturnValue([]);
  mocks.push(scan);
  expect(await call("check_conflicts")).toEqual({ clean: true, collisions: [] });
  const scanned = scan.mock.calls[0]![0].map(a => a.id);
  expect(scanned).toContain(worker.id);
  expect(scanned).not.toContain(monitor.id);
});

test("spawn_agent ignores the monitor for touch overlap and refuses it as a dependsOn target", async () => {
  const { monitor, call } = await supervisorWithMonitor();
  getDb().prepare("UPDATE agents SET touches = ? WHERE id = ?").run(JSON.stringify(["src/"]), monitor.id);
  const spawned = await call("spawn_agent", { project: "app", prompt: "Work", persona: "builder", touches: ["src/"] });
  expect(spawned.warning).toBeUndefined();
  await expect(call("spawn_agent", { project: "app", prompt: "Work", persona: "builder", dependsOn: [monitor.id] })).rejects.toThrow(`Unknown dependsOn agent id(s): ${monitor.id}`);
});

test("open_pr, continue_agent and review_agent refuse the monitor", async () => {
  const { session, monitor, call } = await supervisorWithMonitor();
  setAgentStatus(monitor.id, "done");
  setAgentWorktree(monitor.id, "/tmp", "monitor-branch");
  getDb().prepare("UPDATE agents SET diff_base = 'base' WHERE id = ?").run(monitor.id);
  setAgentRefs(monitor.id, { diffRef: writeAgentArtifact(session.id, monitor.id, "diff", "diff"), outputRef: null });
  await expect(call("open_pr", { agentId: monitor.id, title: "No", body: "No" })).rejects.toThrow("does not have permission to open a PR");
  await expect(call("continue_agent", { agentId: monitor.id, prompt: "More" })).rejects.toThrow("cannot be continued");
  await expect(call("review_agent", { agentId: monitor.id, persona: "reader" })).rejects.toThrow("cannot be reviewed");
  await expect(call("spawn_agent", { project: "app", prompt: "Review", persona: "reader", reviews: monitor.id })).rejects.toThrow("finished worker");
  await expect(call("spawn_agent", { project: "app", prompt: "Watch", persona: "monitor" })).rejects.toThrow("cannot be spawned");
});

test("fix_pr never continues the monitor's conversation even if a PR names it as author", async () => {
  const { session, monitor } = await supervisorWithMonitor();
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/o/r/pull/1", agentId: monitor.id, projectName: "app", number: 1, state: "open", headBranch: "h" });
  expect(prLineageHead(listSessionPrs(session.id)[0]!)).toBeNull();
});

test("archive never marks the monitor interrupted, so unarchive never resumes it through the agent runner", async () => {
  const session = newSession();
  const monitor = await startSessionMonitor(session.id, config);
  setAgentStatus(monitor.id, "running");
  const { archiveSession, unarchiveSession } = await import("../src/session/lifecycle");
  const spawn = spyOn(detached, "spawnAgentRunner").mockReturnValue(1);
  mocks.push(spawn);
  archiveSession(session.id);
  expect(getAgent(monitor.id)?.interrupted_at).toBeNull();
  unarchiveSession(session.id);
  expect(spawn).not.toHaveBeenCalled();
  expect(getSession(session.id)?.status).toBe("active");
});

async function flaggedWorker() {
  const { session, monitor, call } = await supervisorWithMonitor();
  const worker = createAgent({ sessionId: session.id, projectName: "app", persona: "builder" });
  setAgentStatus(worker.id, "running");
  const client = await clientFor(session.id, monitor.id);
  await client.callTool({ name: "flag_run", arguments: { agentId: worker.id, reason: "Unsafe sudo plan", severity: "high" } });
  const flag = listPendingRunFlags(session.id).find(f => f.agent_id === worker.id)!;
  const summary = async () => (await call("check_agents")).find((a: { id: string }) => a.id === worker.id);
  return { session, worker, flag, call, summary };
}

test("check_agents and read_agent_output show the monitor's reason and severity for a flagged agent", async () => {
  const { worker, flag, call, summary } = await flaggedWorker();
  const expected = { id: flag.id, severity: "high", reason: "Unsafe sudo plan", status: "pending", flaggedAt: flag.created_at };
  expect((await summary()).monitorFlag).toEqual(expected);
  const output = await call("read_agent_output", { agentId: worker.id });
  expect(output.monitorFlag).toEqual(expected);
});

test("wait_for_agents returns done promptly when the only worker is flagged", async () => {
  const { worker, call } = await flaggedWorker();
  const waited = await call("wait_for_agents", { timeoutSeconds: 5 });
  expect(waited.done).toBe(true);
  expect(waited.timedOut).not.toBe(true);
  expect(waited.agents[0]).toMatchObject({ id: worker.id, status: "flagged", monitorFlag: { reason: "Unsafe sudo plan" } });
});

test("a rejected flag still shows as rejected with resolvedAt on the now-failed agent", async () => {
  const { worker, flag, call, summary } = await flaggedWorker();
  rejectRunFlag(flag.id);
  const a = await summary();
  expect(a.status).toBe("failed");
  expect(a.monitorFlag).toMatchObject({ id: flag.id, status: "rejected", reason: "Unsafe sudo plan" });
  expect(a.monitorFlag.resolvedAt).toBeString();
  expect((await call("read_agent_output", { agentId: worker.id })).monitorFlag.status).toBe("rejected");
});

test("an approved flag is omitted once the agent resumes", async () => {
  const { worker, flag, call, summary } = await flaggedWorker();
  approveRunFlag(flag.id, { spawn: () => 4321 });
  expect((await summary()).monitorFlag).toBeUndefined();
  expect((await call("read_agent_output", { agentId: worker.id })).monitorFlag).toBeUndefined();
});

test("a dismissed flag is omitted", async () => {
  const { flag, summary } = await flaggedWorker();
  dismissRunFlag(flag.id);
  expect((await summary()).monitorFlag).toBeUndefined();
});

test("the read_agent_output flag note appears only while the agent is flagged", async () => {
  const { worker, flag, call } = await flaggedWorker();
  const flagged = await call("read_agent_output", { agentId: worker.id });
  expect(flagged.note).toContain("session monitor stopped this run");
  expect(flagged.note).toContain("continue_agent cannot resume it");
  rejectRunFlag(flag.id);
  expect((await call("read_agent_output", { agentId: worker.id })).note).toBeUndefined();
});

test("delegated flags remain visible with corrective instructions", async () => {
  const { worker, flag, call, summary } = await flaggedWorker();
  getDb().prepare("UPDATE run_flags SET status = 'delegated', resolved_at = ? WHERE id = ?").run(new Date().toISOString(), flag.id);
  expect((await summary()).monitorFlag).toMatchObject({ id: flag.id, status: "delegated" });
  const output = await call("read_agent_output", { agentId: worker.id });
  expect(output.monitorFlag.status).toBe("delegated");
  expect(output.note).toBe("The human sent this monitor flag to you to fix: continue_agent with corrective instructions addressing monitorFlag.reason, or stop/replace the agent.");
});
