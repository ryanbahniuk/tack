import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { migrate } from "../src/db/migrate";

test("agent placement migration adds nullable columns and can be reapplied", () => {
  const db = new Database(":memory:");
  try {
    migrate(db);
    const columns = db.query("PRAGMA table_info(agents)").all() as { name: string; notnull: number }[];
    for (const name of ["placement", "placement_host", "placement_reason", "remote_worktree_path"]) {
      expect(columns.find(column => column.name === name)?.notnull).toBe(0);
    }
    db.exec("DELETE FROM _migrations WHERE version = 52");
    expect(() => migrate(db)).not.toThrow();
  } finally { db.close(); }
});

test("mirror removal migration drops mirror tables and retains host health", () => {
  const db = new Database(":memory:");
  try {
    migrate(db);
    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    expect(tables.some(table => table.name.startsWith("mirror_"))).toBe(false);
    expect(tables.some(table => table.name === "remote_hosts")).toBe(true);
  } finally { db.close(); }
});
