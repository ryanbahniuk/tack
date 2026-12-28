import { expect, test } from "bun:test";
import { cleanCapture, parseAwaitingDetail, turnErrorMessage } from "../src/session/inbox";
import { inboxBody, inboxItems, inboxHint, inboxDetail, screenshotAwaitingAttach, waitingScreenshot, nextLayout, inboxPreview, inboxItemRows, inboxWindowStart, truncateText, wrapTextCapped } from "../src/cli/inbox";
import { createAgent, createSession, deleteSession, getSession, setSessionAwaitingInput, setSessionAwaitingInputIfFree, clearSessionAwaitingInput, clearSessionAwaitingInputFor, approveSessionPlan, setSessionAwaitingSummary } from "../src/db";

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
  expect(inboxItemRows(["a", "b"], true, "answer failed", "reply")).toBe(8);
  expect(inboxItemRows([], false, "", null)).toBe(3);
  expect(inboxWindowStart([2, 2, 3, 2], 2, 7)).toBe(1);
});

test("summary previews retain ask labels and preserve raw fallback", () => {
  const ask = { kind: "ask" as const, questions: [{ question: "Raw question?", options: [{ label: "First", description: "Details" }, { label: "Second" }] }] };
  expect(inboxPreview(ask, "", 40, "Choose an option.")).toEqual(["Choose an option.", "1. First", "2. Second"]);
  expect(inboxPreview(ask, "", 40)).toEqual(["Raw question?", "1. First — Details", "2. Second"]);
  expect(inboxPreview({ kind: "permission", message: "Allow?" }, "capture", 40, "ignored")).toEqual(["ignored"]);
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

test("turn failure payloads produce bounded API messages or a generic fallback", () => {
  expect(turnErrorMessage(JSON.stringify({ error: "rate_limit", error_details: "retry later", last_assistant_message: "hello" }))).toBe("API error (rate_limit): retry later");
  expect(turnErrorMessage('{"error":"server_error"}')).toBe("Supervisor turn ended with an API error");
  expect(turnErrorMessage("{")).toBe("Supervisor turn ended with an API error");
  expect(turnErrorMessage(JSON.stringify({ error: "x", error_details: "a".repeat(21000) })).length).toBe(20000);
});

test("login failures show recovery guidance and the rendered Claude message", () => {
  const guidance = "Login expired: run `claude` and type /login, then press r to restart.";
  expect(turnErrorMessage(JSON.stringify({ error: "authentication_failed", last_assistant_message: "∷ Login expired · Please run /login" }))).toBe(`${guidance}\n\nLogin expired · Please run /login`);
  expect(turnErrorMessage(JSON.stringify({ error: "unknown", error_details: "unrelated", last_assistant_message: "Not logged in" }))).toBe(`${guidance}\n\nNot logged in`);
  expect(turnErrorMessage(JSON.stringify({ error_details: "Invalid API key" }))).toBe(`${guidance}\n\nInvalid API key`);
  expect(turnErrorMessage(JSON.stringify({ error: "authentication_failed" }))).toBe(guidance);
  expect(turnErrorMessage(JSON.stringify({ error: "authentication_failed", last_assistant_message: "x".repeat(21000) })).length).toBe(20000);
});

test("turn failures retain available text and strip leading decorative glyphs", () => {
  expect(turnErrorMessage(JSON.stringify({ error: "server_error", last_assistant_message: "∷  Try again  " }))).toBe("API error (server_error): Try again");
  expect(turnErrorMessage(JSON.stringify({ last_assistant_message: "  ∷  Last message  " }))).toBe("Last message");
  expect(turnErrorMessage(JSON.stringify({ error_details: "  • Details  " }))).toBe("Details");
  expect(turnErrorMessage(JSON.stringify({ error: 42, error_details: null, last_assistant_message: "∷ " }))).toBe("Supervisor turn ended with an API error");
});

test("inbox derives recoverable agent errors after the orphan grace period and preserves stored input", () => {
  const session = createSession({});
  try {
    const agent = createAgent({ sessionId: session.id, projectName: "p" });
    const now = Date.parse("2026-01-01T00:01:00Z");
    const orphan = { ...agent, status: "running" as const, pid: null, updated_at: "2026-01-01T00:00:00Z" };
    expect(inboxItems([{ session, agents: [orphan] }], now - 1)).toEqual([]);
    const item = inboxItems([{ session, agents: [orphan] }], now)[0]!.session;
    expect(item.awaiting_input_at).toBe(orphan.updated_at);
    expect(inboxDetail(item)).toEqual({ kind: "error", message: `Agents stopped by a lost connection:\n${agent.id}: runner stopped` });
    const failed = { ...orphan, status: "failed" as const, error: "fetch failed\nmore", finished_at: "2026-01-01T00:00:30Z" };
    expect(inboxDetail(inboxItems([{ session, agents: [failed] }], now - 59000)[0]!.session)).toEqual({ kind: "error", message: `Agents stopped by a lost connection:\n${agent.id}: fetch failed` });
    const stored = { ...session, awaiting_input_at: "2026-01-02", awaiting_reason: "plan" };
    expect(inboxItems([{ session: stored, agents: [failed] }], now)[0]!.session).toEqual(stored);
    expect(inboxItems([{ session: { ...session, status: "archived" }, agents: [failed] }, { session: { ...session, status: "on_hold" }, agents: [failed] }], now)).toEqual([]);
    expect(inboxHint("error", null)).toBe("r restart · space expand · o open");
  } finally { deleteSession(session.id); }
});


test("waiting screenshots take precedence over lost connections and retain real prompts", () => {
  const session = createSession({});
  try {
    const base = createAgent({ sessionId: session.id, projectName: "p" });
    const older = { ...base, id: "agt_old", workspace_type: "screenshot" as const, status: "pending" as const, activity: "waiting for the human to attach", created_at: "2026-01-01", session_pr_id: "pr1" };
    const newer = { ...older, id: "agt_new", created_at: "2026-01-02", session_pr_id: "missing" };
    expect(screenshotAwaitingAttach(older)).toBe(true);
    expect(screenshotAwaitingAttach({ ...older, activity: "attended" })).toBe(false);
    expect(screenshotAwaitingAttach({ ...older, status: "completed" })).toBe(false);
    expect(screenshotAwaitingAttach({ ...older, workspace_type: null })).toBe(false);
    const failed = { ...base, status: "failed" as const };
    const prs = [{ id: "pr1", number: 12 }] as import("../src/db/repositories").SessionPrRow[];
    const row = { session, agents: [newer, failed, older], prs };
    const item = inboxItems([row])[0]!.session;
    expect(item.awaiting_input_at).toBe(older.created_at);
    expect(item.awaiting_summary).toBeNull();
    expect(inboxDetail(item)).toEqual({ kind: "screenshot", agentId: older.id, prNumber: 12, message: "Verification session for PR #12 is waiting for you to attach (agt_old).\nVerification session for PR #? is waiting for you to attach (agt_new)." });
    expect(waitingScreenshot({ agents: [newer] })).toEqual({ agentId: newer.id, prNumber: null });
    const prompt = { ...session, awaiting_input_at: "2026-02-01", awaiting_reason: "plan" };
    expect(inboxItems([{ ...row, session: prompt }])[0]!.session).toEqual(prompt);
    expect(waitingScreenshot(row)).toEqual({ agentId: older.id, prNumber: 12 });
    expect(inboxItems([{ ...row, session: { ...session, status: "archived" } }, { ...row, session: { ...session, status: "on_hold" } }])).toEqual([]);
    expect(inboxHint("screenshot", inboxDetail(item))).toBe("enter/a attach · space expand");
    expect(inboxHint("screenshot", inboxDetail(item), true)).toBe("enter/a attach · space collapse");
    expect(inboxHint("plan", null, false, { prNumber: 12 })).toBe("y approve · n feedback · space expand · o open · a screenshot #12");
    expect(inboxHint("question", null, false, { prNumber: null })).toBe("space expand · o open · a screenshot #?");
  } finally { deleteSession(session.id); }
});

test("permission fallback cleans separators and retains tool details", () => {
  expect(cleanCapture("\n────\n  \nHello\n---\n\n\nworld\n|||\n")).toBe("Hello\n\nworld");
  expect(cleanCapture("  ── | ==  ")).toBe("");
  expect(inboxBody({ kind: "permission", message: "Allow?", tool: "Bash", input: "git push" }, "────\nYes\n────", 80, 10, 0)).toEqual(["Allow?", "Bash: git push", "Yes"]);
});

test("truncateText adds an ellipsis only when text is cut", () => {
  expect(truncateText("short", 5)).toBe("short");
  expect(truncateText("too long", 5)).toBe("too …");
  expect(truncateText("anything", 0)).toBe("");
});

test("truncateText counts wide characters by display width", () => {
  expect(truncateText("界界界", 6)).toBe("界界界");
  expect(truncateText("界界界", 5)).toBe("界界…");
  expect(truncateText("界界界", 4)).toBe("界…");
});

test("wrapTextCapped leaves text within the cap unchanged", () => {
  expect(wrapTextCapped("one two\nthree", 10, 2)).toEqual(["one two", "three"]);
});

test("wrapTextCapped ends the last kept line with an ellipsis that fits the width", () => {
  expect(wrapTextCapped("one two three", 5, 2)).toEqual(["one", "two…"]);
  expect(wrapTextCapped("abcde fghij klmno", 5, 2)).toEqual(["abcde", "fghi…"]);
  expect(wrapTextCapped("界界 界界", 4, 1)).toEqual(["界…"]);
});
