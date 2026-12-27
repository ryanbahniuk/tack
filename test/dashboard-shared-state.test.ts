import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readState, updateState, watchState, writeAtomic } from "../src/dashboard/state";

const fresh = () => mkdtempSync(join(tmpdir(), "tack-state-"));

describe("shared dashboard state", () => {
  test("a missing or corrupt file reads as empty and is replaced on the next write", () => {
    const dir = fresh();
    expect(readState(dir)).toEqual({});
    writeFileSync(join(dir, "state.json"), "{not json");
    expect(readState(dir)).toEqual({});
    updateState({ sessionId: "ses_a" }, dir);
    expect(readState(dir)).toEqual({ sessionId: "ses_a" });
  });
  test("writers keep each other's keys and leave no temporary files", () => {
    const dir = fresh();
    updateState({ sessionId: "ses_a" }, dir);
    updateState({ range: "90d" }, dir);
    updateState({ showArchived: true }, dir);
    expect(readState(dir)).toEqual({ sessionId: "ses_a", range: "90d", showArchived: true });
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });
  test("a lock abandoned by a dead writer does not block later writes", () => {
    const dir = fresh();
    const lock = join(dir, "state.lock");
    mkdirSync(lock);
    utimesSync(lock, new Date(0), new Date(0));
    updateState({ layout: "inbox" }, dir);
    expect(readState(dir).layout).toBe("inbox");
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });
  test("watchers hear another process's write well before the fallback poll", async () => {
    const dir = fresh();
    const seen: (string | undefined)[] = [];
    const stop = watchState(state => seen.push(state.sessionId), dir, 60_000);
    try {
      writeAtomic(join(dir, "state.json"), JSON.stringify({ sessionId: "ses_b" }));
      for (let i = 0; i < 100 && !seen.length; i++) await Bun.sleep(10);
      expect(seen).toEqual(["ses_b"]);
    } finally { stop(); }
  });
});
