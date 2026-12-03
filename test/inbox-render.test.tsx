import { afterEach, expect, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Inbox } from "../src/cli/inbox";
import type { AwaitingDetail, SessionRow } from "../src/db/repositories";

const WIDTH = 60;
let unmount: (() => void) | null = null;
afterEach(() => { unmount?.(); unmount = null; });

function session(id: string, reason: string, detail: AwaitingDetail | null, title = "Short title", minutesAgo = 12): SessionRow {
  return { id, title, status: "active", awaiting_reason: reason, awaiting_detail: detail ? JSON.stringify(detail) : null, awaiting_input_at: new Date(Date.now() - minutesAgo * 60000 - 1000).toISOString() } as SessionRow;
}

async function frame(items: SessionRow[], { height = 20, scroll = 0, selectedId = items[0]?.id ?? null } = {}): Promise<string[]> {
  const output = new PassThrough();
  Object.assign(output, { columns: WIDTH, rows: height + 5, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let text = "";
  output.on("data", chunk => { text = stripVTControlCharacters(chunk.toString()); });
  const app = render(<Inbox items={items} selectedId={selectedId} focused width={WIDTH} height={height} capture="" scroll={scroll} status="" typing={null} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  unmount = () => app.unmount();
  await app.waitUntilRenderFlush();
  return text.trimEnd().split("\n").map(line => line.trimEnd());
}

test("a long title is truncated after the reason label and age so both stay visible", async () => {
  const lines = await frame([session("ses_long", "question", { kind: "text", message: "Ok?" }, "A very long session title ".repeat(10))]);
  expect(lines[1]).toStartWith("› question · 12m · ses_long A very long");
  expect(lines[1]!.length).toBeLessThanOrEqual(WIDTH);
});

test("unknown reasons fall back to the raw reason and plan reads as plan approval", async () => {
  const lines = await frame([session("ses_a", "plan", { kind: "plan", summary: "Do it" }), session("ses_b", "custom", null)]);
  expect(lines[1]).toStartWith("› plan approval · 12m · ses_a");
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
  const lines = await frame([session("ses_text", "question", { kind: "text", message })], { height: 8 });
  expect(lines.length).toBeLessThanOrEqual(8);
  const body = lines.slice(2, -1).map(line => line.trim()).join(" ");
  expect(body).toContain("Should I merge main to clear the remaining conflict and then continue with the PR watch fixes?");
  expect(lines.every(line => line.length <= WIDTH)).toBe(true);
  expect(lines.at(-1)).toBe("  r reply · o open");
});

test("a plan body starts at the scroll offset and wraps instead of truncating", async () => {
  const summary = Array.from({ length: 30 }, (_, i) => `step ${i + 1}`).join("\n");
  const lines = await frame([session("ses_plan", "plan", { kind: "plan", summary })], { height: 8, scroll: 5 });
  expect(lines[2]).toBe("  step 6");
  expect(lines.at(-1)).toBe("  y approve · n feedback · ctrl-d/u scroll · o open");
  expect(lines.length).toBeLessThanOrEqual(8);
});

test("a single-select ask hints the numbered answers and a multi-question ask hints opening the session", async () => {
  const single = await frame([session("ses_ask", "question", { kind: "ask", questions: [{ question: "Which?", options: [{ label: "one" }, { label: "two" }, { label: "three" }] }] })]);
  expect(single).toContain("  1. one");
  expect(single.at(-1)).toBe("  1–3 answer · o open");
  unmount?.(); unmount = null;
  const multi = await frame([session("ses_multi", "question", { kind: "ask", questions: [{ question: "Which?", multiSelect: true, options: [{ label: "one" }] }] })]);
  expect(multi.at(-1)).toBe("  o open to answer");
});

test("a permission prompt hints the three numbered choices", async () => {
  const lines = await frame([session("ses_perm", "permission", { kind: "permission", message: "Allow Bash?" })]);
  expect(lines.at(-1)).toBe("  1–3 choose · o open");
});
