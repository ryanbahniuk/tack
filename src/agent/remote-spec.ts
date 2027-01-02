import type { Model, Project, ResolvedPersona, TackConfig } from "../config/schema";
import {
  createAmendment, getAmendment, isMonitorAgent, isPrFixAgent, isReviewAgent, latestSharedContext, listAgentPrFeedback, listAgents, listProjectPrHeadBranches,
  listSessionJiraTickets, listSessionPrs, recordPrFeedbackDecision, setAgentReviewRef, type AgentRow, type SessionPrRow, type SessionRow,
} from "../db";
import {
  agentArtifactPath, readArtifact, readPrDescription, writeAgentArtifact, writeAmendmentArtifact, writePrDescription, writePrFeedbackArtifact,
} from "../artifacts/store";
import { recordSessionEvent } from "../session/events";
import { JIRA_KEY_RE } from "../projects/jira";
import { jiraPrBranchName, sessionPrBranch, uniquePrBranch } from "../worktree/worktree";
import { prFixCommitSubject } from "../prwatch/watch";
import type { AgentSnapshot, FixInputs, PrInputs, RunSpec } from "../remote/run-spec";
import { firstLine, type PrReport } from "./pr-lifecycle";
import type { RemoteBackend } from "./remote-backend";

export function agentSnapshots(sessionId: string): AgentSnapshot[] {
  return listAgents(sessionId).filter(a => !isMonitorAgent(a)).map(a => ({
    id: a.id, ...(a.persona ? { persona: a.persona } : {}), ...(a.workspace_type ? { workspace_type: a.workspace_type } : {}),
    project: a.project_name, status: a.status, model: a.model, runtime: a.runtime, cost: a.cost,
  }));
}

/** A builder in the PR sense: a writing agent that is neither a reviewer nor a PR fixer. */
export function isLifecycleBuilder(agent: AgentRow, persona: Pick<ResolvedPersona, "permissions">): boolean {
  return !isReviewAgent(agent) && !isPrFixAgent(agent) && !isMonitorAgent(agent) && agent.workspace_type === null && persona.permissions.access === "write";
}

export function agentHasOpenPr(agent: AgentRow): boolean {
  return listSessionPrs(agent.session_id).some(p => p.agent_id === agent.id && (p.state === "open" || p.state === "draft"));
}

/** The laptop decides naming, base and draft for the agent's PR before it runs; the runner may refine the branch from `report_pr`'s slug. */
export async function builderPrInputs(config: TackConfig, agent: AgentRow, session: SessionRow, project: Project, prompt: string): Promise<PrInputs> {
  const fallbackTitle = firstLine(prompt) || "Update";
  const taken = listProjectPrHeadBranches(project.name);
  const tickets = listSessionJiraTickets(session.id).filter(ticket => JIRA_KEY_RE.test(ticket.key));
  const ticket = tickets.find(row => row.agent_id === agent.id) ?? tickets[0];
  let prBranch: string;
  if (ticket) prBranch = await uniquePrBranch(project.path, jiraPrBranchName(ticket.key, fallbackTitle), taken);
  else {
    prBranch = sessionPrBranch(session.id, fallbackTitle);
    if (taken.includes(prBranch)) prBranch = `${prBranch}-${agent.id.slice(-4)}`;
  }
  return { autoOpenPrs: config.autoOpenPrs, draft: config.draftPrs, prBranch, ...(ticket ? { jiraKey: ticket.key } : {}), takenBranches: taken, fallbackTitle };
}

export function fixInputs(config: TackConfig, agent: AgentRow, pr: SessionPrRow): FixInputs {
  const items = listAgentPrFeedback(agent.id).filter(f => !f.handled_at);
  return {
    prHeadBranch: pr.head_branch!, prNumber: pr.number, prUrl: pr.url, autoPush: config.prWatch.autoPush, replies: config.prWatch.reply,
    commitSubject: prFixCommitSubject(items, pr), diffBase: agent.diff_base,
    baseDescription: readPrDescription(pr.session_id, agent.id, "base") || null,
    items: items.map(f => ({ id: f.id, sourceId: f.source_id, sourceKind: f.source_kind, inReplyTo: f.in_reply_to, author: f.author, isBot: f.author_is_bot === 1, url: f.url, original: readArtifact(f.body_ref) })),
  };
}

export function readPrReport(sessionId: string, agentId: string): PrReport | null {
  try {
    const parsed = JSON.parse(readArtifact(agentArtifactPath(sessionId, agentId, "pr_report")));
    return typeof parsed?.title === "string" && parsed.title.trim() ? { title: parsed.title, body: String(parsed.body ?? ""), ...(typeof parsed.slug === "string" ? { slug: parsed.slug } : {}) } : null;
  } catch { return null; }
}

export interface SpecInputs {
  agent: AgentRow;
  project: Project;
  model: Model;
  persona: ResolvedPersona;
  prompt: string;
  resume: boolean;
  fork: boolean;
  sessionRef: string;
  continuation: boolean;
  pricing: RunSpec["pricing"];
  contextInputs: RunSpec["contextInputs"];
  sandboxOverlay: RunSpec["sandboxOverlay"];
  pr?: PrInputs;
  fix?: FixInputs;
}

export function buildRunSpec(input: SpecInputs, prepared: RunSpec["worktree"]): Omit<RunSpec, "repoPath"> {
  const { agent } = input;
  return {
    sessionId: agent.session_id, agentId: agent.id, projectName: input.project.name, worktree: prepared,
    prompt: input.prompt, model: input.model, pricing: input.pricing, sessionRef: input.sessionRef, resume: input.resume, fork: input.fork, continuation: input.continuation,
    posture: input.persona.permissions, contextInputs: input.contextInputs, sandboxOverlay: input.sandboxOverlay,
    agents: agentSnapshots(agent.session_id),
    role: isReviewAgent(agent) ? "review" : isPrFixAgent(agent) ? "fixer" : "builder",
    ...(input.pr ? { pr: input.pr } : {}), ...(input.fix ? { fix: input.fix } : {}),
  };
}

/** Applies a coordination record a box run journaled to Tack's state, as the local coordination server would have. */
export function applyCoordRecord(sessionId: string, agentId: string, record: string, data: any): void {
  if (record === "review") setAgentReviewRef(agentId, writeAgentArtifact(sessionId, agentId, "review", JSON.stringify(data, null, 2)));
  else if (record === "pr_report") writeAgentArtifact(sessionId, agentId, "pr_report", JSON.stringify(data));
  else if (record === "pr_description") writePrDescription(sessionId, agentId, "proposed", String(data.body));
  else if (record === "amendment") {
    if (getAmendment(data.id)) return;
    const ref = writeAmendmentArtifact(sessionId, data.id, "proposal", data.proposal);
    createAmendment({ id: data.id, sessionId, proposedBy: agentId, proposalRef: ref });
    recordSessionEvent({ sessionId, source: "amendment", agentId, type: "message", summary: `amendment ${data.id} proposed: ${data.proposal}`, body: { id: data.id, proposal: data.proposal } });
  } else if (record === "pr_feedback") {
    const mine = new Map(listAgentPrFeedback(agentId).filter(f => f.handled_at === null).map(f => [f.source_id, f]));
    for (const item of data.items as Array<{ sourceId: string; decision: "fixed" | "declined" | "not_applicable" | "blocked"; reply: string }>) {
      const row = mine.get(item.sourceId);
      if (!row) continue;
      recordPrFeedbackDecision(row.id, item.decision, writePrFeedbackArtifact(sessionId, row.session_pr_id, row.source_id, "reply", item.reply));
      recordSessionEvent({
        sessionId, source: "pr_feedback", agentId, type: "message",
        summary: `${item.sourceId} ${item.decision}${item.reply.trim() ? `: ${item.reply}` : ""}`,
        body: { sourceId: item.sourceId, kind: row.source_kind, url: row.url, decision: item.decision, reply: item.reply },
      });
    }
  }
}

/** While the laptop is attached, keeps the box run's contract and sibling list fresh and returns amendment verdicts as they are decided. */
export function startInboxSync(input: { backend: RemoteBackend; sessionId: string; agentId: string; intervalMs?: number }): { track: (amendmentId: string) => void; stop: () => void } {
  const { backend, sessionId, agentId } = input;
  const pending = new Map<string, number>();
  let last = "";
  const tick = () => {
    const shared = latestSharedContext(sessionId);
    const body = shared ? readArtifact(shared.body_ref) : "";
    const agents = agentSnapshots(sessionId);
    const signature = JSON.stringify([shared?.version ?? 0, agents]);
    if (signature !== last) { last = signature; void backend.deliver({ type: "context", sessionId, agentId, sharedContext: body, agents }).catch(() => {}); }
    for (const [id, before] of pending) {
      const amendment = getAmendment(id);
      if (!amendment || amendment.status === "pending") continue;
      pending.delete(id);
      const latest = latestSharedContext(sessionId);
      const revised = latest && latest.version > before ? readArtifact(latest.body_ref) : "";
      void backend.deliver({ type: "amendment_verdict", sessionId, agentId, id, status: amendment.status, note: readArtifact(amendment.resolution_ref), revised }).catch(() => {});
    }
  };
  last = JSON.stringify([latestSharedContext(sessionId)?.version ?? 0, agentSnapshots(sessionId)]);
  const timer = setInterval(tick, input.intervalMs ?? 5000);
  timer.unref?.();
  return { track: id => { pending.set(id, latestSharedContext(sessionId)?.version ?? 0); }, stop: () => clearInterval(timer) };
}
