import { beforeEach, expect, test } from "bun:test";
import { completeTodo, createSession, createTodo, deleteSession, getDb, getTodo, linkTodoSession, listSessions, listTodos, moveTodo, setSessionStatus, upsertSessionPr } from "../src/db";
import { readArtifact } from "../src/artifacts/store";
import { promoteTodo, reconcileTodos, resolveTodoRef } from "../src/todo/todos";
import { todoSessionStatus } from "../src/todo/status";
import { tmuxSessionName } from "../src/session/tmux";
import type { SessionPrRow, AgentRow } from "../src/db";
import type { TackConfig } from "../src/config/schema";

beforeEach(() => { getDb().exec("DELETE FROM todos"); });

test("to-dos preserve bodies, reorder with clamping and soft-complete", () => {
  const a = createTodo("\n First \nmore"), b = createTodo("Second"), c = createTodo("Third");
  expect(a.title).toBe("First"); expect(readArtifact(a.body_ref)).toBe("\n First \nmore");
  moveTodo(c.id, -10); moveTodo(c.id, 99); moveTodo(b.id, 1);
  expect(listTodos().map(t => [t.id, t.position])).toEqual([[b.id, 1], [a.id, 2], [c.id, 3]]);
  expect(resolveTodoRef("2").id).toBe(a.id); expect(resolveTodoRef(c.id).id).toBe(c.id);
  expect(() => resolveTodoRef("99")).toThrow("Unknown to-do");
  completeTodo(a.id, "manual");
  expect(listTodos().map(t => t.position)).toEqual([1, 2]);
  expect(listTodos({ includeDone: true }).find(t => t.id === a.id)?.completed_reason).toBe("manual");
});

test("reconciliation completes deleted, archived and settled sessions only", () => {
  const sessions = Array.from({ length: 5 }, () => createSession({}));
  const todos = sessions.map(s => { const t = createTodo(s.id); linkTodoSession(t.id, s.id); return t; });
  deleteSession(sessions[0]!.id); setSessionStatus(sessions[1]!.id, "archived");
  for (const [index, states] of [[2, ["merged", "closed"]], [3, ["merged", "open"]], [4, ["closed"]]] as const) {
    states.forEach((state, n) => upsertSessionPr({ sessionId: sessions[index]!.id, url: `https://example.test/${index}/${n}`, state }));
  }
  expect(reconcileTodos().map(t => t.completed_reason)).toEqual(["session_deleted", "session_archived", "session_prs_merged"]);
  expect(listTodos().map(t => t.id)).toEqual(todos.slice(3).map(t => t.id));
  sessions.slice(1).forEach(s => deleteSession(s.id));
});

test("session status prioritizes input, work, hold and PRs", () => {
  const session = createSession({}); const base = { session, agents: [], prs: [], tmuxSessions: new Set<string>() };
  expect(todoSessionStatus({ ...base, session: null }).label).toBe("deleted");
  expect(todoSessionStatus({ ...base, session: { ...session, status: "archived" } }).label).toBe("archived");
  expect(todoSessionStatus({ ...base, session: { ...session, awaiting_input_at: "now", awaiting_reason: "plan" } }).label).toBe("needs approval");
  expect(todoSessionStatus({ ...base, session: { ...session, awaiting_input_at: "now", awaiting_reason: "ask" } }).label).toBe("needs input");
  expect(todoSessionStatus({ ...base, session: { ...session, supervisor_turn_started_at: "now" }, tmuxSessions: new Set([tmuxSessionName(session.id)]) }).label).toBe("working");
  expect(todoSessionStatus({ ...base, agents: [{ status: "running", pid: process.pid, workspace_type: null } as AgentRow] }).label).toBe("agents running (1)");
  expect(todoSessionStatus({ ...base, session: { ...session, status: "on_hold" } }).label).toBe("on hold");
  expect(todoSessionStatus({ ...base, prs: [{ state: "open" }, { state: "draft" }, { state: "merged" }] as SessionPrRow[] }).label).toBe("2 PRs open · 1 merged");
  expect(todoSessionStatus(base).label).toBe("idle"); deleteSession(session.id);
});

test("promotion parks the full prompt and refuses duplicates and missing tmux", async () => {
  const config = { models: [{ key: "a", runtime: "claude" }], roles: { supervisor: ["a"] } } as unknown as TackConfig;
  const todo = createTodo("Title\nfull body"); const before = listSessions(true).length;
  await expect(promoteTodo(todo.id, config, { tmuxAvailable: () => false })).rejects.toThrow("tmux");
  expect(listSessions(true)).toHaveLength(before);
  let seen: any;
  const session = await promoteTodo(todo.id, config, { tmuxAvailable: () => true, spawnSessionTitler: () => {}, superviseInteractive: async opts => { seen = opts; return { code: 0, detached: true, alive: true }; } });
  expect(seen).toMatchObject({ session, prompt: "Title\nfull body", park: true, resume: false });
  expect(getTodo(todo.id)?.session_id).toBe(session.id);
  await expect(promoteTodo(todo.id, config)).rejects.toThrow("already promoted");
  completeTodo(todo.id, "manual"); await expect(promoteTodo(todo.id, config)).rejects.toThrow("already done");
  deleteSession(session.id);
});
