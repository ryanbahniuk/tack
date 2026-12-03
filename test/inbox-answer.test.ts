import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createSession, deleteSession, getSession, setSessionAwaitingInput } from "../src/db";
import { answerSession } from "../src/session/answer";

test("answers reject stale prompts before checking for a missing tmux session", () => {
  const { id } = createSession({});
  const calls: string[][] = [];
  const spawn = ((_cmd: string, args: string[]) => { calls.push(args); return { status: 1 }; }) as typeof spawnSync;
  try {
    setSessionAwaitingInput(id, "question", { kind: "text", message: "what?" });
    const row = getSession(id)!;
    expect(answerSession(id, { reason: "question", awaitingAt: "old" }, { kind: "text", text: "x" }, spawn)).toEqual({ ok: false, reason: "prompt changed" });
    expect(calls).toEqual([]);
    expect(answerSession(id, { reason: "question", awaitingAt: row.awaiting_input_at! }, { kind: "text", text: "x" }, spawn)).toEqual({ ok: false, reason: "session is not live" });
  } finally { deleteSession(id); }
});

test("answers a parked supervisor with no stamped pid through its private tmux session", () => {
  const { id } = createSession({});
  const calls: string[][] = [];
  const spawn = ((_cmd: string, args: string[]) => { calls.push(args); return { status: 0 }; }) as typeof spawnSync;
  try {
    setSessionAwaitingInput(id, "question", { kind: "text", message: "what?" });
    let row = getSession(id)!;
    expect(row.pid).toBeNull();
    expect(answerSession(id, { reason: "question", awaitingAt: row.awaiting_input_at! }, { kind: "text", text: "hello\nworld" }, spawn)).toEqual({ ok: true });
    expect(calls.slice(-2)).toEqual([["-L", "tack", "send-keys", "-t", `=tack-${id}:`, "-l", "hello world"], ["-L", "tack", "send-keys", "-t", `=tack-${id}:`, "Enter"]]);
    setSessionAwaitingInput(id, "plan", { kind: "plan", summary: "plan" });
    row = getSession(id)!;
    expect(answerSession(id, { reason: "plan", awaitingAt: row.awaiting_input_at! }, { kind: "plan", accept: false, feedback: "revise" }, spawn)).toEqual({ ok: true });
    expect(getSession(id)!.plan_feedback).toBe("revise");
    expect(answerSession(id, { reason: "plan", awaitingAt: row.awaiting_input_at! }, { kind: "plan", accept: true }, spawn)).toEqual({ ok: true });
    expect(getSession(id)!.plan_approved_at).toBeTruthy();
    setSessionAwaitingInput(id, "permission", { kind: "permission", message: "allow" });
    row = getSession(id)!;
    expect(answerSession(id, { reason: "permission", awaitingAt: row.awaiting_input_at! }, { kind: "permission", option: 2 }, spawn)).toEqual({ ok: true });
    expect(calls.at(-1)?.at(-1)).toBe("2");
    setSessionAwaitingInput(id, "question", { kind: "ask", questions: [{ question: "which", options: [{ label: "one" }] }] });
    row = getSession(id)!;
    expect(answerSession(id, { reason: "question", awaitingAt: row.awaiting_input_at! }, { kind: "ask", option: 1 }, spawn)).toEqual({ ok: true });
    expect(calls.at(-1)?.at(-1)).toBe("1");
    setSessionAwaitingInput(id, "question", { kind: "ask", questions: [{ question: "which", multiSelect: true, options: [{ label: "one" }] }] });
    row = getSession(id)!;
    expect(answerSession(id, { reason: "question", awaitingAt: row.awaiting_input_at! }, { kind: "ask", option: 1 }, spawn)).toMatchObject({ ok: false, reason: "open the session to answer" });
  } finally { deleteSession(id); }
});
