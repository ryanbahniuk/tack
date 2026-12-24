import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildOpsBugReport, claudeTranscriptPath, extractRecentExchanges, resolveTackBugSource, tackOpsBugSeed } from "./bug-report";

const fixture = readFileSync(new URL("./fixtures/ops-bug-transcript.jsonl", import.meta.url), "utf8");
test("recent exchanges keep five human turns and their tool results", () => {
  const text = extractRecentExchanges(fixture);
  expect(text).not.toContain("question 2");
  expect(text).toContain("question 3");
  expect(text).toContain("question 7");
  expect(text).toContain('Tool call Read: {"path":"file"}');
  expect(text.match(/Tool result: tool output/g)?.length).toBe(5);
  expect(text).not.toContain("secret thinking");
  expect(text).not.toContain("meta secret");
});
test("ops report uses Claude transcript and falls back to the pane", async () => {
  const state = () => ({ model: "m", resumeRef: "ref", costRef: "cost", codeVersion: "code", configVersion: "config" });
  const base = { state, capture: () => "pane", runtime: async () => "claude", read: (path: string) => path.endsWith(".jsonl") ? fixture : "log" };
  const report = await buildOpsBugReport(base);
  expect(report).toContain("Recent ops conversation (last 5 exchanges)");
  expect(report).toContain("ref.jsonl");
  expect(report).toContain("question 7");
  expect(await buildOpsBugReport({ ...base, runtime: async () => "codex" })).toContain("Ops pane (tail)\n\npane");
  expect(await buildOpsBugReport({ ...base, read: () => "" })).toContain("Ops pane (tail)\n\npane");
  expect(claudeTranscriptPath("/a.b/c_d", "ref", "/home")).toBe("/home/.claude/projects/-a-b-c-d/ref.jsonl");
});
test("ops report tolerates failing sources and bounds large evidence", async () => {
  const fail = () => { throw new Error("unavailable"); };
  expect(await buildOpsBugReport({ state: fail, read: fail, capture: fail, runtime: fail })).toContain("# Tack ops bug report");
  const huge = "😀".repeat(200000);
  const report = await buildOpsBugReport({ state: () => ({ model: huge }), runtime: async () => huge, read: () => huge, capture: () => huge });
  expect(report.length).toBeLessThan(45000);
  expect(Buffer.byteLength(report)).toBeLessThan(190000);
});
test("ops seed quotes descriptions and warns about missing project", () => {
  expect(tackOpsBugSeed("first\nsecond", false)).toContain("> first\n> second");
  expect(tackOpsBugSeed("", true)).toContain("infer the problem from the ops conversation");
  expect(tackOpsBugSeed("", false)).toContain("Warning: no configured project is named tack");
  expect(tackOpsBugSeed("x".repeat(100000), false).length).toBeLessThan(3000);
});
test("bug source selects explicit and attached sources", () => {
  expect(resolveTackBugSource({}, {})).toBeUndefined();
  expect(resolveTackBugSource({ "tack-bug-from": "s" }, {})).toEqual({ kind: "session", id: "s" });
  expect(resolveTackBugSource({ "tack-bug-from-ops": true }, {})).toEqual({ kind: "ops" });
  expect(resolveTackBugSource({ "tack-bug-from-env": true }, { TACK_ATTACHED_SESSION: "s", TACK_ATTACHED_OPS: "1" })).toEqual({ kind: "session", id: "s" });
  expect(resolveTackBugSource({ "tack-bug-from-env": true }, { TACK_ATTACHED_OPS: "1" })).toEqual({ kind: "ops" });
  expect(() => resolveTackBugSource({ "tack-bug-from-env": true }, { TACK_ATTACHED_OPS: "0" })).toThrow("Neither TACK_ATTACHED_SESSION nor TACK_ATTACHED_OPS is set");
  expect(() => resolveTackBugSource({ "tack-bug-from": "s", "tack-bug-from-ops": true }, {})).toThrow();
});
