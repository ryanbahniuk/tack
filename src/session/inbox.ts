import type { AwaitingDetail } from "../db/repositories";

export function parseAwaitingDetail(raw: string, kind: "plan" | "ask" | "permission"): AwaitingDetail | null {
  try {
    const input = JSON.parse(raw);
    if (kind === "plan" && typeof input?.tool_input?.summary === "string") return { kind, summary: input.tool_input.summary.slice(0, 20000) };
    if (kind === "permission" && typeof input?.message === "string") return { kind, message: input.message.slice(0, 20000) };
    if (kind === "ask" && Array.isArray(input?.tool_input?.questions)) {
      const questions = input.tool_input.questions;
      if (!questions.every((q: any) => typeof q?.question === "string" && Array.isArray(q.options) && q.options.every((o: any) => typeof o?.label === "string"))) return null;
      const detail = { kind, questions } as AwaitingDetail;
      return JSON.stringify(detail).length <= 20000 ? detail : null;
    }
  } catch {}
  return null;
}
