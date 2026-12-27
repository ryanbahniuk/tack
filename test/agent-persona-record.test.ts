import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createAgent, createManualAgent, createSession, deleteSession, getAgent, getDb, isPrFixAgent, isReviewAgent } from "../src/db";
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
    db.exec("DELETE FROM _migrations WHERE version >= 47");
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
      { id: "automatic", persona: "builder", workspace_type: null, fix_origin: "auto" },
      { id: "fix", persona: "builder", workspace_type: null, fix_origin: null },
      { id: "manual", persona: null, workspace_type: "manual", fix_origin: null },
      { id: "review", persona: "security", workspace_type: null, fix_origin: null },
      { id: "screenshot", persona: null, workspace_type: "screenshot", fix_origin: null },
      { id: "worker", persona: "builder", workspace_type: null, fix_origin: null },
    ]);
    migrate(db);
    expect(db.query("SELECT COUNT(*) AS n FROM agents").get()).toEqual({ n: 6 });
  } finally { db.close(); }
});

test("preparing agents records the chosen persona and defaults workers to builder", () => {
  const session = createSession({}); sessions.push(session.id);
  const model: Model = { key: "a", name: "a", id: "a", provider: "test", runtime: "claude", version: "1" };
  const project = { name: "p", path: "/tmp", description: "p" };
  expect(prepareAgent({ session, project, model, prompt: "task", persona: "reviewer" }).persona).toBe("reviewer");
  expect(prepareAgent({ session, project, model, prompt: "task" }).persona).toBe("builder");
  const fix = createAgent({ sessionId: session.id, projectName: "p", kind: "pr_fix", sessionPrId: "pr", persona: "reviewer" });
  const review = createAgent({ sessionId: session.id, projectName: "p", kind: "review", sessionPrId: "pr", persona: "reviewer" });
  expect(fix.persona).toBe("builder");
  expect(fix.fix_origin).toBeNull();
  getDb().prepare("UPDATE agents SET kind = NULL WHERE id IN (?, ?)").run(fix.id, review.id);
  expect(isPrFixAgent(getAgent(fix.id)!)).toBe(true);
  expect(isReviewAgent(getAgent(review.id)!)).toBe(true);
});

test("manual and screenshot workspaces refuse headless execution", async () => {
  const session = createSession({}); sessions.push(session.id);
  const manual = createManualAgent({ id: "manual-test", sessionId: session.id, projectName: "p", worktreePath: "/tmp", branch: "x", diffBase: "x" });
  const screenshot = createAgent({ sessionId: session.id, projectName: "p", kind: "screenshot" });
  getDb().prepare("UPDATE agents SET kind = NULL WHERE id IN (?, ?)").run(manual.id, screenshot.id);
  const config = {} as TackConfig;
  expect(getAgent(manual.id)?.workspace_type).toBe("manual");
  expect(screenshot.workspace_type).toBe("screenshot");
  for (const [agent, message] of [[manual, /manual workspace/i], [screenshot, /attended screenshot/i]] as const) {
    await expect(runAgent(agent.id, config).next()).rejects.toThrow(message);
    await expect(runAgentToCompletion(agent.id, config)).rejects.toThrow(message);
    expect(() => spawnAgentRunner(session.id, agent.id)).toThrow(message);
  }
});
