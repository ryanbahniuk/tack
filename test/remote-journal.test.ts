import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJournal, RunJournal, runJournalDir } from "../src/remote/journal";

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "tack-journal-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("replays only frames after the cursor and continues the sequence after reopening", () => {
  const dir = join(temp(), "run");
  const journal = new RunJournal(dir);
  journal.append({ type: "phase", name: "a" });
  journal.append({ type: "event", name: "b" });
  expect(readJournal(dir, 1).map((f) => f.seq)).toEqual([2]);
  const reopened = new RunJournal(dir);
  expect(reopened.append({ type: "finished" }).seq).toBe(3);
  expect(readJournal(dir).map((f) => f.type)).toEqual(["phase", "event", "finished"]);
  expect(readJournal(dir, 3)).toEqual([]);
});

test("does not expose an incomplete trailing frame", () => {
  const dir = join(temp(), "run");
  const journal = new RunJournal(dir);
  journal.append({ type: "phase" });
  appendFileSync(join(dir, "frames.ndjson"), '{"seq":2,"type":"ev');
  expect(readJournal(dir).map((f) => f.seq)).toEqual([1]);
  expect(() => new RunJournal(dir)).toThrow("Incomplete journal frame");
});

test("rejects sequence gaps, bad cursors and unsafe identifiers", () => {
  const dir = temp();
  writeFileSync(join(dir, "frames.ndjson"), '{"seq":1,"type":"a"}\n{"seq":3,"type":"b"}\n');
  expect(() => readJournal(dir)).toThrow("Invalid journal frame sequence");
  expect(() => readJournal(dir, -1)).toThrow("Invalid journal cursor");
  expect(() => runJournalDir("../x", "agt_1", dir)).toThrow("Invalid run identifier");
  expect(() => runJournalDir("ses_1", "a/b", dir)).toThrow("Invalid run identifier");
  expect(runJournalDir("ses_1", "agt_1", dir)).toBe(join(dir, "runs", "ses_1", "agt_1"));
});

test("stores the spec with mode 0600 and refuses to overwrite it", () => {
  const journal = new RunJournal(join(temp(), "run"));
  const path = journal.writeSpec({ prompt: "x" });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ prompt: "x" });
  expect(() => journal.writeSpec({ prompt: "y" })).toThrow();
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ prompt: "x" });
});

test("replaces the status file atomically without leaving temporary files", () => {
  const dir = join(temp(), "run");
  const journal = new RunJournal(dir);
  journal.writeStatus({ status: "running" });
  journal.writeStatus({ status: "done" });
  expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8"))).toEqual({ status: "done" });
  expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  expect(statSync(join(dir, "run.json")).mode & 0o777).toBe(0o600);
});
