import { afterEach, expect, spyOn, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  approveSessionPlan, createAgent, createSession, deleteSession, getAgent, getSession, listSessionPrs,
  markAgentPostFixed, setAgentStatus, upsertSessionPr, type SessionPrRow,
} from "../src/db";
import { runSupervisorServer } from "../src/mcp/supervisor-server";
import { runAgentToCompletion } from "../src/agent/detached";
import * as configModule from "../src/config/load";
import * as availability from "../src/runtimes/availability";
import * as detached from "../src/agent/detached";
import * as prs from "../src/projects/prs";
import * as watch from "../src/prwatch/watch";
import * as worktrees from "../src/worktree/worktree";
import type { Model, TackConfig } from "../src/config/schema";
import type { PrStatus } from "../src/projects/prs";

const sessions: string[] = [];
const mocks: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const mock of mocks.splice(0).reverse()) mock.mockRestore();
  for (const id of sessions.splice(0)) deleteSession(id);
});

const model = { key: "test", name: "Test", runtime: "codex", id: "test", provider: "openai", version: "1" } as Model;
const cfg = {
  projects: [{ name: "app", path: "/unused" }], models: [model], roles: { agent: ["test"] },
  personas: ["builder", "monitor", "fixer"].map(name => ({ name, description: name, model: ["test"], runtime: "codex", permissions: { access: "read", canOpenPr: false, network: "none" } })),
  prWatch: { enabled: true, autoPush: true, maxFixRunsPerDay: 5, allowAuthors: { bots: [], humans: [] } },
} as unknown as TackConfig;
const status: PrStatus = {
  state: "OPEN", mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "abc123", headRefName: "feature",
  url: "https://github.com/acme/app/pull/7", title: "Add widgets", comments: [], reviews: [],
};

function fixture() {
  const session = createSession({ title: "fix coordination" }); sessions.push(session.id);
  approveSessionPlan(session.id);
  upsertSessionPr({ sessionId: session.id, url: `https://github.com/acme/app/pull/7#${session.id}`, projectName: "app", number: 7, state: "open", headBranch: "feature" });
  const pr = listSessionPrs(session.id)[0]!;
  mocks.push(
    spyOn(configModule, "loadConfig").mockResolvedValue(cfg),
    spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }),
    spyOn(detached, "spawnAgentRunner").mockReturnValue(123),
    spyOn(prs, "fetchPrBody").mockResolvedValue(""),
    spyOn(prs, "fetchPrStatus").mockResolvedValue(status),
    spyOn(prs, "fetchReviewThreads").mockResolvedValue([]),
    spyOn(watch, "spawnPrWatcher").mockReturnValue(null),
    spyOn(worktrees, "resetPrWorktree").mockResolvedValue({ path: "/tmp", branch: "b", base: "head" }),
  );
  return { session, pr };
}

async function fixPrTool(sessionId: string) {
  mocks.push(spyOn(McpServer.prototype, "connect").mockResolvedValue());
  const register = spyOn(McpServer.prototype, "registerTool"); mocks.push(register);
  await runSupervisorServer(sessionId);
  const handler = register.mock.calls.find(([name]) => name === "fix_pr")![2] as unknown as
    (args: { pr: number; fresh?: boolean; touches?: string[]; dependsOn?: string[] }) => Promise<{ content: Array<{ text: string }> }>;
  return async (args: Parameters<typeof handler>[0]) => JSON.parse((await handler(args)).content[0]!.text);
}

function finishFix(id: string) {
  setAgentStatus(id, "done");
  markAgentPostFixed(id);
}

const spawn = (pr: SessionPrRow, origin: "auto" | "supervisor", opts: { touches?: string[]; dependsOn?: string[] } = {}) =>
  watch.spawnPrFixAgent(getSession(pr.session_id)!, pr, { name: "app", path: "/unused", description: "" }, cfg,
    { origin, conflict: false, baseBranch: "main", title: null, model, forceFresh: true, ...opts });

test("a new PR fix row saves the supervisor's touches and dependsOn", async () => {
  const { session, pr } = fixture();
  const prereq = createAgent({ sessionId: session.id, projectName: "app" });
  const { agent } = await spawn(pr, "supervisor", { touches: ["src/a.ts"], dependsOn: [prereq.id] });
  expect(getAgent(agent.id)).toMatchObject({ fix_target_pr_id: pr.id, touches: JSON.stringify(["src/a.ts"]), depends_on: JSON.stringify([prereq.id]) });
});

test("requeuing a PR fix replaces touches and dependsOn, and a watcher run clears them", async () => {
  const { session, pr } = fixture();
  const a = createAgent({ sessionId: session.id, projectName: "app" });
  const b = createAgent({ sessionId: session.id, projectName: "app" });
  const first = (await spawn(pr, "supervisor", { touches: ["src/a.ts"], dependsOn: [a.id] })).agent;
  finishFix(first.id);
  const second = await spawn(pr, "supervisor", { touches: ["src/b.ts"], dependsOn: [b.id] });
  expect(second.requeued).toBe(true);
  expect(getAgent(first.id)).toMatchObject({ touches: JSON.stringify(["src/b.ts"]), depends_on: JSON.stringify([b.id]) });
  finishFix(first.id);
  expect((await spawn(pr, "auto")).requeued).toBe(true);
  expect(getAgent(first.id)).toMatchObject({ touches: null, depends_on: null, fix_origin: "auto" });
});

test("a PR fix cannot depend on its own fix agent", async () => {
  const { pr } = fixture();
  const first = (await spawn(pr, "supervisor")).agent;
  finishFix(first.id);
  await expect(spawn(pr, "supervisor", { dependsOn: [first.id] })).rejects.toThrow("cannot depend on its own fix agent");
});

test("fix_pr saves touches and dependsOn on the requeued fix and warns about overlap with unfinished siblings", async () => {
  const { session, pr } = fixture();
  const prior = (await spawn(pr, "auto")).agent;
  finishFix(prior.id);
  const sibling = createAgent({ sessionId: session.id, projectName: "app", touches: ["src/"] });
  setAgentStatus(sibling.id, "running");
  const fix = await fixPrTool(session.id);
  const result = await fix({ pr: 7, fresh: true, touches: ["src/a.ts"], dependsOn: [sibling.id] });
  expect(result).toMatchObject({ agentId: prior.id, requeued: true, dependsOn: [sibling.id], warning: expect.stringContaining("overlaps"), overlaps: [{ agentId: sibling.id, paths: expect.any(Array) }] });
  expect(getAgent(prior.id)).toMatchObject({ touches: JSON.stringify(["src/a.ts"]), depends_on: JSON.stringify([sibling.id]), fix_origin: "supervisor" });
});

test("fix_pr refuses unknown dependsOn ids before touching the fix record", async () => {
  const { session, pr } = fixture();
  const prior = (await spawn(pr, "auto")).agent;
  finishFix(prior.id);
  const fix = await fixPrTool(session.id);
  await expect(fix({ pr: 7, dependsOn: ["agt_missing"] })).rejects.toThrow("Unknown dependsOn agent id(s): agt_missing");
  expect(getAgent(prior.id)).toMatchObject({ status: "done", depends_on: null });
});

test("fix_pr without overlap returns no warning", async () => {
  const { session, pr } = fixture();
  const sibling = createAgent({ sessionId: session.id, projectName: "app", touches: ["docs/"] });
  setAgentStatus(sibling.id, "running");
  const fix = await fixPrTool(session.id);
  const result = await fix({ pr: 7, touches: ["src/a.ts"] });
  expect(result).not.toHaveProperty("warning");
  expect(getAgent(result.agentId)?.touches).toBe(JSON.stringify(["src/a.ts"]));
});

test("a PR fix with dependsOn stays pending until its prerequisite finishes", async () => {
  const session = createSession({ title: "fix waits" }); sessions.push(session.id);
  upsertSessionPr({ sessionId: session.id, projectName: "app", number: 7, url: `https://github.com/acme/app/pull/7#${session.id}`, state: "open", headBranch: "pr" });
  const pr = listSessionPrs(session.id)[0]!;
  const prereq = createAgent({ sessionId: session.id, projectName: "app" });
  setAgentStatus(prereq.id, "running");
  const fix = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr.id, model: "test", dependsOn: [prereq.id] });
  const runCfg = { projects: [{ name: "app", path: "/missing-primary-test" }], models: [model], roles: { agent: ["test"] }, prWatch: { enabled: false } } as unknown as TackConfig;
  const running = runAgentToCompletion(fix.id, runCfg, { preflight: { modelKey: "test", runtime: "codex", bin: "codex", version: "test", modelOffered: true } });
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(getAgent(fix.id)).toMatchObject({ status: "pending", activity: `waiting on ${prereq.id}` });
  setAgentStatus(prereq.id, "done");
  await running;
  expect(getAgent(fix.id)?.status).toBe("failed");
}, 15000);
