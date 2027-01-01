import { cleanCapture } from "../session/inbox";
import { isScreenshotAgent } from "../db";
import React from "react";
import { Box, Text } from "ink";
import { selectAgentsToRevive } from "../session/restart";
import { SCREENSHOT_WAITING_FOR_ATTACH } from "../screenshot/activity";
import { readArtifact } from "../artifacts/store";
import { SUPERVISOR_FLAG_TARGET, type AgentRow, type AwaitingDetail, type RunFlagRow, type SessionPrRow, type SessionRow } from "../db/repositories";

export type Layout = "board" | "split" | "inbox" | "list" | "insights";
export function nextLayout(layout: Layout): Layout {
  return ({ inbox: "board", board: "split", split: "list", list: "insights", insights: "inbox" } as const)[layout];
}
export function screenshotAwaitingAttach(agent: AgentRow): boolean {
  return isScreenshotAgent(agent) && (agent.status === "pending" || agent.status === "running") && agent.activity === SCREENSHOT_WAITING_FOR_ATTACH;
}
export function waitingScreenshot(row: { agents?: AgentRow[]; prs?: SessionPrRow[] }): { agentId: string; prNumber: number | null } | undefined {
  const agent = (row.agents ?? []).filter(screenshotAwaitingAttach).sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
  return agent ? { agentId: agent.id, prNumber: row.prs?.find(pr => pr.id === agent.session_pr_id)?.number ?? null } : undefined;
}
export function flagInboxMessage(flag: RunFlagRow): string {
  const target = flag.agent_id === SUPERVISOR_FLAG_TARGET ? "the supervisor" : flag.agent_id;
  const excerpt = readArtifact(flag.excerpt_ref).trim();
  return `Monitor flagged ${target} (${flag.severity}): ${flag.reason}${excerpt ? `\n\nRecent events:\n${excerpt}` : ""}`;
}

/** Each pending monitor flag is its own item, independent of the session's
 * awaiting slot, so a plan or question never hides it. */
function flagItems<T extends { session: SessionRow; flags?: RunFlagRow[] }>(row: T): Array<T & { flag: RunFlagRow }> {
  if (row.session.status === "archived") return [];
  return (row.flags ?? []).filter(flag => flag.status === "pending").map(flag => ({
    ...row, flag,
    session: { ...row.session, awaiting_input_at: flag.created_at, awaiting_reason: "flag", awaiting_detail: JSON.stringify({ kind: "flag", flagId: flag.id, agentId: flag.agent_id, message: flagInboxMessage(flag) }), awaiting_summary: null },
  }));
}

export function inboxKey(item: { session: Pick<SessionRow, "id">; flag?: Pick<RunFlagRow, "id"> }): string {
  return item.flag ? `flag:${item.flag.id}` : item.session.id;
}

export function inboxItems<T extends { session: SessionRow; agents?: AgentRow[]; prs?: SessionPrRow[]; flags?: RunFlagRow[] }>(rows: T[], now = Date.now()): Array<T & { flag?: RunFlagRow }> {
  return rows.flatMap((row): Array<T & { flag?: RunFlagRow }> => [...sessionItems(row, now), ...flagItems(row)])
    .sort((a, b) => a.session.awaiting_input_at!.localeCompare(b.session.awaiting_input_at!));
}

function sessionItems<T extends { session: SessionRow; agents?: AgentRow[]; prs?: SessionPrRow[] }>(row: T, now: number): T[] {
  const session = row.session;
  if (session.status === "archived" || session.status === "on_hold") return [];
  if (session.awaiting_input_at) return [row];
  const screenshots = (row.agents ?? []).filter(screenshotAwaitingAttach).sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (screenshots.length) {
    const target = waitingScreenshot(row)!;
    const message = screenshots.map(agent => {
      const number = row.prs?.find(pr => pr.id === agent.session_pr_id)?.number;
      return `Verification session for PR #${number ?? "?"} is waiting for you to attach (${agent.id}).`;
    }).join("\n");
    return [{ ...row, session: { ...session, awaiting_input_at: screenshots[0]!.created_at, awaiting_reason: "screenshot", awaiting_detail: JSON.stringify({ kind: "screenshot", ...target, message }), awaiting_summary: null } }];
  }
  const agents = selectAgentsToRevive(row.agents ?? []).filter(agent => agent.status === "failed" || now - Date.parse(agent.updated_at) >= 60000);
  if (!agents.length) return [];
  const time = agents.map(agent => agent.finished_at ?? agent.updated_at).sort()[0]!;
  const message = `Agents stopped by a lost connection:\n${agents.map(agent => `${agent.id}: ${agent.error?.split("\n")[0] || "runner stopped"}`).join("\n")}`;
  return [{ ...row, session: { ...session, awaiting_input_at: time, awaiting_reason: "error", awaiting_detail: JSON.stringify({ kind: "error", message }), awaiting_summary: null } }];
}
export function inboxDetail(session: SessionRow): AwaitingDetail | null {
  try { return session.awaiting_detail ? JSON.parse(session.awaiting_detail) : null; } catch { return null; }
}

const REASON_LABELS: Record<string, string> = { plan: "plan approval", question: "question", permission: "permission", error: "error", screenshot: "screenshot", flag: "monitor flag" };
export function inboxReasonLabel(reason: string | null): string {
  return reason ? REASON_LABELS[reason] ?? reason : "input";
}

export function inboxHint(reason: string | null, detail: AwaitingDetail | null, expanded = false, screenshot?: { prNumber: number | null }): string {
  const toggle = `space ${expanded ? "collapse" : "expand"}`;
  if (reason === "screenshot" || detail?.kind === "screenshot") return `enter/a attach · ${toggle}`;
  if (detail?.kind === "flag") return detail.agentId === SUPERVISOR_FLAG_TARGET ? `d dismiss · f send to supervisor · ${toggle} · o open` : `y approve · x stop · f send to supervisor · ${toggle} · o open`;
  const suffix = screenshot ? ` · a screenshot #${screenshot.prNumber ?? "?"}` : "";
  return inboxPromptHint(reason, detail, expanded, toggle) + suffix;
}
function inboxPromptHint(reason: string | null, detail: AwaitingDetail | null, expanded: boolean, toggle: string): string {
  if (reason === "error" || detail?.kind === "error") return `r restart · ${toggle} · o open`;
  if (reason === "plan" || detail?.kind === "plan") return `y approve · n feedback · ${expanded ? "ctrl-d/u scroll · " : ""}${toggle} · o open`;
  if (detail?.kind === "text") return `r reply · ${toggle} · o open`;
  if (detail?.kind === "ask") {
    const only = detail.questions.length === 1 ? detail.questions[0]! : null;
    return only && !only.multiSelect && only.options.length > 0 ? `1–${Math.min(9, only.options.length)} answer · ${toggle} · o open` : `${toggle} · o open to answer`;
  }
  if (reason === "permission" || detail?.kind === "permission") return `1–3 choose · ${toggle} · o open`;
  return `${toggle} · o open`;
}

export function wrapText(text: string, columns: number): string[] {
  const width = Math.max(1, columns);
  return text.split("\n").flatMap(part => {
    const lines: string[] = [];
    let current = "";
    for (const word of part.trimEnd().split(/ +/)) {
      const joined = current ? `${current} ${word}` : word;
      if (Bun.stringWidth(joined) <= width) { current = joined; continue; }
      if (current) lines.push(current);
      current = "";
      for (const char of word) {
        if (current && Bun.stringWidth(current + char) > width) { lines.push(current); current = ""; }
        current += char;
      }
    }
    lines.push(current);
    return lines;
  });
}

export function truncateText(text: string, columns: number): string {
  if (Bun.stringWidth(text) <= columns) return text;
  if (columns < 1) return "";
  let kept = "";
  for (const char of text) {
    if (Bun.stringWidth(kept + char) > columns - 1) break;
    kept += char;
  }
  return `${kept}…`;
}

export function wrapTextCapped(text: string, columns: number, maxLines: number): string[] {
  const lines = wrapText(text, columns);
  const max = Math.max(1, maxLines);
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max - 1), truncateText(`${lines[max - 1]}…`, Math.max(1, columns))];
}

const BODY_INDENT = "  ";

function bodyText(detail: AwaitingDetail | null): string {
  if (detail?.kind === "plan") return detail.summary;
  if (detail?.kind === "text" || detail?.kind === "permission" || detail?.kind === "error" || detail?.kind === "screenshot" || detail?.kind === "flag") return detail.message;
  if (detail?.kind === "ask") return detail.questions.map(q => `${q.question}\n${q.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`).join("\n")}`).join("\n");
  return "";
}

export function inboxBody(detail: AwaitingDetail | null, capture: string, columns: number, rows: number, scroll: number): string[] {
  const text = !detail || detail.kind === "permission" ? [bodyText(detail), detail?.kind === "permission" && detail.tool ? `${detail.tool}: ${detail.input ?? ""}` : "", cleanCapture(capture)].filter(Boolean).join("\n") : bodyText(detail);
  const lines = wrapText(text.replace(/\s+$/, ""), columns - BODY_INDENT.length);
  const budget = Math.max(1, rows);
  if (detail?.kind === "text") return lines.slice(-budget);
  if (detail?.kind === "plan") return lines.slice(Math.min(scroll, Math.max(0, lines.length - 1))).slice(0, budget);
  return lines.slice(0, budget);
}

export function inboxPreview(detail: AwaitingDetail | null, capture: string, columns: number, summary?: string | null): string[] {
  if (summary) {
    const lines = wrapText(summary, columns - BODY_INDENT.length).slice(0, 3);
    if (detail?.kind === "ask") {
      const options = detail.questions.flatMap(q => q.options.map((option, i) => `${i + 1}. ${option.label}`));
      lines.push(...options.flatMap(option => wrapText(option, columns - BODY_INDENT.length)));
    }
    return lines.slice(0, 5);
  }
  if (!detail && !capture) return [];
  return inboxBody(detail, capture, columns, 5, 0);
}

export function inboxItemRows(preview: string[], selected: boolean, status: string, typing: string | null): number {
  return 3 + preview.length + (selected ? 1 + (status ? 1 : 0) + (typing !== null ? 1 : 0) : 0);
}

export function inboxWindowStart(rowCounts: number[], selectedIndex: number, height: number): number {
  if (selectedIndex < 0) return 0;
  for (let start = 0; start <= selectedIndex; start++) {
    const rows = rowCounts.slice(start, selectedIndex + 1).reduce((a, b) => a + b, 0);
    if (rows + (start > 0 ? 1 : 0) + (selectedIndex < rowCounts.length - 1 ? 1 : 0) <= height) return start;
  }
  return selectedIndex;
}

export function inboxBorderColor(selected: boolean, answered: boolean): "green" | "cyan" | "gray" {
  return answered ? "green" : selected ? "cyan" : "gray";
}

export type InboxAnswered = ReadonlyMap<string, { awaitingAt: string; at: number }>;
type AwaitingSession = Pick<SessionRow, "id" | "awaiting_input_at">;
export function inboxAnsweredAt(answered: InboxAnswered, session: AwaitingSession): number | null {
  const entry = answered.get(session.id);
  return entry && session.awaiting_input_at && entry.awaitingAt === session.awaiting_input_at ? entry.at : null;
}
export function inboxAnsweredIds(answered: InboxAnswered, sessions: AwaitingSession[]): Set<string> {
  return new Set(sessions.filter(session => inboxAnsweredAt(answered, session) !== null).map(session => session.id));
}
export function pruneInboxAnswered(answered: InboxAnswered, sessions: AwaitingSession[]): InboxAnswered {
  const live = inboxAnsweredIds(answered, sessions);
  return live.size === answered.size ? answered : new Map([...answered].filter(([id]) => live.has(id)));
}

const NO_ANSWERED: ReadonlySet<string> = new Set();

export function Inbox({ items, keys, selectedId, width, height, capture, scroll, status, typing, expanded = false, answeredIds = NO_ANSWERED, screenshot }: { items: SessionRow[]; keys?: string[]; selectedId: string | null; width: number; height: number; capture: string; scroll: number; status: string; typing: string | null; expanded?: boolean; answeredIds?: ReadonlySet<string>; screenshot?: { prNumber: number | null } }) {
  const inner = Math.max(1, width - 2);
  const keyOf = (session: SessionRow, i: number) => keys?.[i] ?? session.id;
  const selectedIndex = items.findIndex((session, i) => keyOf(session, i) === selectedId);
  const details = items.map(inboxDetail);
  const previews = items.map((session, i) => expanded && i !== selectedIndex ? [] : inboxPreview(details[i]!, i === selectedIndex ? capture : "", inner, session.awaiting_summary));
  const counts = previews.map((preview, i) => inboxItemRows(preview, i === selectedIndex, status, typing));
  if (expanded && selectedIndex >= 0) counts[selectedIndex] = inboxItemRows([], true, status, typing) + 1;
  const start = inboxWindowStart(counts, selectedIndex, height);
  let end = start;
  let used = start > 0 ? 1 : 0;
  while (end < items.length) {
    const reserve = end < items.length - 1 ? 1 : 0;
    if (used + counts[end]! + reserve > height && end !== selectedIndex) break;
    used += counts[end]!;
    end++;
  }
  const markers = (start > 0 ? 1 : 0) + (end < items.length ? 1 : 0);
  const others = counts.slice(start, end).reduce((sum, count, offset) => start + offset === selectedIndex ? sum : sum + count, 0);
  const bodyRows = Math.max(1, height - markers - others - inboxItemRows([], true, status, typing));
  return <Box width={width} height={height} flexDirection="column" overflowY="hidden">
    {items.length === 0 && <Text dimColor>No prompts awaiting input.</Text>}
    {start > 0 && <Text dimColor>↑ {start} more</Text>}
    {items.slice(start, end).map((session, offset) => {
      const i = start + offset;
      const selected = i === selectedIndex;
      const detail = details[i]!;
      const age = Math.max(0, Math.floor((Date.now() - Date.parse(session.awaiting_input_at!)) / 60000));
      const header = ` · ${age}m · ${session.id}${session.title ? ` ${session.title}` : ""}`;
      const lines = selected && expanded ? inboxBody(detail, capture, inner, bodyRows, scroll)
        : selected && previews[i]!.length > bodyRows ? (session.awaiting_summary ? previews[i]!.slice(0, bodyRows) : inboxBody(detail, capture, inner, bodyRows, 0))
        : previews[i]!;
      const borderColor = inboxBorderColor(selected, answeredIds.has(keyOf(session, i)));
      return <Box key={keyOf(session, i)} flexDirection="column" flexShrink={0} borderStyle="round" borderColor={borderColor} borderDimColor={borderColor === "gray"}>
        <Text color={selected ? "cyan" : undefined} wrap="truncate">{selected ? "›" : " "} <Text color={session.awaiting_reason === "error" || session.awaiting_reason === "flag" ? "red" : session.awaiting_reason === "screenshot" ? "cyan" : undefined}>{inboxReasonLabel(session.awaiting_reason)}</Text>{header}</Text>
        {lines.map((line, j) => <Text key={j} wrap="truncate">{BODY_INDENT}{line}</Text>)}
        {selected && <>
          <Text dimColor wrap="truncate">{BODY_INDENT}{inboxHint(session.awaiting_reason, detail, expanded, screenshot)}</Text>
          {status && <Text color="yellow" wrap="truncate">{status}</Text>}
          {typing !== null && <Text wrap="truncate-start">{typing}▏</Text>}
        </>}
      </Box>;
    })}
    {end < items.length && <Text dimColor>↓ {items.length - end} more</Text>}
  </Box>;
}
