import React, { useEffect, useRef, useState } from "react";
import { useInput } from "ink";
import { listAllSessionJiraTickets, type JiraTicketWithSessionRow } from "../../db";
import { resolveTicketUrl } from "../../projects/jira";
import { openUrl } from "../open-url";
import { useSessionActions } from "./actions";
import type { ViewProps } from "./common";
import { useRows, useShared, useTerminalSize, useVisible } from "./hooks";
import {
  DEFAULT_TICKET_FILTER, TicketsPanel, filterTicketEntries, nextTicketStatusFilter, ticketCursorIndex, ticketEntries, ticketEntryId, ticketsSignature, type TicketFilter,
} from "./tickets-model";

export function TicketsView({ config, host, initialNotice, onBack }: ViewProps & { onBack: () => void }) {
  const size = useTerminalSize();
  const [state, update] = useShared();
  const visible = useVisible(host);
  const { rows, refresh } = useRows(config, state.showArchived ?? false, visible);
  const [sel, setSel] = useState<{ id: string | null; index: number }>({ id: null, index: 0 });
  const [filter, setFilter] = useState<TicketFilter>(DEFAULT_TICKET_FILTER);
  const [typing, setTyping] = useState(false);
  const [tickets, setTickets] = useState<JiraTicketWithSessionRow[]>(() => listAllSessionJiraTickets());
  const sigRef = useRef(ticketsSignature(tickets));
  const readTickets = () => {
    const next = listAllSessionJiraTickets();
    const sig = ticketsSignature(next);
    if (sig !== sigRef.current) {
      sigRef.current = sig;
      setTickets(next);
    }
  };
  useEffect(() => {
    if (!visible) return;
    readTickets();
    const timer = setInterval(readTickets, 1000);
    return () => clearInterval(timer);
  }, [visible]);
  const actions = useSessionActions({ view: "tickets", config, host, rows, refresh: () => { refresh(); readTickets(); }, selected: undefined, state, update, height: size.rows, visible, initialNotice });
  const entries = filterTicketEntries(ticketEntries(tickets, rows), filter);

  useInput((input, key) => {
    if (key.ctrl && input === "c") return;
    if (typing) {
      if (key.escape) {
        setFilter((f) => ({ ...f, text: "" }));
        return setTyping(false);
      }
      if (key.return) return setTyping(false);
      if (key.backspace || key.delete) return setFilter((f) => ({ ...f, text: f.text.slice(0, -1) }));
      const text = key.ctrl || key.meta ? "" : input.replace(/[\u0000-\u001f\u007f]/g, "");
      if (text) setFilter((f) => ({ ...f, text: f.text + text }));
      return;
    }
    const index = ticketCursorIndex(entries, sel);
    const entry = entries[index];
    const move = (next: number) => {
      const target = entries[Math.max(0, Math.min(next, entries.length - 1))];
      if (target) setSel({ id: ticketEntryId(target), index: Math.max(0, Math.min(next, entries.length - 1)) });
    };
    if (input === "q" || key.escape) return onBack();
    if (key.downArrow || input === "j") return move(index + 1);
    if (key.upArrow || input === "k") return move(index - 1);
    if (input === "/") return setTyping(true);
    if (input === "f") return setFilter((f) => ({ ...f, status: nextTicketStatusFilter(f.status) }));
    if (input === "a") return setFilter((f) => ({ ...f, hideArchived: !f.hideArchived }));
    if (input === "P") {
      if (!config) return actions.setGlobal("error", "config is unavailable");
      if (entries.length === 0) return actions.setGlobal("info", "no tickets match the filters — nothing to poll");
      return void actions.pollJira(config, [...new Set(entries.map((e) => e.session.id))]);
    }
    if (!entry) return;
    if (key.return || input === "o") {
      const url = resolveTicketUrl(config, entry.ticket);
      if (!url) return actions.setGlobal("error", `can't open ${entry.ticket.key}: no Jira site is configured — add a \`jira\` block (siteUrl) to your Tack config`);
      openUrl(url);
      return actions.setGlobal("ok", `opened ${entry.ticket.key} in browser`);
    }
    if (input === "g") {
      update({ sessionId: entry.session.id, ...(entry.session.status === "archived" ? { showArchived: true } : {}) });
      onBack();
      host.focusView("sessions");
    }
  });

  return (
    <TicketsPanel
      entries={entries}
      total={tickets.length}
      filter={filter}
      typing={typing}
      cursor={ticketCursorIndex(entries, sel)}
      status={actions.globalStatus ?? (state.jiraUnavailable ? { kind: "error", text: "jira unavailable — ticket status not updating", at: 0 } : null)}
      frame={actions.frame}
      size={size}
    />
  );
}
