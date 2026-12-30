import React from "react";
import { isManualWorkspace, isMonitorAgent, isPrFixAgent, isReviewAgent, isScreenshotAgent } from "../../db";
import { Text } from "ink";
import type { AgentRow, PrCiStatus, PrReviewStatus, SessionJiraTicketRow, SessionPrRow } from "../../db";
import type { SessionServer } from "../../boot";
import type { View } from "./data";
import { agentArtifactPath } from "../../artifacts/store";
import { isTerminalAgentStatus } from "../follow";
import { wrapFooter } from "../wrap";

export { wrapFooter };

export function PrBadges({ pr, watch }: { pr: SessionPrRow; watch?: View["prWatch"][string] }) {
  const { glyph, color, label } = prStateDisplay(pr.state);
  const live = pr.state === "open" || pr.state === "draft";
  const ci = live ? prCiDisplay(pr.ci_status) : null;
  const review = live ? prReviewDisplay(pr.review_status) : null;
  return <>
    <Text color={color}>{glyph} {label}</Text>
    {ci ? <Text color={ci.color} dimColor={ci.dim}>{" CI "}{ci.glyph} {ci.label}</Text> : null}
    {review ? <Text color={review.color} dimColor={review.dim}>{" "}{review.glyph} {review.label}</Text> : null}
    {pr.linked_at ? <Text dimColor> linked</Text> : null}
    {prHasConflicts(pr) ? <Text color="red"> ⚠ conflicts</Text> : null}
    {watch && watch.openFeedback > 0 ? <Text color="yellow"> {watch.openFeedback} comment{watch.openFeedback === 1 ? "" : "s"}</Text> : null}
    {watch?.dependency ? <Text color="yellow"> ⏳ {watch.dependency} release</Text> : null}
    {watch?.fixing ? <Text color="cyan"> fixing…</Text> : null}
    {!pr.pr_fix_enabled ? <Text color="yellow"> auto-fix off</Text> : null}
  </>;
}

export const usd = (n: number) => `$${n.toFixed(4)}`;

/** Reserve one header row, the footer margin and one spare terminal row. */
export function dashboardBodyHeight(rows: number, columns: number, footer: readonly string[]): number {
  return Math.max(0, rows - 1 - 1 - footer.reduce((n, line) => n + wrapFooter(line, columns).length, 0) - 1);
}

export function wrapTitle(title: string, columns: number, maxLines = 3): string[] {
  const text = title.replace(/\s+/g, " ").trim();
  if (!text) return [];
  const width = Math.max(1, columns);
  const lines = wrapFooter(text, width);
  if (lines.length <= maxLines) return lines;
  let last = lines[maxLines - 1]!;
  while (last && Bun.stringWidth(`${last}…`) > width) last = [...last].slice(0, -1).join("");
  return [...lines.slice(0, maxLines - 1), `${last.trimEnd()}…`];
}

export const serverGlyph = (state: SessionServer["state"]) => ({ running: "●", booting: "◌", failed: "✖", down: "⚠", stopped: "○" })[state];
export const serverColor = (state: SessionServer["state"]) => ({ running: "green", booting: "cyan", failed: "red", down: "red", stopped: "gray" } as const)[state];

export function workingLabel(v: View): string {
  const started = v.supervisorWorking ? v.session.supervisor_turn_started_at : null;
  const agents = v.agentsWorking ? ` · ${v.agentsWorking} agent${v.agentsWorking === 1 ? "" : "s"}` : "";
  return `working${started ? ` ${turnElapsed(started)}` : ""}${agents}`;
}

/** Compact duration of the supervisor's current turn, refreshed by spinner ticks. */
export function turnElapsed(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const secs = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h${mins % 60}m`;
}

/** A coarse "N ago" from an ISO-UTC timestamp, for the live activity line. */
export function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.round(mins / 60)}h ago`;
}

/** First non-empty line of a string, truncated with an ellipsis. */
export function oneLine(s: string, max: number): string {
  const line = s.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function fixRunCount(a: AgentRow, v: Pick<View, "fixRuns">): number {
  return isPrFixAgent(a) && a.session_pr_id ? v.fixRuns[a.session_pr_id] ?? 0 : 0;
}

export function displayedAgentCost(a: AgentRow, v: Pick<View, "fixCosts">): number | null {
  if (isPrFixAgent(a) && a.session_pr_id) return v.fixCosts[a.session_pr_id] ?? null;
  return a.cost_source == null ? null : a.cost;
}

function routedCost(a: AgentRow, v: Pick<View, "agents">): boolean {
  if (!isPrFixAgent(a) || !a.session_pr_id) return a.cost_source === "routed";
  return v.agents.some(x => isPrFixAgent(x) && x.session_pr_id === a.session_pr_id && x.cost_source === "routed");
}

export function AgentCost({ agent, view }: { agent: AgentRow; view: Pick<View, "fixCosts" | "agents"> }) {
  const cost = displayedAgentCost(agent, view);
  if (cost == null) return null;
  return <Text color="green"> {usd(cost)}{routedCost(agent, view) ? <Text dimColor> (routed rates)</Text> : null}</Text>;
}

export function agentLabel(a: AgentRow, prs: SessionPrRow[]): string {
  if (isMonitorAgent(a)) return "monitor";
  if (isManualWorkspace(a)) {
    const pr = prs.find(p => p.id === a.session_pr_id);
    if (!pr) return "workspace · scratch";
    const branch = pr.head_branch ?? a.branch;
    return branch == null ? "workspace" : `workspace · ${branch}`;
  }
  if (isReviewAgent(a)) return `review:${a.persona ?? "?"}`;
  const pr = prs.find((p) => p.id === a.session_pr_id);
  if (isScreenshotAgent(a)) return `screenshot #${pr?.number ?? "?"}`;
  if (!isPrFixAgent(a)) return a.persona || "Agent";
  return `fixer #${pr?.number ?? "?"}`;
}

/** Glyph + color shared by both PR render sites (expanded row, collapsed roll-up)
 *  so a given state always reads the same way. */
export function prStateDisplay(state: string | null): { glyph: string; color: string; label: string } {
  if (state === "merged") return { glyph: "✔", color: "magenta", label: "merged" };
  if (state === "open") return { glyph: "●", color: "green", label: "open" };
  if (state === "draft") return { glyph: "◌", color: "gray", label: "draft" };
  if (state === "closed") return { glyph: "✖", color: "red", label: "closed" };
  return { glyph: "·", color: "gray", label: state ?? "" };
}

export interface PrBadgeDisplay { glyph: string; color: string; label: string; dim?: boolean }

export function prCiDisplay(status: PrCiStatus | null): PrBadgeDisplay | null {
  if (status === "passing") return { glyph: "✔", color: "green", label: "passing" };
  if (status === "failing") return { glyph: "✖", color: "red", label: "failing" };
  if (status === "pending") return { glyph: "◌", color: "yellow", label: "pending" };
  if (status === "none") return { glyph: "–", color: "gray", label: "none", dim: true };
  return null;
}

export function prReviewDisplay(status: PrReviewStatus | null): PrBadgeDisplay | null {
  if (status === "approved") return { glyph: "✔", color: "green", label: "approved" };
  if (status === "changes_requested") return { glyph: "✖", color: "red", label: "changes requested" };
  if (status === "review_required") return { glyph: "◌", color: "yellow", label: "review required" };
  if (status === "none") return { glyph: "–", color: "gray", label: "no reviews", dim: true };
  return null;
}

export function allPrsMerged(prs: readonly SessionPrRow[]): boolean {
  return prs.length > 0 && prs.every((pr) => pr.state === "merged");
}

export function sessionDot(v: Pick<View, "needsInput" | "unread" | "active" | "prs">): { glyph: "●" | "○"; color: string } {
  const color = v.needsInput ? "yellow" : allPrsMerged(v.prs) ? "magenta" : v.unread ? "blue" : v.active ? "green" : "gray";
  return { glyph: color === "gray" ? "○" : "●", color };
}

/** Real merge conflicts, per GitHub's mergeability (refreshed by the PR poll) — not
 *  predicted cross-agent file collisions, so the badge clears once the PR's conflicts
 *  are resolved. Only open/draft PRs count: a merged or closed PR's status is moot. */
export function prHasConflicts(pr: SessionPrRow): boolean {
  return pr.mergeable === "CONFLICTING" &&(pr.state === "open" || pr.state === "draft");
}

/** Compact per-session PR summary for the collapsed session line: all merged gets
 *  the confident magenta badge, a mix gets a neutral yellow fraction, and none
 *  merged yet is just a dim count — distinct from "gh not found" (see `ghMissing`). */
export function prRollup(prs: SessionPrRow[]): React.ReactElement {
  const merged = prs.filter((pr) => pr.state === "merged").length;
  const total = prs.length;
  if (allPrsMerged(prs)) return <Text color="magenta">✔ {merged} merged</Text>;
  if (merged > 0) return <Text color="yellow">{`${merged}/${total} merged`}</Text>;
  return <Text dimColor>{`${total} PR${total === 1 ? "" : "s"}`}</Text>;
}

/** Glyph + color for a ticket, keyed on Jira's stable status *category* rather than
 *  the per-project workflow name ("In Review", "QA", …), so every project's tickets
 *  read the same way: to do = gray ○, in progress = yellow ●, done = green ✔
 *  (green, not PR-merged magenta, so "ticket done" and "PR merged" stay distinct). */
export function ticketStatusDisplay(category: string | null): { glyph: string; color: string } {
  if (category === "done") return { glyph: "✔", color: "green" };
  if (category === "indeterminate") return { glyph: "●", color: "yellow" };
  if (category === "new") return { glyph: "○", color: "gray" };
  return { glyph: "·", color: "gray" };
}

/** Compact per-session ticket summary for the collapsed line, mirroring `prRollup`:
 *  all done is the green badge, some done a yellow fraction, none a dim count. */
export function ticketRollup(tickets: SessionJiraTicketRow[]): React.ReactElement {
  const done = tickets.filter((t) => t.status_category === "done").length;
  const total = tickets.length;
  if (done === total) return <Text color="green">✔ {done} done</Text>;
  if (done > 0) return <Text color="yellow">{`${done}/${total} done`}</Text>;
  return <Text dimColor>{`${total} ticket${total === 1 ? "" : "s"}`}</Text>;
}


/** Resolve the same view for the picker action and its output hint. */
export function agentViewTarget(a: AgentRow, exists: (path: string) => boolean):
  { kind: "follow" } | { kind: "page"; ref: string } | { kind: "none" } {
  if (isManualWorkspace(a)) return { kind: "none" };
  if (!isTerminalAgentStatus(a.status)) return { kind: "follow" };
  const refs = [a.output_ref, agentArtifactPath(a.session_id, a.id, "output"), agentArtifactPath(a.session_id, a.id, "transcript")];
  const ref = refs.find((path): path is string => !!path && exists(path));
  return ref ? { kind: "page", ref } : { kind: "none" };
}

export function placementBadge(agent: AgentRow, enabled: boolean): string {
  if (!enabled || !agent.placement) return "";
  return agent.placement === "remote" ? `@${agent.placement_host ?? "remote"}` : agent.placement_reason?.startsWith("fallback") ? "@local↩" : "@local";
}

export function placementCounts(agents: AgentRow[], enabled: boolean): string {
  if (!enabled) return "";
  const counts = new Map<string, number>();
  for (const a of agents) {
    if (a.status !== "running" || !a.placement) continue;
    const name = a.placement === "remote" ? a.placement_host ?? "remote" : "local";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => `${name} ${count}`).join(" · ");
}
