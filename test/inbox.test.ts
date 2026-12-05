import { expect, test } from "bun:test";
import { parseAwaitingDetail } from "../src/session/inbox";
import { inboxItems, nextLayout, inboxPreview, inboxItemRows, inboxWindowStart } from "../src/cli/inbox";
import { createSession, deleteSession, getSession, setSessionAwaitingInput, setSessionAwaitingInputIfFree, clearSessionAwaitingInput, clearSessionAwaitingInputFor, approveSessionPlan, setSessionAwaitingSummary } from "../src/db";

test("hook details reject malformed input and preserve valid prompt shapes", () => {
  expect(parseAwaitingDetail("{", "ask")).toBeNull();
  expect(parseAwaitingDetail('{}', "plan")).toBeNull();
  expect(parseAwaitingDetail(JSON.stringify({ tool_input: { summary: "a".repeat(21000) } }), "plan")).toEqual({ kind: "plan", summary: "a".repeat(20000) });
  expect(parseAwaitingDetail(JSON.stringify({ message: "allow?" }), "permission")).toEqual({ kind: "permission", message: "allow?" });
  expect(parseAwaitingDetail(JSON.stringify({ tool_input: { questions: [{ question: "Which?", options: [{ label: "one" }] }] } }), "ask")).toMatchObject({ kind: "ask", questions: [{ question: "Which?" }] });
});

test("awaiting detail follows the flag and cannot overwrite a different reason", () => {
  const { id } = createSession({});
  try {
    setSessionAwaitingInput(id, "plan", { kind: "plan", summary: "plan" });
    setSessionAwaitingInputIfFree(id, "question", { kind: "text", message: "question" });
    expect(JSON.parse(getSession(id)!.awaiting_detail!)).toEqual({ kind: "plan", summary: "plan" });
    clearSessionAwaitingInputFor(id, "question");
    expect(getSession(id)!.awaiting_detail).not.toBeNull();
    clearSessionAwaitingInput(id);
    expect(getSession(id)!.awaiting_detail).toBeNull();
    setSessionAwaitingInputIfFree(id, "question", { kind: "text", message: "question" });
    clearSessionAwaitingInputFor(id, "question");
    expect(getSession(id)!.awaiting_detail).toBeNull();
    setSessionAwaitingInput(id, "plan", { kind: "plan", summary: "plan" });
    approveSessionPlan(id);
    expect(getSession(id)!.awaiting_detail).toBeNull();
  } finally { deleteSession(id); }
});

test("inbox orders pending non-archived sessions", () => {
  const a = createSession({}); const b = createSession({});
  try {
    const rows = [{ session: { ...a, awaiting_input_at: "2026-02-01" } }, { session: { ...b, awaiting_input_at: "2026-01-01" } }, { session: { ...a, status: "archived" as const, awaiting_input_at: "2025-01-01" } }, { session: a }];
    expect(inboxItems(rows).map(v => v.session.id)).toEqual([b.id, a.id]);
  } finally { deleteSession(a.id); deleteSession(b.id); }
});

test("layouts cycle from inbox through split, list and insights back to inbox", () => {
  expect([nextLayout("inbox"), nextLayout("board"), nextLayout("split"), nextLayout("list"), nextLayout("insights")]).toEqual(["board", "split", "list", "insights", "inbox"]);
});

test("inbox skips on-hold sessions until they are unheld while still awaiting input", () => {
  const a = createSession({}); const b = createSession({});
  try {
    const held = [{ session: { ...a, status: "on_hold" as const, awaiting_input_at: "2026-01-01" } }, { session: { ...b, awaiting_input_at: "2026-02-01" } }];
    expect(inboxItems(held).map(v => v.session.id)).toEqual([b.id]);
    const unheld = [{ session: { ...held[0]!.session, status: a.status } }, held[1]!];
    expect(inboxItems(unheld).map(v => v.session.id)).toEqual([a.id, b.id]);
  } finally { deleteSession(a.id); deleteSession(b.id); }
});


test("preview helpers wrap and select the appropriate end", () => {
  expect(inboxPreview({ kind: "plan", summary: "one two three four five six" }, "", 5)).toEqual(["one", "two", "thr", "ee", "fou"]);
  expect(inboxPreview({ kind: "text", message: "1\n2\n3\n4\n5\n6" }, "", 20)).toEqual(["2", "3", "4", "5", "6"]);
  expect(inboxPreview(null, "capture", 20)).toEqual(["capture"]);
  expect(inboxPreview(null, "", 20)).toEqual([]);
  expect(inboxItemRows(["a", "b"], true, "sent", "reply")).toBe(8);
  expect(inboxItemRows([], false, "", null)).toBe(3);
  expect(inboxWindowStart([2, 2, 3, 2], 2, 7)).toBe(1);
});

test("summary previews retain ask labels and preserve raw fallback", () => {
  const ask = { kind: "ask" as const, questions: [{ question: "Raw question?", options: [{ label: "First", description: "Details" }, { label: "Second" }] }] };
  expect(inboxPreview(ask, "", 40, "Choose an option.")).toEqual(["Choose an option.", "1. First", "2. Second"]);
  expect(inboxPreview(ask, "", 40)).toEqual(["Raw question?", "1. First — Details", "2. Second"]);
  expect(inboxPreview({ kind: "permission", message: "Allow?" }, "capture", 40, "ignored")).toEqual(["Allow?", "capture"]);
});

test("summaries follow awaiting writes and reject stale timestamps", () => {
  const { id } = createSession({});
  try {
    const setSummary = () => setSessionAwaitingSummary(id, getSession(id)!.awaiting_input_at!, "summary");
    setSessionAwaitingInput(id, "plan", { kind: "plan", summary: "plan" });
    setSessionAwaitingSummary(id, "stale", "old");
    expect(getSession(id)!.awaiting_summary).toBeNull();
    setSummary();
    setSessionAwaitingInput(id, "plan");
    expect(getSession(id)!.awaiting_summary).toBeNull();
    setSummary();
    setSessionAwaitingInputIfFree(id, "plan");
    expect(getSession(id)!.awaiting_summary).toBeNull();
    setSummary();
    clearSessionAwaitingInputFor(id, "question");
    expect(getSession(id)!.awaiting_summary).toBe("summary");
    clearSessionAwaitingInputFor(id, "plan");
    expect(getSession(id)!.awaiting_summary).toBeNull();
    setSessionAwaitingInput(id, "plan"); setSummary(); clearSessionAwaitingInput(id);
    expect(getSession(id)!.awaiting_summary).toBeNull();
    setSessionAwaitingInput(id, "plan"); setSummary(); approveSessionPlan(id);
    expect(getSession(id)!.awaiting_summary).toBeNull();
  } finally { deleteSession(id); }
});
