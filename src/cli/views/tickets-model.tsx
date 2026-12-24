import React from "react";
import { Box, Text } from "ink";
import type { TackConfig } from "../../config/schema";
import type { JiraTicketWithSessionRow, SessionJiraTicketRow, SessionRow } from "../../db";
import type { JiraRefreshResult } from "../../projects/jira";
import type { RowStatus } from "../dashboard-status";
import type { View } from "./data";
import { Pane, StatusLine } from "./components";
import { dashboardBodyHeight, oneLine, ticketStatusDisplay, wrapFooter } from "./format";
import { windowSessionLines } from "./session-rows";

/** One (session, ticket) pair in the cross-session tickets view. A key linked to
 * several sessions gets one entry per session, since each is separate work.
 * `session` comes from the history query, so every entry has it; `view` is the
 * live dashboard row, present only while that session is on the main list. */
export interface TicketEntry {
  ticket: SessionJiraTicketRow;
  session: { id: string; title: string | null; status: SessionRow["status"]; created_at: string };
  view?: View;
}

/** Stable identity for a tickets-view entry across snapshots. */
export function ticketEntryId(e: TicketEntry): string {
  return `${e.session.id}:${e.ticket.id}`;
}

/** Content fingerprint of the ticket history, so the 1s read only re-renders on a
 * visible change (a link, a status refresh, a session archived or retitled). */
export function ticketsSignature(tickets: readonly JiraTicketWithSessionRow[]): string {
  return tickets
    .map((t) => `${t.id}/${t.session_status}/${t.session_title ?? ""}/${t.status ?? ""}/${t.status_category ?? ""}/${t.title ?? ""}/${t.url ?? ""}`)
    .join("|");
}

/** Open work first — in progress before to do — then done. */
export function ticketSortWeight(category: string | null): number {
  if (category === "indeterminate") return 0;
  if (category === "done") return 2;
  return 1;
}

/** Every ticket in the history as a view entry, open work first and, inside each
 * status group, the newest link first. Sessions on screen get their live `View`
 * (for the needs-input/working/live badge); the rest render from the joined row. */
export function ticketEntries(tickets: readonly JiraTicketWithSessionRow[], rows: readonly View[]): TicketEntry[] {
  const views = new Map(rows.map((v) => [v.session.id, v]));
  return tickets
    .map(({ session_title, session_status, session_created_at, ...ticket }) => ({
      ticket,
      session: { id: ticket.session_id, title: session_title, status: session_status, created_at: session_created_at },
      view: views.get(ticket.session_id),
    }))
    .sort(
      (a, b) =>
        ticketSortWeight(a.ticket.status_category) - ticketSortWeight(b.ticket.status_category) ||
        b.ticket.created_at.localeCompare(a.ticket.created_at),
    );
}

/** The `f` cycle, in order. Buckets use Jira's stable status category, like the
 * glyphs: `indeterminate` = in progress, `new`/unknown = to do, `done` = done. */
export const TICKET_STATUS_FILTERS = ["all", "open", "in_progress", "todo", "done"] as const;
export type TicketStatusFilter = (typeof TICKET_STATUS_FILTERS)[number];

export interface TicketFilter {
  status: TicketStatusFilter;
  /** `a`: drop tickets whose session is archived (shown by default). */
  hideArchived: boolean;
  /** `/`: case-insensitive substring over ticket key/title and session id/title. */
  text: string;
}

export const DEFAULT_TICKET_FILTER: TicketFilter = { status: "all", hideArchived: false, text: "" };

export function nextTicketStatusFilter(current: TicketStatusFilter): TicketStatusFilter {
  return TICKET_STATUS_FILTERS[(TICKET_STATUS_FILTERS.indexOf(current) + 1) % TICKET_STATUS_FILTERS.length]!;
}

export function matchesTicketStatus(category: string | null, status: TicketStatusFilter): boolean {
  switch (status) {
    case "all": return true;
    case "open": return category !== "done";
    case "in_progress": return category === "indeterminate";
    case "todo": return category !== "done" && category !== "indeterminate";
    case "done": return category === "done";
  }
}

/** Narrow entries by the view's filters, keeping their order. */
export function filterTicketEntries(entries: readonly TicketEntry[], filter: TicketFilter): TicketEntry[] {
  const needle = filter.text.trim().toLowerCase();
  return entries.filter((e) => {
    if (!matchesTicketStatus(e.ticket.status_category, filter.status)) return false;
    if (filter.hideArchived && e.session.status === "archived") return false;
    if (!needle) return true;
    return [e.ticket.key, e.ticket.title, e.session.id, e.session.title].some((field) => field?.toLowerCase().includes(needle));
  });
}

export const TICKET_STATUS_LABELS: Record<TicketStatusFilter, string> = {
  all: "all", open: "open", in_progress: "in progress", todo: "to do", done: "done",
};

/** The active filters for the header, e.g. `status: open · archived hidden · "X"`; empty when none. */
export function describeTicketFilters(filter: TicketFilter): string {
  const parts: string[] = [];
  if (filter.status !== "all") parts.push(`status: ${TICKET_STATUS_LABELS[filter.status]}`);
  if (filter.hideArchived) parts.push("archived hidden");
  if (filter.text.trim()) parts.push(JSON.stringify(filter.text.trim()));
  return parts.join(" · ");
}

/** The pinned entry when it still exists, else the remembered index clamped. */
export function ticketCursorIndex(entries: readonly TicketEntry[], sel: { id: string | null; index: number }): number {
  const pinned = sel.id ? entries.findIndex((e) => ticketEntryId(e) === sel.id) : -1;
  return pinned >= 0 ? pinned : Math.max(0, Math.min(sel.index, entries.length - 1));
}

/** The status text for an on-demand Jira poll. A missing `jira` block reads as "not
 * configured" rather than "unavailable", which would send the human hunting for
 * an auth problem that doesn't exist. Skips list a few keys, then a count. */
export function describeJiraPoll(config: TackConfig, res: JiraRefreshResult): string {
  if (res.unavailable) {
    return config.jira
      ? "Jira unavailable — check the jira config / Atlassian MCP auth"
      : "Jira isn't configured — add a `jira` block to your Tack config";
  }
  const skippedKeys = new Set(res.skipped.map((s) => s.key));
  const refreshed = new Set(res.tickets.map((t) => t.key).filter((k) => !skippedKeys.has(k))).size;
  let text = `Jira: refreshed ${refreshed} ticket(s)`;
  if (res.skipped.length > 0) {
    const shown = res.skipped.slice(0, 3).map((s) => `${s.key}: ${s.reason}`);
    const more = res.skipped.length - shown.length;
    text += ` · ${res.skipped.length} skipped (${shown.join(", ")}${more > 0 ? `, +${more} more` : ""})`;
  }
  return text;
}

/** Compact session state for a tickets-view row, in the main list's colors. */
export function sessionBadge(v: View): React.ReactElement {
  if (v.needsInput) return <Text color="yellow">◆ needs input</Text>;
  if (v.unread) return <Text color="blue">✦ unread</Text>;
  if (v.working) return <Text color="cyan">working</Text>;
  if (v.live) return <Text color="green">● live</Text>;
  if (v.active) return <Text color="green">● agents running</Text>;
  return <Text color="gray">○ <Text dimColor>{v.session.status}</Text></Text>;
}

/** A tickets-view row's session state: the live badge while the session is on the
 * main list, else a static one from its stored status. An archived session that is
 * still live (or waiting on you) keeps a dim `archived` marker beside its badge. */
export function ticketSessionBadge(e: TicketEntry): React.ReactElement {
  const marker = e.session.status === "archived" ? "archived" : e.session.status === "on_hold" ? "on hold" : null;
  if (e.view && (e.view.needsInput || e.view.unread || e.view.working || e.view.active)) {
    return <Text>{sessionBadge(e.view)}{marker ? <Text dimColor> {marker}</Text> : null}</Text>;
  }
  return <Text color="gray">○ <Text dimColor>{e.session.status === "on_hold" ? "on hold" : e.session.status}</Text></Text>;
}

export const TICKETS_HINT = "j/k move · enter/o open ticket · g go to session · f status · a archived · / search · P poll Jira · esc/q back";
export const TICKETS_TYPING_HINT = "type to filter · enter keep · esc clear";

/** Every Jira ticket linked to any existing session — archived ones included, and
 * independent of the main list's `z` — one row per (session, ticket), narrowed by
 * the view's own filters. Rows truncate to one line each and window around the
 * cursor inside the same body budget as the main list, so the panel fits the terminal. */
export function TicketsPanel({ entries, total, filter, typing, cursor, status, frame, size }: {
  entries: TicketEntry[]; total: number; filter: TicketFilter; typing: boolean; cursor: number;
  status: RowStatus | null; frame: number; size: { columns: number; rows: number };
}) {
  const sessions = new Set(entries.map((e) => e.session.id)).size;
  const done = entries.filter((e) => e.ticket.status_category === "done").length;
  const filters = describeTicketFilters(filter);
  const footer = [typing ? `/${filter.text}▏  ${TICKETS_TYPING_HINT}` : TICKETS_HINT];
  const budget = Math.max(0, dashboardBodyHeight(size.rows, size.columns, footer) - (status ? 1 : 0) - 2);
  const window = windowSessionLines(entries.map(() => 1), cursor, budget);
  return (
    <Box flexDirection="column" maxHeight={Math.max(0, size.rows - 1)} overflowY="hidden">
      <Pane focused flexShrink={0}>
        <Text bold wrap="truncate">
          Jira tickets · {entries.length} of {total} · {sessions} session{sessions === 1 ? "" : "s"}
          {" · "}<Text color={done > 0 ? "green" : undefined} dimColor={done === 0}>{done} done</Text>
          {filters ? <Text color="cyan">{" · "}{filters}</Text> : null}
        </Text>
        {status ? <StatusLine status={status} frame={frame} /> : null}
        <Box flexDirection="column" height={budget} flexShrink={0} overflowY="hidden">
          {total === 0 && <Text dimColor wrap="truncate">No Jira tickets linked to any session.</Text>}
          {total > 0 && entries.length === 0 && <Text dimColor wrap="truncate">No tickets match the filters.</Text>}
          {window.above > 0 && <Text dimColor wrap="truncate">↑ {window.above} more</Text>}
          {entries.slice(window.start, window.end).map((e, offset) => {
            const i = window.start + offset;
            const { glyph, color } = ticketStatusDisplay(e.ticket.status_category);
            return (
              <Text key={ticketEntryId(e)} wrap="truncate">
                <Text color={i === cursor ? "cyan" : undefined}>{i === cursor ? "❯ " : "  "}</Text>
                <Text bold>{e.ticket.key}</Text>{" "}
                <Text color={color}>{glyph} {e.ticket.status ?? "?"}</Text>
                {e.ticket.title ? <Text dimColor>{"  "}{oneLine(e.ticket.title, 60)}</Text> : null}
                {"  "}<Text>{e.session.id}</Text>{" "}
                {ticketSessionBadge(e)}
                {e.session.title ? <Text dimColor>{"  "}{oneLine(e.session.title, 40)}</Text> : null}
              </Text>
            );
          })}
          {window.below > 0 && <Text dimColor wrap="truncate">↓ {window.below} more</Text>}
        </Box>
      </Pane>
      <Box marginTop={1} flexDirection="column" flexShrink={0}>
        {footer.flatMap((line) => wrapFooter(line, size.columns)).map((line, i) => <Text key={i} wrap="truncate" dimColor>{line}</Text>)}
      </Box>
    </Box>
  );
}

