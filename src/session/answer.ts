import { spawnSync } from "node:child_process";
import { approveSessionPlan, getSession, setSessionPlanFeedback, type AwaitingDetail } from "../db/repositories";
import { sessionLive } from "../cli/liveness";
import { tmuxHasSession, tmuxSendKeys, tmuxSessionName } from "./tmux";

const KEYS = { permission: ["1", "2", "3"], ask: ["1", "2", "3", "4", "5", "6", "7", "8", "9"], enter: "Enter" } as const;
export type SessionAnswer = { kind: "plan"; accept: boolean; feedback?: string } | { kind: "permission" | "ask"; option: number } | { kind: "text"; text: string };

export function answerSession(id: string, expected: { reason: string; awaitingAt: string }, answer: SessionAnswer, spawn: typeof spawnSync = spawnSync): { ok: true } | { ok: false; reason: string } {
  const row = getSession(id);
  if (!row || row.awaiting_input_at !== expected.awaitingAt || row.awaiting_reason !== expected.reason) return { ok: false, reason: "prompt changed" };
  if (!sessionLive(row) || !tmuxHasSession(tmuxSessionName(id), spawn)) return { ok: false, reason: "session is not live" };
  let detail: AwaitingDetail | null = null;
  try { detail = row.awaiting_detail ? JSON.parse(row.awaiting_detail) : null; } catch {}
  if (answer.kind === "plan" && expected.reason === "plan") {
    if (answer.accept) approveSessionPlan(id); else setSessionPlanFeedback(id, answer.feedback ?? "");
    return { ok: true };
  }
  let sent = false;
  if (answer.kind === "permission" && expected.reason === "permission") {
    const key = KEYS.permission[answer.option - 1];
    if (key) sent = tmuxSendKeys(id, [key], { spawn });
  } else if (answer.kind === "ask" && expected.reason === "question" && detail?.kind === "ask") {
    if (detail.questions.length !== 1 || detail.questions[0]!.multiSelect) return { ok: false, reason: "open the session to answer" };
    const key = KEYS.ask[answer.option - 1];
    if (key && answer.option <= detail.questions[0]!.options.length) sent = tmuxSendKeys(id, [key], { spawn });
  } else if (answer.kind === "text" && expected.reason === "question" && detail?.kind === "text") {
    sent = tmuxSendKeys(id, [answer.text.replace(/[\r\n]+/g, " ")], { literal: true, spawn }) && tmuxSendKeys(id, [KEYS.enter], { spawn });
  } else return { ok: false, reason: "open the session to answer" };
  return sent ? { ok: true } : { ok: false, reason: "could not send answer" };
}
