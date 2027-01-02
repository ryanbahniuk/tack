import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { agentRole, createAgent, createManualAgent, createSession, deleteSession, getAgent, isPrFixAgent, isReviewAgent, type AgentRow } from "../src/db";
import { migrate } from "../src/db/migrate";
import { prepareAgent, runAgent } from "../src/agent/execute";
import { runAgentToCompletion, spawnAgentRunner } from "../src/agent/detached";
import type { Model, TackConfig } from "../src/config/schema";

const sessions: string[] = [];
afterEach(() => { for (const id of sessions.splice(0)) deleteSession(id); });

test("migration preserves review personas and backfills agents and workspaces", () => {
  const db = new Database(":memory:");
  try {
    migrate(db);
    db.exec("DELETE FROM _migrations WHERE version >= 47; ALTER TABLE agents ADD COLUMN kind TEXT");
    const insert = db.prepare("INSERT INTO agents (id, session_id, project_name, status, kind, persona, created_at, updated_at) VALUES (?, 's', 'p', 'done', ?, ?, 'now', 'now')");
    insert.run("worker", null, null);
    insert.run("review", "review", "security");
    insert.run("fix", "pr_fix", null);
    db.exec("UPDATE agents SET session_pr_id = 'pr' WHERE id = 'fix'; INSERT INTO pr_fix_runs (id, agent_id, session_pr_id, origin, created_at) VALUES ('run', 'fix', 'pr', NULL, 'now')");
    insert.run("automatic", "pr_fix", null);
    db.exec("UPDATE agents SET session_pr_id = 'pr', fix_origin = 'auto' WHERE id = 'automatic'; INSERT INTO pr_fix_runs (id, agent_id, session_pr_id, origin, created_at) VALUES ('auto-run', 'automatic', 'pr', 'auto', 'now')");
    insert.run("manual", "manual", null);
    insert.run("screenshot", "screenshot", null);
    migrate(db);
    const rows = db.query("SELECT id, persona, workspace_type, fix_origin FROM agents ORDER BY id").all();
    expect(rows).toEqual([
      { id: "automatic", persona: "fixer", workspace_type: null, fix_origin: "auto" },
      { id: "fix", persona: "fixer", workspace_type: null, fix_origin: null },
      { id: "manual", persona: null, workspace_type: "manual", fix_origin: null },
      { id: "review", persona: "security", workspace_type: null, fix_origin: null },
      { id: "screenshot", persona: null, workspace_type: "screenshot", fix_origin: null },
      { id: "worker", persona: "builder", workspace_type: null, fix_origin: null },
    ]);
    migrate(db);
    expect(db.query("SELECT COUNT(*) AS n FROM agents").get()).toEqual({ n: 6 });
  } finally { db.close(); }
});

test("dropping agents.kind keeps every legacy kind's workspace type, persona and PR-fix status, backfilling rows v47 and v48 missed", () => {
  const db = new Database(":memory:");
  try {
    migrate(db);
    db.exec("DELETE FROM _migrations WHERE version >= 50; ALTER TABLE agents ADD COLUMN kind TEXT");
    const insert = db.prepare(`INSERT INTO agents (id, session_id, project_name, status, kind, persona, workspace_type, session_pr_id, fix_target_pr_id, reviews_agent_id, created_at, updated_at)
      VALUES (?, 's', 'p', 'done', ?, ?, ?, ?, ?, ?, 'now', 'now')`);
    insert.run("worker", null, "builder", null, null, null, null);
    insert.run("bare-worker", null, null, null, null, null, null);
    insert.run("review", "review", "security", null, null, null, "worker");
    insert.run("pr-review", "review", "security", null, "pr", null, null);
    insert.run("fix", "pr_fix", "builder", null, "pr", "pr", null);
    insert.run("unbackfilled-fix", "pr_fix", null, null, "pr", null, null);
    insert.run("manual", "manual", null, "manual", null, null, null);
    insert.run("unbackfilled-manual", "manual", "builder", null, null, null, null);
    insert.run("screenshot", "screenshot", null, "screenshot", "pr", null, null);
    insert.run("unbackfilled-screenshot", "screenshot", null, null, "pr", "pr", null);
    migrate(db);
    const cols = (db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>).map(c => c.name);
    expect(cols).not.toContain("kind");
    const rows = db.query("SELECT * FROM agents ORDER BY id").all() as AgentRow[];
    expect(rows.map(r => ({ id: r.id, role: agentRole(r), persona: r.persona, workspace_type: r.workspace_type, prFix: isPrFixAgent(r) }))).toEqual([
      { id: "bare-worker", role: null, persona: "builder", workspace_type: null, prFix: false },
      { id: "fix", role: "fixer", persona: "fixer", workspace_type: null, prFix: true },
      { id: "manual", role: "manual", persona: null, workspace_type: "manual", prFix: false },
      { id: "pr-review", role: "review", persona: "security", workspace_type: null, prFix: false },
      { id: "review", role: "review", persona: "security", workspace_type: null, prFix: false },
      { id: "screenshot", role: "screenshot", persona: null, workspace_type: "screenshot", prFix: false },
      { id: "unbackfilled-fix", role: "fixer", persona: "fixer", workspace_type: null, prFix: true },
      { id: "unbackfilled-manual", role: "manual", persona: null, workspace_type: "manual", prFix: false },
      { id: "unbackfilled-screenshot", role: "screenshot", persona: null, workspace_type: "screenshot", prFix: false },
      { id: "worker", role: null, persona: "builder", workspace_type: null, prFix: false },
    ]);
    db.exec("DELETE FROM _migrations WHERE version >= 47");
    migrate(db);
    expect(db.query("SELECT COUNT(*) AS n FROM agents").get()).toEqual({ n: 10 });
    expect((db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>).map(c => c.name)).not.toContain("kind");
  } finally { db.close(); }
});

test("preparing agents records the chosen persona and defaults workers to builder", () => {
  const session = createSession({}); sessions.push(session.id);
  const model: Model = { key: "a", name: "a", id: "a", provider: "test", runtime: "claude", version: "1" };
  const project = { name: "p", path: "/tmp", description: "p" };
  expect(prepareAgent({ session, project, model, prompt: "task", persona: "reviewer" }).persona).toBe("reviewer");
  expect(prepareAgent({ session, project, model, prompt: "task" }).persona).toBe("builder");
  const fix = createAgent({ sessionId: session.id, projectName: "p", prFix: true, sessionPrId: "pr", persona: "reviewer" });
  const review = createAgent({ sessionId: session.id, projectName: "p", sessionPrId: "pr", persona: "reviewer" });
  expect(fix.persona).toBe("reviewer");
  expect(fix.fix_origin).toBeNull();
  expect(isPrFixAgent(getAgent(fix.id)!)).toBe(true);
  expect(isReviewAgent(getAgent(review.id)!)).toBe(true);
});

test("manual and screenshot workspaces refuse headless execution", async () => {
  const session = createSession({}); sessions.push(session.id);
  const manual = createManualAgent({ id: "manual-test", sessionId: session.id, projectName: "p", worktreePath: "/tmp", branch: "x", diffBase: "x" });
  const screenshot = createAgent({ sessionId: session.id, projectName: "p", workspaceType: "screenshot" });
  const config = {} as TackConfig;
  expect(getAgent(manual.id)?.workspace_type).toBe("manual");
  expect(screenshot.workspace_type).toBe("screenshot");
  for (const [agent, message] of [[manual, /manual workspace/i], [screenshot, /attended screenshot/i]] as const) {
    await expect(runAgent(agent.id, config).next()).rejects.toThrow(message);
    await expect(runAgentToCompletion(agent.id, config)).rejects.toThrow(message);
    expect(() => spawnAgentRunner(session.id, agent.id)).toThrow(message);
  }
});

test("migration assigns fixer only to fix-target agents outside workspaces", () => {
  const db = new Database(":memory:");
  try {
    migrate(db);
    db.exec("DELETE FROM _migrations WHERE version >= 54");
    const insert = db.prepare("INSERT INTO agents (id, session_id, project_name, status, persona, fix_target_pr_id, workspace_type, created_at, updated_at) VALUES (?, 's', 'p', 'done', 'builder', ?, ?, 'now', 'now')");
    insert.run("fix", "pr", null);
    insert.run("worker", null, null);
    insert.run("workspace", "pr", "screenshot");
    migrate(db);
    expect(db.query("SELECT id, persona FROM agents ORDER BY id").all()).toEqual([
      { id: "fix", persona: "fixer" },
      { id: "worker", persona: "builder" },
      { id: "workspace", persona: "builder" },
    ]);
  } finally { db.close(); }
});
