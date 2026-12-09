import { afterEach, expect, test } from "bun:test";
import { createSession, deleteSession, getDb, getSession, listSessions, setSessionStatus } from "../src/db";

const ids: string[] = [];
afterEach(() => {
  for (const id of ids.splice(0)) deleteSession(id);
});

function make(title: string) {
  const s = createSession({ title });
  ids.push(s.id);
  return s;
}

const setColumn = (id: string, column: "archived_at" | "created_at", value: string | null) =>
  getDb().prepare(`UPDATE sessions SET ${column} = ? WHERE id = ?`).run(value, id);

test("archiving stamps archived_at and unarchiving or any other status clears it", () => {
  const s = make("a");
  expect(getSession(s.id)!.archived_at).toBeNull();
  setSessionStatus(s.id, "archived");
  expect(getSession(s.id)!.archived_at).toBe(getSession(s.id)!.updated_at);
  setSessionStatus(s.id, "active");
  expect(getSession(s.id)!.archived_at).toBeNull();
  setSessionStatus(s.id, "archived");
  setSessionStatus(s.id, "on_hold");
  expect(getSession(s.id)!.archived_at).toBeNull();
});

test("listSessions(true) lists non-archived first, then archived newest-archived first with unknown archive time last", () => {
  const active = make("active");
  const held = make("held");
  setSessionStatus(held.id, "on_hold");
  const old = make("old");
  const recent = make("recent");
  const unknown = make("unknown");
  const tied = make("tied");
  for (const s of [old, recent, unknown, tied]) setSessionStatus(s.id, "archived");
  setColumn(old.id, "archived_at", "2026-01-01T00:00:00.000Z");
  setColumn(recent.id, "archived_at", "2026-01-03T00:00:00.000Z");
  setColumn(tied.id, "archived_at", "2026-01-01T00:00:00.000Z");
  setColumn(unknown.id, "archived_at", null);
  setColumn(old.id, "created_at", "2025-01-01T00:00:00.000Z");
  setColumn(tied.id, "created_at", "2025-06-01T00:00:00.000Z");
  const mine = new Set(ids);
  const order = listSessions(true).map((s) => s.id).filter((id) => mine.has(id));
  expect(order.slice(0, 2).sort()).toEqual([active.id, held.id].sort());
  expect(order.slice(2)).toEqual([recent.id, tied.id, old.id, unknown.id]);
});

test("listSessions(false) excludes archived sessions", () => {
  const s = make("gone");
  setSessionStatus(s.id, "archived");
  expect(listSessions(false).some((x) => x.id === s.id)).toBe(false);
});
