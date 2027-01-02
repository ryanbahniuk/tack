import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { migrate } from "../src/db/migrate";

test("watch ownership migration is replayable and logs row changes only once the DB holds a watch snapshot", () => {
  const db = new Database(":memory:");
  try {
    migrate(db);
    for (const [table, column] of [["session_prs", "watch_host"], ["session_jira_tickets", "watch_host"], ["agents", "origin_host"], ["session_events", "origin_id"]]) {
      const columns = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
      expect(columns.some(c => c.name === column)).toBe(true);
    }
    db.exec("INSERT INTO sessions (id, status, created_at, updated_at) VALUES ('s', 'active', 'now', 'now')");
    db.exec("INSERT INTO session_prs (id, session_id, url, created_at, updated_at) VALUES ('q', 's', 'url0', 'now', 'now')");
    db.exec("UPDATE session_prs SET title = 'before any snapshot' WHERE id = 'q'");
    expect(db.query("SELECT COUNT(*) AS n FROM box_change_log").get()).toEqual({ n: 0 });
    db.exec("INSERT INTO watch_snapshots (session_id, watch_epoch, snapshot_hash, snapshot_ref, updated_at) VALUES ('s', 1, 'h', 'r', 'now')");
    db.exec("INSERT INTO session_prs (id, session_id, url, created_at, updated_at) VALUES ('p', 's', 'url', 'now', 'now')");
    db.exec("UPDATE session_prs SET watch_host = 'box' WHERE id = 'p'");
    db.exec("DELETE FROM session_prs WHERE id = 'p'");
    expect(db.query("SELECT tbl, pk, op FROM box_change_log ORDER BY seq").all()).toEqual([
      { tbl: "session_prs", pk: "p", op: "insert" },
      { tbl: "session_prs", pk: "p", op: "update" },
      { tbl: "session_prs", pk: "p", op: "delete" },
    ]);
    db.exec("DELETE FROM _migrations WHERE version = 55");
    expect(() => migrate(db)).not.toThrow();
  } finally { db.close(); }
});
