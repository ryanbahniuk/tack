import type { AgentRow, SessionPrRow, SessionRow } from "../db";
import { sessionAgentsRunning, sessionNeedsInput, sessionWorking, workingAgentCount } from "../cli/liveness";

export function todoSessionStatus(input: { session: SessionRow | null | undefined; agents: AgentRow[]; prs: SessionPrRow[]; tmuxSessions?: ReadonlySet<string> }): { label: string; color: string } {
  const { session, agents, prs, tmuxSessions } = input;
  if (!session) return { label: "deleted", color: "gray" };
  if (session.status === "archived") return { label: "archived", color: "gray" };
  if (sessionNeedsInput(session)) return { label: session.awaiting_reason === "plan" ? "needs approval" : "needs input", color: "yellow" };
  if (sessionWorking(session, tmuxSessions)) return { label: "working", color: "yellow" };
  if (sessionAgentsRunning(agents)) return { label: `agents running (${workingAgentCount(agents)})`, color: "yellow" };
  if (session.status === "on_hold") return { label: "on hold", color: "yellow" };
  if (prs.length) {
    const open = prs.filter(p => p.state === "open" || p.state === "draft").length;
    const merged = prs.filter(p => p.state === "merged").length;
    const closed = prs.filter(p => p.state === "closed").length;
    return { label: [`${open} PR${open === 1 ? "" : "s"} open`, merged ? `${merged} merged` : "", closed ? `${closed} closed` : ""].filter(Boolean).join(" · "), color: "cyan" };
  }
  return { label: "idle", color: "gray" };
}
