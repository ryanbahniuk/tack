import { afterEach, expect, test } from "bun:test";
import { createRunFlag, getDb, listPendingRunFlags, resolveRunFlag } from "../src/db";

const ids: string[] = [];
afterEach(() => {
  const db = getDb();
  for (const id of ids.splice(0)) db.prepare("DELETE FROM run_flags WHERE id = ?").run(id);
});

test("creates flags and lists pending flags for their session", () => {
  const first = createRunFlag({ sessionId: "session-a", agentId: "agent-a", reason: "Unsafe command", severity: "high" });
  const other = createRunFlag({ sessionId: "session-b", agentId: "agent-b", reason: "Misalignment", severity: "low" });
  ids.push(first.id, other.id);
  expect(first).toMatchObject({ session_id: "session-a", agent_id: "agent-a", reason: "Unsafe command", severity: "high", status: "pending", resolved_at: null });
  expect(first.created_at).toBeTruthy();
  expect(listPendingRunFlags("session-a")).toEqual([first]);
  expect(listPendingRunFlags("session-b")).toEqual([other]);
});

test("resolves approved and rejected flags without changing a prior decision", () => {
  const approved = createRunFlag({ sessionId: "session-c", agentId: "agent-c", reason: "First", severity: "high" });
  const rejected = createRunFlag({ sessionId: "session-c", agentId: "agent-d", reason: "Second", severity: "low" });
  ids.push(approved.id, rejected.id);
  resolveRunFlag(approved.id, "approved");
  expect(listPendingRunFlags("session-c")).toEqual([rejected]);
  resolveRunFlag(rejected.id, "rejected");
  resolveRunFlag(approved.id, "rejected");
  expect(listPendingRunFlags("session-c")).toEqual([]);
  const rows = getDb().query("SELECT status, resolved_at FROM run_flags WHERE id = ?");
  expect(rows.get(approved.id)).toMatchObject({ status: "approved", resolved_at: expect.any(String) });
  expect(rows.get(rejected.id)).toMatchObject({ status: "rejected", resolved_at: expect.any(String) });
});
