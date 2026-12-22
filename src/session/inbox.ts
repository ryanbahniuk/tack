import { pendingToolUse } from "../cli/question";
import type { AwaitingDetail } from "../db/repositories";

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
    const details = typeof input?.error_details === "string" ? input.error_details.trim() : "";
    if (error && details) return `API error (${error}): ${details}`.slice(0, 20000);
  } catch {}
  return "Supervisor turn ended with an API error";
}

export function cleanCapture(text: string): string {
  return text.split("\n").filter(line => !/^[\s\u2500-\u257f\-= _|]+$/u.test(line) || !line.trim()).join("\n").replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n").trim();
}
