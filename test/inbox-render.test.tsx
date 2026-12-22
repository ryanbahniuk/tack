import { afterEach, expect, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Inbox, inboxAnsweredIds, inboxBorderColor, pruneInboxAnswered } from "../src/cli/inbox";
import type { AwaitingDetail, SessionRow } from "../src/db/repositories";

const WIDTH = 60;
let unmount: (() => void) | null = null;
afterEach(() => { unmount?.(); unmount = null; });

function session(id: string, reason: string, detail: AwaitingDetail | null, title = "Short title", minutesAgo = 12): SessionRow {
  return { id, title, status: "active", awaiting_reason: reason, awaiting_detail: detail ? JSON.stringify(detail) : null, awaiting_input_at: new Date(Date.now() - minutesAgo * 60000 - 1000).toISOString() } as SessionRow;
}

async function rawFrame(items: SessionRow[], { height = 20, scroll = 0, expanded = false, capture = "", selectedId = items[0]?.id ?? null, answeredIds = new Set<string>() } = {}): Promise<string[]> {
  const output = new PassThrough();
  Object.assign(output, { columns: WIDTH, rows: height + 5, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let text = "";
  output.on("data", chunk => { text = stripVTControlCharacters(chunk.toString()); });
  const app = render(<Inbox expanded={expanded} items={items} selectedId={selectedId} width={WIDTH} height={height} capture={capture} scroll={scroll} status="" typing={null} answeredIds={answeredIds} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  unmount = () => app.unmount();
  await app.waitUntilRenderFlush();
  return text.trimEnd().split("\n").map(line => line.trimEnd());
}

function unframe(lines: string[]): string[] {
  return lines.filter(line => !/^[╭╰]/.test(line)).map(line => line.replace(/^│(.*)│$/, "$1").trimEnd());
}

async function frame(...args: Parameters<typeof rawFrame>): Promise<string[]> {
  return unframe(await rawFrame(...args));
}

test("a long title is truncated after the reason label and age so both stay visible", async () => {
  const raw = await rawFrame([session("ses_long", "question", { kind: "text", message: "Ok?" }, "A very long session title ".repeat(10))]);
  expect(unframe(raw)[0]).toStartWith("› question · 12m · ses_long A very long");
  expect(raw.every(line => line.length <= WIDTH)).toBe(true);
});

test("unknown reasons fall back to the raw reason and plan reads as plan approval", async () => {
  const lines = await frame([session("ses_a", "plan", { kind: "plan", summary: "Do it" }), session("ses_b", "custom", null)]);
  expect(lines[0]).toStartWith("› plan approval · 12m · ses_a");
  expect(lines.some(line => line.startsWith("  custom · 12m · ses_b"))).toBe(true);
});

test("a text turn shows the wrapped end of the message so the closing question is visible, not a truncated fragment", async () => {
  const message = [
    "I rebased the branch and the PR is now reopened. ".repeat(6),
    "",
    "The conflict in src/cli/dashboard.tsx came from the footer change, so I kept both sides. ".repeat(4),
    "",
    "Should I merge main to clear the remaining conflict and then continue with the PR watch fixes?",
  ].join("\n");
  const raw = await rawFrame([session("ses_text", "question", { kind: "text", message })], { height: 8 });
  expect(raw.length).toBeLessThanOrEqual(8);
  expect(raw.every(line => line.length <= WIDTH)).toBe(true);
  expect(raw.at(-1)).toStartWith("╰");
  const lines = unframe(raw);
  const body = lines.slice(1, -1).map(line => line.trim()).join(" ");
  expect(body).toContain("Should I merge main to clear the remaining conflict and then continue with the PR watch fixes?");
  expect(lines.at(-1)).toBe("  r reply · space expand · o open");
});

test("a plan body starts at the scroll offset and wraps instead of truncating", async () => {
  const summary = Array.from({ length: 30 }, (_, i) => `step ${i + 1}`).join("\n");
  const raw = await rawFrame([session("ses_plan", "plan", { kind: "plan", summary })], { height: 8, scroll: 5, expanded: true });
  const lines = unframe(raw);
  expect(lines[1]).toBe("  step 6");
  expect(lines.at(-1)).toStartWith("  y approve · n feedback · ctrl-d/u scroll · space");
  expect(raw.length).toBeLessThanOrEqual(8);
});

test("a single-select ask hints the numbered answers and a multi-question ask hints opening the session", async () => {
  const single = await frame([session("ses_ask", "question", { kind: "ask", questions: [{ question: "Which?", options: [{ label: "one" }, { label: "two" }, { label: "three" }] }] })]);
  expect(single).toContain("  1. one");
  expect(single.at(-1)).toBe("  1–3 answer · space expand · o open");
  unmount?.(); unmount = null;
  const multi = await frame([session("ses_multi", "question", { kind: "ask", questions: [{ question: "Which?", multiSelect: true, options: [{ label: "one" }] }] })]);
  expect(multi.at(-1)).toBe("  space expand · o open to answer");
});

test("a permission prompt hints the three numbered choices", async () => {
  const lines = await frame([session("ses_perm", "permission", { kind: "permission", message: "Allow Bash?" })]);
  expect(lines.at(-1)).toBe("  1–3 choose · space expand · o open");
});

test("collapsed previews show plan and ask heads and a non-selected text tail", async () => {
  const lines = await frame([
    session("plan", "plan", { kind: "plan", summary: "one\ntwo\nthree\nfour\nfive\nsix" }),
    session("text", "question", { kind: "text", message: "a\nb\nc\nd\ne\nf" }),
    session("ask", "question", { kind: "ask", questions: [{ question: "Choose?", options: [{ label: "a" }, { label: "b" }, { label: "c" }, { label: "d" }, { label: "e" }] }] }),
  ], { height: 25 });
  expect(lines).toContain("  five"); expect(lines).not.toContain("  six");
  expect(lines).not.toContain("  a"); expect(lines).toContain("  f");
  expect(lines).toContain("  Choose?"); expect(lines).toContain("  4. d"); expect(lines).not.toContain("  5. e");
  expect(lines).toContain("  y approve · n feedback · space expand · o open");
});

test("expanded selection fills available space and other items show headers only", async () => {
  const lines = await frame([session("plan", "plan", { kind: "plan", summary: "1\n2\n3\n4\n5\n6\n7" }), session("other", "question", { kind: "text", message: "hidden preview" })], { height: 14, expanded: true });
  expect(lines).toContain("  7"); expect(lines).not.toContain("  hidden preview");
  expect(lines.some(line => line.includes("other"))).toBe(true);
});

test("windowing keeps a selected item visible with markers above and below", async () => {
  const items = Array.from({ length: 12 }, (_, i) => session(`item${i}`, "question", { kind: "text", message: `body${i}` }));
  const lines = await frame(items, { height: 7, selectedId: "item10" });
  expect(lines.some(line => line.includes("↑") && line.includes("more"))).toBe(true);
  expect(lines.some(line => line.includes("› question") && line.includes("item10"))).toBe(true);
  expect(lines).toContain("  body10"); expect(lines.some(line => line.includes("↓ 1 more"))).toBe(true);
});

test("a selected permission without parsed detail previews its capture", async () => {
  const lines = await frame([session("permission", "permission", null), session("other", "permission", null)], { capture: "Allow command?\n1. Yes\n2. Always\n3. No" });
  expect(lines).toContain("  Allow command?");
  expect(lines).toContain("  1. Yes");
  expect(lines).toContain("  2. Always");
  expect(lines).toContain("  3. No");
  expect(lines.filter(line => line === "  Allow command?")).toHaveLength(1);
});

test("each item sits in its own rounded border that fits within the inbox width", async () => {
  const raw = await rawFrame([session("first", "question", { kind: "text", message: "hi" }), session("second", "plan", { kind: "plan", summary: "do it" })]);
  expect(raw.filter(line => line.startsWith("╭") && line.endsWith("╮"))).toHaveLength(2);
  expect(raw.filter(line => line.startsWith("╰") && line.endsWith("╯"))).toHaveLength(2);
  expect(raw.every(line => line.length <= WIDTH)).toBe(true);
  expect(raw.filter(line => !/^[╭╰]/.test(line)).every(line => line.startsWith("│") && line.endsWith("│"))).toBe(true);
});

test("the empty state and window markers stay outside any border", async () => {
  expect(await rawFrame([])).toEqual(["No prompts awaiting input."]);
  unmount?.(); unmount = null;
  const items = Array.from({ length: 12 }, (_, i) => session(`item${i}`, "question", { kind: "text", message: `body${i}` }));
  const raw = await rawFrame(items, { height: 9, selectedId: "item6" });
  expect(raw[0]).toMatch(/^↑ \d+ more$/);
  expect(raw.at(-1)).toMatch(/^↓ \d+ more$/);
});

test("windowing with many items in a short inbox stays within height and shows the selected item's bottom border", async () => {
  const items = Array.from({ length: 12 }, (_, i) => session(`item${i}`, "question", { kind: "text", message: `body${i}\nmore${i}` }));
  for (const height of [7, 9, 12, 15]) {
    for (const selectedId of ["item0", "item5", "item11"]) {
      const raw = await rawFrame(items, { height, selectedId });
      expect(raw.length).toBeLessThanOrEqual(height);
      const header = raw.findIndex(line => line.includes(`› question`) && line.includes(selectedId));
      expect(header).toBeGreaterThan(0);
      expect(raw.slice(header).find(line => line.startsWith("╰"))).toBeDefined();
      unmount?.(); unmount = null;
    }
  }
});

test("an expanded selection among many items stays within height and keeps its bottom border visible", async () => {
  const summary = Array.from({ length: 40 }, (_, i) => `step ${i + 1}`).join("\n");
  const items = [session("other0", "question", null), session("plan", "plan", { kind: "plan", summary }), session("other1", "question", null), session("other2", "question", null)];
  const raw = await rawFrame(items, { height: 14, selectedId: "plan", expanded: true });
  expect(raw.length).toBeLessThanOrEqual(14);
  const header = raw.findIndex(line => line.includes("› plan approval"));
  const hint = raw.findIndex(line => line.includes("y approve"));
  expect(header).toBeGreaterThan(0);
  expect(hint).toBeGreaterThan(header);
  expect(raw[hint + 1]).toStartWith("╰");
});

test("a long collapsed preview shrinks to fit a short inbox rather than clipping the selected item's border", async () => {
  const raw = await rawFrame([session("ses_text", "question", { kind: "text", message: "1\n2\n3\n4\n5\n6\nfinal words" })], { height: 6 });
  expect(raw.length).toBeLessThanOrEqual(6);
  expect(raw.at(-1)).toStartWith("╰");
  expect(unframe(raw)).toContain("  final words");
});

test("body text wraps to the bordered width so a long message's closing words are not cut off", async () => {
  const message = "This is a long single paragraph message that will certainly need wrapping across lines and ends with closing words";
  const raw = await rawFrame([session("ses_wrap", "question", { kind: "text", message })]);
  expect(raw.every(line => line.length <= WIDTH)).toBe(true);
  const body = unframe(raw).slice(1, -1).map(line => line.trim()).join(" ");
  expect(body).toBe(message);
});

test("collapsed summaries replace raw text while expansion retains it", async () => {
  const item = { ...session("summary", "plan", { kind: "plan", summary: "Raw plan details" }), awaiting_summary: "Approve the plan." };
  const collapsed = await frame([item]);
  expect(collapsed).toContain("  Approve the plan.");
  expect(collapsed).not.toContain("  Raw plan details");
  unmount?.(); unmount = null;
  const expanded = await frame([item], { expanded: true });
  expect(expanded).toContain("  Raw plan details");
  expect(expanded).not.toContain("  Approve the plan.");
});

test("an answered item's border is green whether or not it is selected", () => {
  expect(inboxBorderColor(false, true)).toBe("green");
  expect(inboxBorderColor(true, true)).toBe("green");
});

test("a selected unanswered item's border is cyan and any other item's is gray", () => {
  expect(inboxBorderColor(true, false)).toBe("cyan");
  expect(inboxBorderColor(false, false)).toBe("gray");
});

test("answered items keep the same rounded frame and layout", async () => {
  const items = [session("answered", "question", { kind: "text", message: "hi" }), session("other", "question", { kind: "text", message: "yo" })];
  const raw = await rawFrame(items, { selectedId: "other", answeredIds: new Set(["answered"]) });
  expect(raw.filter(line => line.startsWith("╭") && line.endsWith("╮"))).toHaveLength(2);
  expect(unframe(raw)).toContain("  hi");
});

test("a session counts as answered only while it still awaits the prompt that was answered", () => {
  const answered = new Map([["ses_a", { awaitingAt: "2026-12-06T10:00:00.000Z", at: 1 }], ["ses_b", { awaitingAt: "2026-12-06T10:00:00.000Z", at: 1 }]]);
  const sessions = [{ id: "ses_a", awaiting_input_at: "2026-12-06T10:00:00.000Z" }, { id: "ses_b", awaiting_input_at: "2026-12-06T10:05:00.000Z" }, { id: "ses_c", awaiting_input_at: "2026-12-06T10:00:00.000Z" }];
  expect([...inboxAnsweredIds(answered, sessions)]).toEqual(["ses_a"]);
});

test("pruning drops answers for prompts that are gone or superseded and keeps the map when nothing changed", () => {
  const answered = new Map([["ses_a", { awaitingAt: "t1", at: 1 }], ["ses_b", { awaitingAt: "t1", at: 1 }], ["ses_gone", { awaitingAt: "t1", at: 1 }]]);
  const pruned = pruneInboxAnswered(answered, [{ id: "ses_a", awaiting_input_at: "t1" }, { id: "ses_b", awaiting_input_at: "t2" }]);
  expect([...pruned.keys()]).toEqual(["ses_a"]);
  expect(pruneInboxAnswered(pruned, [{ id: "ses_a", awaiting_input_at: "t1" }])).toBe(pruned);
});


test("a screenshot item renders its label, message and attach hint", async () => {
  const lines = await frame([session("ses_shot", "screenshot", { kind: "screenshot", agentId: "agt_x", prNumber: 12, message: "Screenshot session for PR #12 is waiting for you to attach (agt_x)." })]);
  expect(lines[0]).toStartWith("› screenshot · 12m · ses_shot");
  expect(lines.join(" ")).toContain("Screenshot session for PR #12 is waiting for you");
  expect(lines.at(-1)).toBe("  enter/a attach · space expand");
});

test("permission summaries and expanded fallback show actionable details", async () => {
  const item = session("permission", "permission", { kind: "permission", message: "Allow?", tool: "Bash", input: "git push" });
  const summary = await frame([{ ...item, awaiting_summary: "Allow Bash to run git push" }], { capture: "────\nCaptured" });
  expect(summary).toContain("  Allow Bash to run git push");
  expect(summary).not.toContain("  Allow?");
  unmount?.(); unmount = null;
  const fallback = await frame([item], { expanded: true, capture: "────\nCaptured\n────" });
  expect(fallback).toContain("  Allow?");
  expect(fallback).toContain("  Bash: git push");
  expect(fallback).toContain("  Captured");
  expect(fallback).not.toContain("  ────");
});
