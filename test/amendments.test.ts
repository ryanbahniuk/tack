import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runAgent } from "../src/agent/execute";
import * as detached from "../src/agent/detached";
import * as store from "../src/artifacts/store";
import { ConfigSchema, type Model, type TackConfig } from "../src/config/schema";
import {
  approveSessionPlan, createAgent, createSession, deleteSession, getAgent, getAmendment, latestSharedContext,
  listPendingAmendments, listSharedContext, setAgentResumeRef, setAgentStatus, stampSessionHeartbeat,
} from "../src/db";
import { AMENDMENT_WAIT_MS, createCoordinationServer } from "../src/mcp/coordination-server";
import { createSupervisorServer } from "../src/mcp/supervisor-server";
import { ARTIFACTS_DIR } from "../src/paths";
import * as availability from "../src/runtimes/availability";
import { mcpConfig } from "../src/runtimes/claude";
import { CodexRuntime } from "../src/runtimes/codex";
import { grokMcpToml } from "../src/runtimes/grok";
import * as resolution from "../src/runtimes/resolve";
import type { AgentEvent, RunOptions } from "../src/runtimes/types";
import * as worktrees from "../src/worktree/worktree";

const mocks: Array<{ mockRestore(): void }> = [];
const sessions: string[] = [];
const clients: Client[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const m of mocks.splice(0).reverse()) m.mockRestore();
  for (const id of sessions.splice(0)) deleteSession(id);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const model: Model = { key: "test", id: "test", name: "Test", runtime: "codex", provider: "test", version: "1" };

async function connect(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const body = (res.content as { text: string }[])[0]!.text;
    if (res.isError) throw new Error(body);
    return body;
  };
}

/** A session with contract v1, plus the supervisor tools and a stubbed runtime. */
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "tack-amend-")); dirs.push(dir);
  const session = createSession({}); sessions.push(session.id);
  approveSessionPlan(session.id);
  stampSessionHeartbeat(session.id, process.pid);
  const config = ConfigSchema.parse({
    models: [model], projects: [{ name: "app", path: dir, description: "Test" }], prWatch: { enabled: false },
    roles: { agent: "test", supervisor: "test", summary: "test" },
    personas: [{ name: "builder", description: "Build", model: ["test"], runtime: "codex", permissions: { access: "read", canOpenPr: true, network: "sandbox" } }, { name: "monitor", description: "Monitor", model: ["test"], runtime: "codex", permissions: {} }, { name: "fixer", description: "Fix", model: ["test"], runtime: "codex", permissions: { access: "write" } }],
  }) as unknown as TackConfig;
  config.roles = { agent: ["test"], supervisor: ["test"], summary: ["test"] };

  const runs: Array<{ opts: RunOptions; context: string }> = [];
  let during: ((opts: RunOptions) => Promise<void>) | undefined;
  mocks.push(spyOn(detached, "spawnAgentRunner").mockReturnValue(123));
  mocks.push(spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }));
  mocks.push(spyOn(resolution, "resolveModelRuntime").mockReturnValue({ kind: "codex", bin: "codex", version: "test", policy: "off", satisfied: true }));
  mocks.push(spyOn(worktrees, "acquirePrimaryForBranch").mockReturnValue({ repo: dir, path: dir, branch: "tack/test", base: "base" }));
  mocks.push(spyOn(worktrees, "existingWorktree").mockReturnValue({ repo: dir, path: dir, branch: "tack/test", base: "base" }));
  mocks.push(spyOn(worktrees, "worktreeDiff").mockReturnValue(""));
  mocks.push(spyOn(CodexRuntime.prototype, "run").mockImplementation(async function* (opts: RunOptions): AsyncGenerator<AgentEvent> {
    runs.push({ opts, context: readFileSync(opts.contextFile!, "utf8") });
    yield { type: "session", ref: "conversation" };
    await during?.(opts);
    yield { type: "done", ok: true };
  }));

  const supervisor = await connect(createSupervisorServer(session.id, config, join(dir, "no-config.ts")));
  await supervisor("set_shared_context", { body: "CONTRACT-V1" });
  const spawn = async () => JSON.parse(await supervisor("spawn_agent", { project: "app", prompt: "Work", persona: "builder" })).agentId as string;
  const agentTools = (agentId: string, waitMs = 0) =>
    connect(createCoordinationServer(session.id, agentId, { amendment: { waitMs, pollMs: 10 } }).server);
  const run = async (agentId: string, inRun?: (opts: RunOptions) => Promise<void>) => {
    during = inRun;
    for await (const _ of runAgent(agentId, config)) {}
    during = undefined;
    return runs.at(-1)!;
  };
  return { session, config, supervisor, spawn, agentTools, run };
}

async function propose(f: Awaited<ReturnType<typeof fixture>>, text = "Use v2") {
  const agentId = await f.spawn();
  const agent = await f.agentTools(agentId);
  const reply = await agent("propose_amendment", { proposal: text });
  return { agentId, agent, id: reply.match(/amd_[0-9a-f]+/)![0] };
}

const row = getAmendment;
const artifact = store.readArtifact;
const noteFile = (sessionId: string, id: string) => join(ARTIFACTS_DIR, sessionId, "amendments", `${id}.resolution.md`);

async function pendingId(sessionId: string) {
  while (!listPendingAmendments(sessionId).length) await new Promise((r) => setTimeout(r, 5));
  return listPendingAmendments(sessionId)[0]!.id;
}

describe("amendment loop", () => {
  test("accept: wait_for_agents returns early, the new version is readable, and the running agent's context file stays on the old one", async () => {
    const f = await fixture();
    const agentId = await f.spawn();
    let checked = false;
    await f.run(agentId, async (opts) => {
      setAgentStatus(agentId, "running");
      const agent = await f.agentTools(agentId, 10_000);
      const proposal = agent("propose_amendment", { proposal: "Use v2" });
      const id = await pendingId(f.session.id);

      const waited = JSON.parse(await f.supervisor("wait_for_agents", { timeoutSeconds: 30 }));
      expect(waited.done).toBe(false);
      expect(waited.timedOut).toBeUndefined();
      expect(waited.pendingAmendments).toEqual([{ id, proposedBy: agentId, proposal: "Use v2" }]);
      expect(waited.agents).toMatchObject([{ id: agentId, status: "running" }]);

      const resolved = JSON.parse(await f.supervisor("resolve_amendment", { id, decision: "accept", note: "ok", newContext: "CONTRACT-V2" }));
      expect(resolved).toEqual({ ok: true, decision: "accept", newContextVersion: 2, staleAgents: [] });
      const reply = await proposal;
      expect(reply).toContain(`Amendment ${id} accepted`);
      expect(reply).toContain("Supervisor's note: ok");
      expect(reply).toContain("CONTRACT-V2");
      expect(row(id)).toMatchObject({ status: "accepted" });
      expect(artifact(row(id)!.resolution_ref)).toBe("ok");
      expect(listPendingAmendments(f.session.id)).toEqual([]);
      expect(latestSharedContext(f.session.id)!.version).toBe(2);
      expect(await agent("read_shared_context")).toBe("CONTRACT-V2");

      const file = readFileSync(opts.contextFile!, "utf8");
      expect(file).toContain("CONTRACT-V1");
      expect(file).not.toContain("CONTRACT-V2");
      checked = true;
    });
    expect(checked).toBe(true);
  });

  test("reject: pending clears and the contract is unchanged, even if newContext is passed", async () => {
    const f = await fixture();
    const { agent, id } = await propose(f);
    const resolved = JSON.parse(await f.supervisor("resolve_amendment", { id, decision: "reject", newContext: "IGNORED" }));
    expect(resolved).toEqual({ ok: true, decision: "reject" });
    expect(row(id)).toMatchObject({ status: "rejected", resolution_ref: null });
    expect(JSON.parse(await f.supervisor("list_amendments"))).toEqual([]);
    expect(listSharedContext(f.session.id)).toHaveLength(1);
    expect(await agent("read_shared_context")).toBe("CONTRACT-V1");
  });

  for (const decision of ["accept", "reject"] as const) {
    test(`the waiting proposer is told of an ${decision} that leaves the contract unchanged`, async () => {
      const f = await fixture();
      const agent = await f.agentTools(await f.spawn(), 10_000);
      const proposal = agent("propose_amendment", { proposal: "Use v2" });
      const id = await pendingId(f.session.id);
      await f.supervisor("resolve_amendment", { id, decision, note: "because" });
      const reply = await proposal;
      expect(reply).toContain(`Amendment ${id} ${decision}ed`);
      expect(reply).toContain("Supervisor's note: because");
      expect(reply).toContain("unchanged");
      expect(reply).not.toContain("CONTRACT-V1");
      expect(await agent("read_shared_context")).toBe("CONTRACT-V1");
    });
  }

  test("with no decision in time the proposer is told to continue and the proposal stays pending", async () => {
    const f = await fixture();
    const agent = await f.agentTools(await f.spawn(), 100);
    const started = Date.now();
    const reply = await agent("propose_amendment", { proposal: "Use v2" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(95);
    expect(reply).toMatch(/^Amendment amd_\w+ recorded \(pending supervisor review\)\. Continue with the current contract meanwhile\.$/);
    expect(listPendingAmendments(f.session.id)).toHaveLength(1);
  });

  test("a session with no live supervisor doesn't wait", async () => {
    const f = await fixture();
    const session = createSession({}); sessions.push(session.id);
    const agentId = createAgent({ sessionId: session.id, projectName: "app" }).id;
    const agent = await connect(createCoordinationServer(session.id, agentId, { amendment: { waitMs: 60_000 } }).server);
    expect(await agent("propose_amendment", { proposal: "Use v2" })).toContain("pending supervisor review");
    expect(listPendingAmendments(f.session.id)).toEqual([]);
  });

  test("the proposal file is written before the amendment is visible to pollers", async () => {
    const f = await fixture();
    const write = store.writeAmendmentArtifact;
    let visibleAtWrite: number | undefined;
    mocks.push(spyOn(store, "writeAmendmentArtifact").mockImplementation((...args) => {
      visibleAtWrite = listPendingAmendments(f.session.id).length;
      return write(...args);
    }));
    const { id } = await propose(f);
    expect(visibleAtWrite).toBe(0);
    expect(artifact(row(id)!.proposal_ref)).toBe("Use v2");
  });

  test("publishing a contract lists the other running agents, not the proposer or finished, queued or screenshot ones", async () => {
    const f = await fixture();
    const { agentId, id } = await propose(f);
    const add = (status: "pending" | "running" | "done", kind?: "screenshot") => {
      const a = createAgent({ sessionId: f.session.id, projectName: "app", workspaceType: kind });
      setAgentStatus(a.id, status);
      return a.id;
    };
    setAgentStatus(agentId, "running");
    const stale = add("running");
    add("done"); add("pending"); add("running", "screenshot");
    const resolved = JSON.parse(await f.supervisor("resolve_amendment", { id, decision: "accept", newContext: "CONTRACT-V2" }));
    expect(resolved.staleAgents).toEqual([{ id: stale, project: "app" }]);
    expect(resolved.note).toContain("continue_agent");
  });
});

describe("tack MCP tool timeout", () => {
  test("exceeds the amendment wait in every runtime", async () => {
    const f = await fixture();
    const { opts } = await f.run(await f.spawn());
    const server = opts.mcpServers![0]!;
    expect(server.name).toBe("tack");
    const seconds = (server as { toolTimeoutSec: number }).toolTimeoutSec;
    expect(seconds * 1000).toBeGreaterThan(AMENDMENT_WAIT_MS);
    expect(mcpConfig(opts).tack).toMatchObject({ timeout: seconds * 1000 });
    expect(grokMcpToml(opts.mcpServers!)).toContain(`tool_timeout_sec = ${seconds}`);
    const codex = new CodexRuntime() as unknown as { buildCmd(o: RunOptions): string[] };
    expect(codex.buildCmd(opts)).toContain(`mcp_servers.tack.tool_timeout_sec=${seconds}`);
  });
});

describe("contract delivery to later runs", () => {
  async function accept(f: Awaited<ReturnType<typeof fixture>>) {
    const { id } = await propose(f);
    await f.supervisor("resolve_amendment", { id, decision: "accept", newContext: "CONTRACT-V2" });
  }

  test("an agent spawned before the accept but started after it gets the revised contract", async () => {
    const f = await fixture();
    const agentId = await f.spawn();
    await accept(f);
    const { context } = await f.run(agentId);
    expect(context).toContain("CONTRACT-V2");
    expect(context).not.toContain("CONTRACT-V1");
  });

  test("a continued agent's context file is rebuilt with the revised contract", async () => {
    const f = await fixture();
    const agentId = await f.spawn();
    expect((await f.run(agentId)).context).toContain("CONTRACT-V1");
    setAgentResumeRef(agentId, "conversation");
    await accept(f);
    await f.supervisor("continue_agent", { agentId, prompt: "Follow up" });
    expect(getAgent(agentId)!.status).toBe("pending");
    const { context, opts } = await f.run(agentId);
    expect(opts).toMatchObject({ resume: true, prompt: "Follow up" });
    expect(context).toContain("CONTRACT-V2");
    expect(context).not.toContain("CONTRACT-V1");
  });
});

describe("resolve_amendment refuses without side effects", () => {
  const attempt = (id: string) => ({ id, decision: "accept", note: "note", newContext: "CONTRACT-V2" });

  test("unknown id, including one shaped like a path", async () => {
    const f = await fixture();
    for (const id of ["amd_missing", "../../escape"]) {
      await expect(f.supervisor("resolve_amendment", attempt(id))).rejects.toThrow("No amendment");
      expect(existsSync(noteFile(f.session.id, id))).toBe(false);
    }
    expect(listSharedContext(f.session.id)).toHaveLength(1);
  });

  test("already-resolved id keeps the first verdict and note", async () => {
    const f = await fixture();
    const { id } = await propose(f);
    await f.supervisor("resolve_amendment", { id, decision: "reject", note: "no" });
    const before = row(id)!;
    await expect(f.supervisor("resolve_amendment", attempt(id))).rejects.toThrow("already rejected");
    expect(row(id)).toEqual(before);
    expect(artifact(before.resolution_ref)).toBe("no");
    expect(listSharedContext(f.session.id)).toHaveLength(1);
  });

  test("another session's id", async () => {
    const theirs = await fixture();
    const { id } = await propose(theirs);
    const mine = createSession({}); sessions.push(mine.id);
    const supervisor = await connect(createSupervisorServer(mine.id, theirs.config, join(dirs[0]!, "no-config.ts")));
    await expect(supervisor("resolve_amendment", attempt(id))).rejects.toThrow("No amendment");
    expect(row(id)).toMatchObject({ status: "pending", resolution_ref: null });
    expect(existsSync(noteFile(mine.id, id))).toBe(false);
    expect(latestSharedContext(mine.id)).toBeNull();
    expect(listSharedContext(theirs.session.id)).toHaveLength(1);
  });
});
