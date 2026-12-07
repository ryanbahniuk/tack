import { expect, test } from "bun:test";
import { allPrsMerged, sessionDot } from "../src/cli/dashboard";
import { createSession, listSessionPrs, upsertSessionPr } from "../src/db";

function seedPrs(states: ("open" | "draft" | "merged" | "closed")[]) {
  const session = createSession({ title: "dot" });
  states.forEach((state, i) => upsertSessionPr({ sessionId: session.id, url: `https://example.com/pr/${i + 1}`, state, number: i + 1 }));
  return listSessionPrs(session.id);
}

const idle = { needsInput: false, unread: false, active: false };

test("allPrsMerged needs at least one PR and every PR merged", () => {
  expect(allPrsMerged([])).toBe(false);
  expect(allPrsMerged(seedPrs(["merged"]))).toBe(true);
  expect(allPrsMerged(seedPrs(["merged", "merged"]))).toBe(true);
  expect(allPrsMerged(seedPrs(["merged", "open"]))).toBe(false);
  expect(allPrsMerged(seedPrs(["closed"]))).toBe(false);
});

test("all PRs merged shows a filled magenta dot even when the session is idle", () => {
  expect(sessionDot({ ...idle, prs: seedPrs(["merged", "merged"]) })).toEqual({ glyph: "●", color: "magenta" });
});

test("all PRs merged outranks unread and active, so an unread merged session is magenta", () => {
  const prs = seedPrs(["merged"]);
  expect(sessionDot({ ...idle, unread: true, prs })).toEqual({ glyph: "●", color: "magenta" });
  expect(sessionDot({ ...idle, active: true, prs })).toEqual({ glyph: "●", color: "magenta" });
});

test("a mix of merged and open PRs keeps the existing unread/active/idle colors", () => {
  const prs = seedPrs(["merged", "open"]);
  expect(sessionDot({ ...idle, unread: true, prs })).toEqual({ glyph: "●", color: "blue" });
  expect(sessionDot({ ...idle, active: true, prs })).toEqual({ glyph: "●", color: "green" });
  expect(sessionDot({ ...idle, prs })).toEqual({ glyph: "○", color: "gray" });
});

test("needs input stays yellow on top of all PRs merged because it is actionable", () => {
  expect(sessionDot({ ...idle, needsInput: true, unread: true, prs: seedPrs(["merged"]) })).toEqual({ glyph: "●", color: "yellow" });
});

test("no PRs keeps the existing precedence: needs input, unread, active, then hollow gray", () => {
  expect(sessionDot({ ...idle, needsInput: true, unread: true, prs: [] })).toEqual({ glyph: "●", color: "yellow" });
  expect(sessionDot({ ...idle, unread: true, active: true, prs: [] })).toEqual({ glyph: "●", color: "blue" });
  expect(sessionDot({ ...idle, active: true, prs: [] })).toEqual({ glyph: "●", color: "green" });
  expect(sessionDot({ ...idle, prs: [] })).toEqual({ glyph: "○", color: "gray" });
});
