import { readArtifact } from "../artifacts/store";
import { getBoxWatchHost, listRemoteHosts, isManualWorkspace, isPrFixAgent, isReviewAgent, isScreenshotAgent } from "../db";
import { readScreenshotPublish } from "../screenshot/attach";
import { isAlive } from "../process/self";
import { tmuxHasSession, tmuxSessionName } from "../session/tmux";
import { isMonitorAgent, type AgentRow, type SessionRow } from "../db/repositories";

/** A session is live while its supervisor runs: the launching pid, or the tmux session
 * that keeps the TUI alive after that client detaches or the session is parked. Callers
 * looping over many sessions pass one `tmuxListSessions()` result. */
export function sessionLive(s: SessionRow, tmuxSessions?: ReadonlySet<string>): boolean {
  if (isAlive(s.pid)) return true;
  if (s.status === "archived") return false;
  const name = tmuxSessionName(s.id);
  return tmuxSessions ? tmuxSessions.has(name) : tmuxHasSession(name);
}

/**
 * UserPromptSubmit sets the turn flag; Stop / idle_prompt clear it. Liveness
 * guards against a crashed supervisor leaving it set, and a pending plan prompt or
 * open question needs input rather than counting as working.
 */
export function sessionWorking(s: SessionRow, tmuxSessions?: ReadonlySet<string>): boolean {
  return sessionLive(s, tmuxSessions) && !!s.supervisor_turn_started_at && !s.awaiting_input_at;
}

/** A box-owned row is only as fresh as its last sync: the box must be reachable and the row recently updated. */
export const BOX_ROW_FRESH_MS = 10 * 60_000;

export function boxHostReachable(host: string, hosts = listRemoteHosts()): boolean {
  return hosts.find(h => h.name === host)?.status === "ok";
}

export function boxRowLive(host: string, updatedAt: string, now = Date.now(), hosts = listRemoteHosts()): boolean {
  return boxHostReachable(host, hosts) && now - Date.parse(updatedAt) < BOX_ROW_FRESH_MS;
}

/** Where a session's PR/Jira watching runs when it isn't this machine, and whether that box can be reached. */
export function boxWatchStatus(sessionId: string, hosts = listRemoteHosts()): { host: string; reachable: boolean } | null {
  const host = getBoxWatchHost(sessionId);
  return host ? { host, reachable: boxHostReachable(host, hosts) } : null;
}

/** An agent is live while it's marked running and its runner is alive: by pid here, by box reachability and a fresh `updated_at` for a box-owned row. */
export function agentLive(a: AgentRow, now = Date.now(), hosts?: ReturnType<typeof listRemoteHosts>): boolean {
  if (a.status !== "running") return false;
  return a.origin_host ? boxRowLive(a.origin_host, a.updated_at, now, hosts) : isAlive(a.pid);
}

export function workingAgentCount(agents: AgentRow[]): number {
  return agents.filter((a) => !isManualWorkspace(a) && !isScreenshotAgent(a) && !isMonitorAgent(a) && agentLive(a)).length;
}

/** A session has running agents when a non-manual agent is live. */
export function sessionAgentsRunning(agents: AgentRow[]): boolean {
  return agents.some((a) => !isManualWorkspace(a) && !isMonitorAgent(a) && agentLive(a));
}

/** A session is active while its supervisor or any agent is live. */
export function sessionActive(s: SessionRow, agents: AgentRow[], tmuxSessions?: ReadonlySet<string>): boolean {
  return sessionLive(s, tmuxSessions) || sessionAgentsRunning(agents);
}

export function sessionNeedsInput(s: SessionRow): boolean {
  return Boolean(s.awaiting_input_at);
}

/** Finished work is unread until the session is viewed, provided no agent is pending or live. */
export function sessionUnread(s: SessionRow, allAgents: AgentRow[]): boolean {
  const agents = allAgents.filter((a) => !isMonitorAgent(a));
  if (agents.some((a) => a.status === "pending" || agentLive(a))) return false;
  return agents.some(
    (a) =>
      (a.status === "done" || a.status === "failed") &&
      a.finished_at !== null &&
      (s.last_seen_at === null || a.finished_at > s.last_seen_at),
  );
}

/** Display publication progress without changing the runtime lifecycle or liveness. */
export function agentDisplayStatus(a: AgentRow): { label: string; color?: string } {
  // A manual workspace's `done` only means "nothing to run"; the human may still be
  // editing it, so don't present it as finished agent work.
  if (isManualWorkspace(a)) return { label: "human", color: "blue" };
  if (isReviewAgent(a) && a.review_ref) {
    try {
      const { verdict } = JSON.parse(readArtifact(a.review_ref));
      if (["approve", "changes_requested", "comment"].includes(verdict))
        return { label: verdict, color: verdict === "approve" ? "green" : "yellow" };
    } catch { /* A missing report should not prevent rendering agent status. */ }
  }
  if (isScreenshotAgent(a) && a.status === "done") {
    const status = readScreenshotPublish(a.session_id, a.id)?.status;
    if (status === "published") return { label: "published", color: "green" };
    if (status === "failed") return { label: "publish failed", color: "red" };
    if (status === "no_screenshots") return { label: "no screenshots", color: "yellow" };
    if (status === "not_published") return { label: "not published", color: "yellow" };
  }
  if (isScreenshotAgent(a) && a.status === "pending") return { label: "attach", color: "cyan" };
  if (isPrFixAgent(a)) {
    if (a.status === "done" && !a.post_fixed_at) return { label: a.fix_outcome === "awaiting_signature" ? "awaiting signature" : "pushing", color: "yellow" };
    switch (a.fix_outcome) {
      case "pushed": return { label: "done", color: "green" };
      case "no_changes": return { label: "no-op", color: "gray" };
      case "push_rejected": return { label: "rejected", color: "yellow" };
      case "not_pushed": return { label: "unpushed", color: "yellow" };
      case "failed": return { label: "failed", color: "red" };
      case "stopped": return { label: "stopped", color: "gray" };
    }
  }
  return {
    label: a.status,
    color: agentLive(a) ? "yellow" : a.status === "done" ? "green" : a.status === "failed" ? "red" : "gray",
  };
}
