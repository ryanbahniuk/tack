export interface FeedbackReportItem { sourceId: string; decision: "fixed" | "declined" | "not_applicable" | "blocked"; reply: string }

/** Rejects a whole report_pr_feedback call (recording nothing) when it names ids outside the run or omits a required reply, so the agent can correct and retry. */
export function assertFeedbackReport(items: FeedbackReportItem[], valid: Map<string, { kind: string }>, onPr: Set<string>): void {
  const unknown = items.filter((i) => !valid.has(i.sourceId)).map((i) => i.sourceId);
  if (unknown.length > 0) {
    const notInRun = unknown.filter((id) => onPr.has(id));
    const absent = unknown.filter((id) => !onPr.has(id));
    const problems = [
      ...(notInRun.length
        ? [`sourceId(s) on this PR but not part of this run: ${notInRun.join(", ")}. List them in your final summary so the supervisor can name them in fix_pr.`]
        : []),
      ...(absent.length ? [`Unknown sourceId(s): ${absent.join(", ")}.`] : []),
    ];
    throw new Error(`${problems.join(" ")} Valid ids for your task: ${[...valid.keys()].join(", ") || "(none)"}`);
  }
  const emptyReplies = items.filter((i) => !i.reply.trim() && ((i.decision === "fixed" || i.decision === "blocked") || ["ci_check", "dependency_release"].includes(valid.get(i.sourceId)!.kind))).map((i) => i.sourceId);
  if (emptyReplies.length > 0) throw new Error(`A non-empty reply is required for fixed, blocked, CI check, or dependency items: ${emptyReplies.join(", ")}`);
}

export function feedbackReportAck(items: FeedbackReportItem[], valid: Map<string, { decision: string }>): { content: Array<{ type: "text"; text: string }> } {
  const reported = new Set(items.map((i) => i.sourceId));
  const missing = [...valid.keys()].filter((id) => !reported.has(id) && valid.get(id)!.decision === "pending");
  return { content: [{ type: "text", text: JSON.stringify({
    ok: true, recorded: items.length,
    ...(missing.length ? { unreported: missing, note: "These items have no decision yet; report them too (unreported items are declined without a reply)." } : {}),
  }, null, 2) }] };
}

export const PR_REPORT_TOOL_DESCRIPTION = "Report the pull request title and description Tack opens for your work. Call once before finishing. Write the title in the imperative and the body as markdown: what changed and why, and how it was tested. Optionally give a short slug for the branch name.";
