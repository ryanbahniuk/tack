import { pendingToolUse } from "../cli/question";
import { clearSessionAwaitingInputFor, getSession, listPendingRunFlags, setSessionAwaitingInputIfFree, type AwaitingDetail } from "../db/repositories";

export function parseAwaitingDetail(raw: string, kind: "plan" | "ask" | "permission"): AwaitingDetail | null {
  try {
    const input = JSON.parse(raw);
    if (kind === "plan" && typeof input?.tool_input?.summary === "string") return { kind, summary: input.tool_input.summary.slice(0, 20000) };
    if (kind === "permission" && typeof input?.message === "string") {
      const tool = typeof input.transcript_path === "string" ? pendingToolUse(input.transcript_path) : null;
      return { kind, message: input.message.slice(0, 20000), ...tool };
    }
    if (kind === "ask" && Array.isArray(input?.tool_input?.questions)) {
      const questions = input.tool_input.questions;
      if (!questions.every((q: any) => typeof q?.question === "string" && Array.isArray(q.options) && q.options.every((o: any) => typeof o?.label === "string"))) return null;
      const detail = { kind, questions } as AwaitingDetail;
      return JSON.stringify(detail).length <= 20000 ? detail : null;
    }
  } catch {}
  return null;
}

export function turnErrorMessage(raw: string): string {
  try {
    const input = JSON.parse(raw);
    const error = typeof input?.error === "string" ? input.error.trim() : "";
    const clean = (value: unknown) => typeof value === "string" ? value.trim().replace(/^[^\p{L}\p{N}]+/u, "").trim() : "";
    const details = clean(input?.error_details);
    const last = clean(input?.last_assistant_message);
    const authPattern = /login expired|please run \/login|not logged in|invalid api key|oauth token (has )?expired/i;
    const authText = [details, last].find(text => authPattern.test(text));
    if (error === "authentication_failed" || authText) {
      const source = authText || details || last;
      return (`Login expired: run \`claude\` and type /login, then press r to restart.` + (source ? `\n\n${source}` : "")).slice(0, 20000);
    }
    const text = details || last;
    if (text) return (error ? `API error (${error}): ${text}` : text).slice(0, 20000);
  } catch {}
  return "Supervisor turn ended with an API error";
}

export function cleanCapture(text: string): string {
  return text.split("\n").filter(line => !/^[\s\u2500-\u257f\-= _|]+$/u.test(line) || !line.trim()).join("\n").replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n").trim();
}

export function refreshRunFlagInbox(sessionId: string): void {
  const session = getSession(sessionId);
  if (!session) return;
  let owned = false;
  try { owned = session.awaiting_reason === "error" && JSON.parse(session.awaiting_detail ?? "null")?.message?.startsWith("Run flag review: ") === true; } catch {}
  if (owned) clearSessionAwaitingInputFor(sessionId, "error");
  else if (session.awaiting_input_at) return;
  const flag = listPendingRunFlags(sessionId)[0];
  if (flag) setSessionAwaitingInputIfFree(sessionId, "error", {
    kind: "error", message: `Run flag review: ${flag.id} (${flag.severity}) for ${flag.agent_id}\n${flag.reason}`,
  });
}
