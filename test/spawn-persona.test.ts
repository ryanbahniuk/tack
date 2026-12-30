import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSupervisorServer } from "../src/mcp/supervisor-server";
import { approveSessionPlan, createAgent, createSession, deleteSession, getAgent, getDb, listAgents, setAgentRefs, setAgentStatus, setAgentWorktree, upsertSessionPr, listSessionPrs } from "../src/db";
import { writeAgentArtifact } from "../src/artifacts/store";
import type { TackConfig } from "../src/config/schema";
import * as detached from "../src/agent/detached";
import * as availability from "../src/runtimes/availability";
import * as resolution from "../src/runtimes/resolve";
import * as watch from "../src/prwatch/watch";
import * as artifacts from "../src/artifacts/store";
import { buildSupervisorContext } from "../src/supervisor/context";

const sessions: string[] = [];
const clients: Client[] = [];
const mocks: Array<{ mockRestore(): void }> = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const mock of mocks.splice(0).reverse()) mock.mockRestore();
  for (const id of sessions.splice(0)) deleteSession(id);
});
const permission = { access: "read", canOpenPr: false, network: "none" } as const;
function config(): TackConfig {
  return {
    projects: [{ name: "app", path: "/tmp", description: "App" }],
    models: [
      { key: "opus", id: "claude-opus-4-8", name: "Opus", runtime: "claude", provider: "anthropic", version: "4" },
      { key: "sonnet", id: "claude-sonnet-5", name: "Sonnet", runtime: "claude", provider: "anthropic", version: "5" },
      { key: "codex", id: "gpt-6.1-sol", name: "Codex", runtime: "codex", provider: "openai", version: "6" },
    ],
    personas: [
      { name: "builder", description: "Build things", runtime: "claude", runtimes: ["claude"], model: ["opus"], permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
      { name: "fixer", description: "Fix things", runtime: "claude", runtimes: ["claude"], model: ["opus"], permissions: { access: "write", canOpenPr: false, network: "sandbox" } },
      { name: "reviewer", description: "Find problems", runtime: "claude", runtimes: ["claude"], model: ["sonnet"], permissions: permission },
      { name: "observer", description: "Observe", runtime: "claude", runtimes: ["claude"], model: ["opus", "sonnet"], permissions: permission, background: true },
      { name: "monitor", description: "Watch", runtime: "codex", runtimes: ["codex"], model: ["codex"], permissions: permission, background: true },
      { name: "mixed", description: "Build anywhere", runtimes: ["claude", "codex"], model: ["opus", "codex"], permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
    ],
    roles: { supervisor: ["opus"], summary: ["sonnet"], projection: ["opus"] },
    prWatch: { enabled: false },
  } as TackConfig;
}
async function fixture(c = config()) {
  const session = createSession({}); sessions.push(session.id); approveSessionPlan(session.id);
  mocks.push(spyOn(detached, "spawnAgentRunner").mockReturnValue(123));
  mocks.push(spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }));
  mocks.push(spyOn(resolution, "resolveModelRuntime").mockImplementation((_c, m) => ({ kind: m.runtime, bin: m.runtime, version: "1", policy: "off", satisfied: true })));
  const server = createSupervisorServer(session.id, c, join(tmpdir(), "missing-spawn-persona-config.ts"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" }); clients.push(client);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (args: Record<string, unknown>) => client.callTool({ name: "spawn_agent", arguments: args });
  return { session, client, call, c };
}
const body = (r: any) => r.content[0].text as string;

test("spawn requires persona and exposes no model parameter", async () => {
  const { client, call } = await fixture();
  const tool = (await client.listTools()).tools.find(t => t.name === "spawn_agent")!;
  expect(tool.inputSchema.required).toContain("persona");
  expect(tool.inputSchema.properties).not.toHaveProperty("model");
  expect((await call({ project: "app", prompt: "task" })).isError).toBe(true);
});

test("spawn refuses unknown, monitor and runtime-mismatched personas before recording an agent", async () => {
  const c = config();
  const { call, session } = await fixture(c);
  expect(body(await call({ project: "app", prompt: "task", persona: "missing" }))).toContain('Unknown persona "missing". Known: builder, fixer, reviewer, observer, monitor, mixed');
  expect(body(await call({ project: "app", prompt: "task", persona: "monitor" }))).toContain("cannot be spawned");
  c.personas.push({ name: "mismatch", description: "Mismatch", runtime: "claude", runtimes: ["codex"], model: ["codex"], permissions: permission });
  expect(body(await call({ project: "app", prompt: "task", persona: "mismatch" }))).toContain('model "codex" uses runtime "codex", not "claude"');
  expect(listAgents(session.id)).toHaveLength(0);
});

test("spawn allows a codex-only write persona and warns that it runs without the claude pre-action gate", async () => {
  const c = config();
  c.personas.push({ name: "codex-writer", description: "Write with codex", runtime: "codex", runtimes: ["codex"], model: ["codex"], permissions: { access: "write", canOpenPr: false, network: "none" } });
  const { call } = await fixture(c);
  const result = await call({ project: "app", prompt: "task", persona: "codex-writer" });
  expect(result.isError).not.toBe(true);
  const data = JSON.parse(body(result));
  expect(data).toMatchObject({ persona: "codex-writer", runtime: "codex", gateWarning: "personas.codex-writer: models codex (codex) run without the pre-action gate; only claude models are gated." });
  expect(getAgent(data.agentId)).toMatchObject({ persona: "codex-writer", model: "codex", runtime: "codex" });
  const gated = JSON.parse(body(await call({ project: "app", prompt: "task", persona: "builder" })));
  expect(gated).not.toHaveProperty("gateWarning");
  const reader = JSON.parse(body(await call({ project: "app", prompt: "task", persona: "reviewer" })));
  expect(reader).not.toHaveProperty("gateWarning");
});

test("spawn on a mixed-runtime persona records the chosen model's runtime on the agent and in the response", async () => {
  const { call } = await fixture();
  for (const [roll, key, runtime] of [[0, "opus", "claude"], [0.99, "codex", "codex"]] as const) {
    const rng = spyOn(Math, "random").mockReturnValue(roll);
    try {
      const result = await call({ project: "app", prompt: "task", persona: "mixed" });
      expect(result.isError).not.toBe(true);
      const data = JSON.parse(body(result));
      expect(data).toMatchObject({ persona: "mixed", runtime });
      expect(getAgent(data.agentId)).toMatchObject({ persona: "mixed", model: key, runtime });
    } finally { rng.mockRestore(); }
  }
});

test("spawn chooses the persona model and preserves touches and dependencies", async () => {
  const { call, session } = await fixture();
  const sibling = createAgent({ sessionId: session.id, projectName: "app", touches: ["src/"], model: "opus" });
  const result = await call({ project: "app", prompt: "task", persona: "reviewer", touches: ["src/a.ts"], dependsOn: [sibling.id] });
  expect(result.isError).not.toBe(true);
  const data = JSON.parse(body(result));
  expect(data).toMatchObject({ persona: "reviewer", runtime: "claude", model: "Sonnet", dependsOn: [sibling.id], overlaps: expect.any(Array) });
  expect(getAgent(data.agentId)).toMatchObject({ persona: "reviewer", model: "sonnet", touches: JSON.stringify(["src/a.ts"]), depends_on: JSON.stringify([sibling.id]) });
  expect(body(await call({ project: "app", prompt: "task", persona: "builder", dependsOn: ["missing"] }))).toContain("Unknown dependsOn");
});

test("review target selects a different family for background personas and persists the target", async () => {
  const { call, session } = await fixture();
  const author = createAgent({ sessionId: session.id, projectName: "app", model: "opus", runtime: "claude" });
  setAgentStatus(author.id, "done"); setAgentWorktree(author.id, "/tmp", "author");
  getDb().prepare("UPDATE agents SET diff_base = 'base' WHERE id = ?").run(author.id);
  setAgentRefs(author.id, { diffRef: writeAgentArtifact(session.id, author.id, "diff", "diff") });
  const result = await call({ project: "app", prompt: "review", persona: "observer", reviews: author.id });
  expect(result.isError).not.toBe(true);
  const agent = getAgent(JSON.parse(body(result)).agentId)!;
  expect(agent).toMatchObject({ persona: "observer", model: "sonnet", reviews_agent_id: author.id });
});

test("PR fix targets use the existing fix workflow", async () => {
  const { call, session, c } = await fixture();
  upsertSessionPr({ sessionId: session.id, projectName: "app", number: 4, url: "https://example.invalid/4", state: "open", headBranch: "branch" });
  const pr = listSessionPrs(session.id)[0]!;
  const fix = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr.id, fixOrigin: "supervisor" });
  const spy = spyOn(watch, "spawnPrFixAgent").mockResolvedValue({ agent: fix, items: 0, continued: null, lineage: "fresh", requeued: false, reopenedExisting: 0 }); mocks.push(spy);
  const result = await call({ project: "app", prompt: "fix", persona: "fixer", sessionPrId: pr.id });
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(body(result))).toMatchObject({ agentId: fix.id, persona: "fixer", sessionPrId: pr.id });
  expect(spy.mock.calls[0]![4]).toMatchObject({ origin: "supervisor", guidance: "fix", model: { key: "opus" } });
  expect(body(await call({ project: "app", prompt: "fix", persona: "reviewer", sessionPrId: pr.id }))).toContain("require the fixer persona");
  c.personas[1]!.permissions.access = "read";
  expect(body(await call({ project: "app", prompt: "fix", persona: "fixer", sessionPrId: pr.id }))).toContain("require a persona with write access");
});

test("spawn_agent PR fixes pass touches and dependsOn through, warn on overlap and refuse unknown dependencies", async () => {
  const { call, session } = await fixture();
  upsertSessionPr({ sessionId: session.id, projectName: "app", number: 4, url: "https://example.invalid/4", state: "open", headBranch: "branch" });
  const pr = listSessionPrs(session.id)[0]!;
  const sibling = createAgent({ sessionId: session.id, projectName: "app", touches: ["src/"], model: "opus" });
  const fix = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr.id, fixOrigin: "supervisor" });
  const spy = spyOn(watch, "spawnPrFixAgent").mockResolvedValue({ agent: fix, items: 0, continued: null, lineage: "fresh", requeued: false, reopenedExisting: 0 }); mocks.push(spy);
  const result = await call({ project: "app", prompt: "fix", persona: "fixer", sessionPrId: pr.id, touches: ["src/a.ts"], dependsOn: [sibling.id] });
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(body(result))).toMatchObject({ agentId: fix.id, dependsOn: [sibling.id], warning: expect.stringContaining("overlaps"), overlaps: [{ agentId: sibling.id }] });
  expect(spy.mock.calls[0]![4]).toMatchObject({ touches: ["src/a.ts"], dependsOn: [sibling.id] });
  expect(body(await call({ project: "app", prompt: "fix", persona: "fixer", sessionPrId: pr.id, dependsOn: ["agt_missing"] }))).toContain("Unknown dependsOn agent id(s): agt_missing");
  expect(spy).toHaveBeenCalledTimes(1);
});

test("review targets may identify an open session PR", async () => {
  const { call, session } = await fixture();
  upsertSessionPr({ sessionId: session.id, projectName: "app", number: 5, url: "https://example.invalid/5", state: "open", headBranch: "branch" });
  const pr = listSessionPrs(session.id)[0]!;
  const result = await call({ project: "app", prompt: "review", persona: "reviewer", reviews: pr.id });
  expect(result.isError).not.toBe(true);
  expect(getAgent(JSON.parse(body(result)).agentId)).toMatchObject({ persona: "reviewer", session_pr_id: pr.id, reviews_agent_id: null, workspace_type: null, fix_target_pr_id: null });
});

test("supervisor context lists the pool with runtime or runtimes, permissions and model families", () => {
  let text = "";
  mocks.push(spyOn(artifacts, "writeContextFile").mockImplementation((_id, _name, content) => { text = content; return "/tmp/context"; }));
  buildSupervisorContext("session", config());
  expect(text).toContain("builder: Build things; runtime: claude; permissions");
  expect(text).toContain("monitor: Watch; runtime: codex; permissions");
  expect(text).toContain("mixed: Build anywhere; runtimes: claude, codex; permissions");
  for (const persona of config().personas) {
    expect(text).toContain(`access=${persona.permissions.access}, canOpenPr=${persona.permissions.canOpenPr}, network=${persona.permissions.network}`);
  }
  expect(text).toContain("opus (claude-opus)");
  expect(text).toContain("sonnet (claude-sonnet)");
  expect(text).toContain("codex (gpt-sol)");
  expect(text).toContain("You cannot create, edit, or promote personas, and you cannot edit the monitor.");
});


test("reserved personas cannot be spawned outside their dedicated flows", async () => {
  const c = config();
  c.personas.push({ ...c.personas[2]!, name: "verifier" });
  const { call } = await fixture(c);
  expect(body(await call({ project: "app", prompt: "task", persona: "verifier" }))).toContain("Verification sessions start with verify_pr.");
  expect(body(await call({ project: "app", prompt: "task", persona: "fixer" }))).toContain("The fixer persona runs PR fixes; use fix_pr.");
  expect(body(await call({ project: "app", prompt: "task", persona: "builder", sessionPrId: "pr" }))).toContain("PR fixes require the fixer persona.");
});
