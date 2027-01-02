import React, { useEffect, useState } from "react";
import { isManualWorkspace } from "../../db";
import { Box, Text, useInput } from "ink";
import { getSession, listRemoteHosts } from "../../db";
import { HOLD_HINT, KEY_HINT, focusHint } from "../dashboard-focus";
import { useSessionActions } from "./actions";
import { Footer, footerHeight, handleGlobalKey, handleNavigation, type ViewProps } from "./common";
import { StatusLine } from "./components";
import { prHasConflicts, prStateDisplay, usd, wrapTitle, relativeTime, oneLine, placementCounts } from "./format";
import { layoutOf, useKeyBar, useRows, useShared, useTerminalSize, useVisible } from "./hooks";
import { TITLE_INDENT, sessionRowLines, windowSessionLines } from "./session-rows";
import type { View } from "./data";
import { TicketsView } from "./tickets";
import { TodosView } from "./todos-view";

export function SessionsView({ config, host, initialNotice, tile = "sessions" }: ViewProps & { tile?: "sessions" | "hold" }) {
  const size = useTerminalSize();
  const [state, update] = useShared();
  const visible = useVisible(host);
  const [, setHealthTick] = useState(0);
  const hasHosts = (config?.hosts?.length ?? 0) > 0;
  useEffect(() => {
    if (!hasHosts || !visible) return;
    const timer = setInterval(() => setHealthTick(n => n + 1), 1000);
    return () => clearInterval(timer);
  }, [hasHosts, visible]);
  const showArchived = state.showArchived ?? false;
  const range = state.range ?? "30d";
  const { rows, refresh } = useRows(config, showArchived, visible);
  const { layout, wide, effective } = layoutOf(state, size.columns);
  const board = effective === "board";
  const onHold = (v: View) => v.session.status === "on_hold";
  const list = tile === "hold" ? rows.filter(onHold) : board ? rows.filter((v) => !onHold(v)) : rows;
  const found = list.findIndex((r) => r.session.id === state.sessionId);
  const cursor = Math.max(0, found);
  const selected = list[cursor] as View | undefined;
  const active = found >= 0 || !board ? selected : undefined;
  const select = (id: string) => update({ sessionId: id });
  const stored = state.sessionId && !rows.some((r) => r.session.id === state.sessionId) ? getSession(state.sessionId) : undefined;
  const orphaned = !rows.some((r) => r.session.id === state.sessionId) && (!stored || stored.status === "archived" && !showArchived);
  useEffect(() => { if (tile === "sessions" && selected && orphaned) select(selected.session.id); }, [orphaned, selected?.session.id]);
  const [inline, setInline] = useState<"tickets" | "todos" | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [scroll, setScroll] = useState(0);
  useEffect(() => { setExpandedId(null); setScroll(0); }, [selected?.session.id, layout]);
  const open = (view: "tickets" | "todos") => { if (!host.openWindow(view)) setInline(view); };
  const actions = useSessionActions({ view: tile, config, host, rows, refresh, selected, state, update, height: size.rows, visible, initialNotice });
  actions.setOpenTickets(() => open("tickets"));
  const sessionKeys = KEY_HINT;
  useKeyBar(host, tile === "hold" ? HOLD_HINT : sessionKeys);

  useInput((input, key) => {
    if (key.ctrl && input === "c") return host.quit();
    if (inline) return;
    if (actions.handleModalKey(input, key)) return;
    if (handleNavigation(input, key, { host, config, open })) return;
    if (handleGlobalKey(input, { state, columns: size.columns, update, host, openTicketMenu: () => actions.setTicketPick({ cursor: 0 }) })) return;
    const pin = () => { if (selected && found < 0) select(selected.session.id); };
    if (key.downArrow || input === "j" || key.upArrow || input === "k") {
      const step = key.downArrow || input === "j" ? 1 : -1;
      const next = found < 0 ? selected : list[Math.max(0, Math.min(list.length - 1, cursor + step))];
      if (next) select(next.session.id);
    } else if (input === "z") {
      update({ showArchived: !showArchived });
    } else if (input === "c") {
      actions.runSessionAction(selected, "c");
    } else if (input === "O") {
      host.handoff({ kind: "ops" });
    } else if (input === "S") {
      if (!selected) return actions.setGlobal("info", "no session selected · c to create one");
      pin();
      actions.setSessionPick({ sessionId: selected.session.id, cursor: 0 });
    } else if (!selected) {
      return;
    } else if (input === " ") {
      pin();
      setExpandedId((v) => v === selected.session.id ? null : selected.session.id); setScroll(0);
    } else if (key.ctrl && (input === "d" || input === "u")) {
      if (expandedId === selected.session.id) setScroll((v) => Math.max(0, v + (input === "d" ? 5 : -5)));
    } else if (input === "o" || key.return) {
      pin();
      host.handoff({ kind: "resume", id: selected.session.id });
    } else if (input === "T") {
      pin();
      actions.openWorktreesPick(selected.session.id);
    } else if (input === "p") {
      pin();
      if (selected.prs.length === 0) return actions.setRowStatus(selected.session.id, "info", "no PRs yet");
      const only = selected.prs.length === 1 ? selected.prs[0]! : null;
      actions.setPrPick({ sessionId: selected.session.id, step: only ? "action" : "target", target: only ? only.id : "all", cursor: 0 });
    } else if (input === "h" || input === "a" || input === "d" || input === "w") {
      pin();
      actions.runSessionAction(selected, input);
    }
  });

  if (actions.modal) return actions.modal;
  if (inline === "tickets") return <TicketsView config={config} host={host} onBack={() => setInline(null)} />;
  if (inline === "todos") return <TodosView config={config} host={host} onBack={() => setInline(null)} />;

  const { frame, confirmText, sessionStatus, shownGlobal } = actions;
  const statRows = board ? rows.filter((v) => !onHold(v)) : rows;
  const costRows = statRows.filter((v) => v.costReported);
  const totalCost = costRows.reduce((sum, v) => sum + v.cost, 0);
  const liveCount = statRows.filter((v) => v.live).length;
  const workingCount = statRows.filter((v) => v.working).length;
  const needsCount = statRows.filter((v) => v.needsInput).length;
  const unreadCount = statRows.filter((v) => v.unread).length;

  const contentWidth = Math.max(1, size.columns);
  const paned = board || (wide && (effective === "split" || effective === "inbox"));
  const keyHint = `${KEY_HINT}${paned ? focusHint(state.prefix, state.nested) : ""}`;
  const showHint = !host.inDashboard && tile === "sessions" && (!board || size.rows >= 16);
  const footer = [
    ...(confirmText ? [confirmText] : showHint ? [keyHint] : []),
  ];
  const title = effective === "list" ? "list-only" : effective;
  const headerParts = [
    `Tack · ${layout === "inbox" ? "inbox · " : effective === "split" ? "" : `${title} · `}${range} ${showArchived ? "(all)" : "(active)"} · ${statRows.length} session${statRows.length === 1 ? "" : "s"} · `,
    `${liveCount} live`, " · ", `${workingCount} working`, " · ",
    `${needsCount} need input`, " · ", `${unreadCount} unread`,
    ...(costRows.length > 0 ? [" · ", usd(totalCost), " ", "in flight"] : []),
  ];
  const header = tile === "hold" ? host.inDashboard ? null : <Text bold>On hold</Text> : (
    <Text bold wrap="hard">
      {headerParts[0]}<Text color="green">{headerParts[1]}</Text>{headerParts[2]}
      <Text color={workingCount > 0 ? "cyan" : undefined} dimColor={workingCount === 0}>{headerParts[3]}</Text>{headerParts[4]}
      <Text color={needsCount > 0 ? "yellow" : undefined} dimColor={needsCount === 0}>{headerParts[5]}</Text>{headerParts[6]}
      <Text color={unreadCount > 0 ? "blue" : undefined} dimColor={unreadCount === 0}>{headerParts[7]}</Text>{headerParts[8]}
      {costRows.length > 0 ? <><Text color="green">{headerParts[9]}</Text>{headerParts[10]}<Text dimColor>{headerParts[11]}</Text></> : null}
    </Text>
  );
  const headerRows = tile === "hold" ? host.inDashboard ? 0 : 1 : Math.ceil(Bun.stringWidth(headerParts.join("")) / contentWidth);
  const labelRows = board && tile === "sessions" && !host.inDashboard ? 1 : 0;
  const footerRows = footer.length ? footerHeight(footer, size.columns) + 1 : 0;
  const remoteRows = hasHosts ? listRemoteHosts() : [];
  const healthLine = hasHosts && tile === "sessions" ? config!.hosts!.map(({ name }) => {
    const health = remoteRows.find(h => h.name === name);
    if (health?.status === "unreachable") {
      const seen = health.last_seen_at ? `last seen ${relativeTime(health.last_seen_at)}` : "never seen";
      return `${name}: unreachable · ${seen}${health.sync_error ? ` · ${oneLine(health.sync_error, 100)}` : ""}`;
    }
    return `${name}: ${health?.status ?? "unknown"}${health ? ` · ${relativeTime(health.last_seen_at ?? health.updated_at)}` : ""}`;
  }).join(" · ") : null;
  const budget = Math.max(0, size.rows - 1 - headerRows - (shownGlobal ? 1 : 0) - (healthLine ? 1 : 0) - labelRows - footerRows);

  const card = (v: View, available: number) => {
    const expanded = expandedId === v.session.id;
    const innerWidth = Math.max(1, contentWidth - 2);
    const full = sessionRowLines(v, true, frame, config, innerWidth, sessionStatus.get(v.session.id));
    const groups = [
      { label: "working", color: "cyan", count: v.shownAgents.filter(a => !isManualWorkspace(a) && !["done", "failed", "stopped"].includes(a.status)).length },
      { label: "done", color: "green", count: v.shownAgents.filter(a => !isManualWorkspace(a) && a.status === "done").length },
      { label: "failed", color: "red", count: v.shownAgents.filter(a => !isManualWorkspace(a) && a.status === "failed").length },
      { label: "stopped", color: "gray", count: v.shownAgents.filter(a => !isManualWorkspace(a) && a.status === "stopped").length },
      { label: "human", color: "blue", count: v.shownAgents.filter(a => isManualWorkspace(a)).length },
    ];
    const body = expanded ? full.slice(1) : [
      ...wrapTitle(v.session.title ?? "", innerWidth - TITLE_INDENT.length, 2).map((line, i) => <Text key={i} dimColor>{TITLE_INDENT}{line}</Text>),
      <Text key="agents">{TITLE_INDENT}{v.shownAgents.length ? <>agents {v.shownAgents.length}{placementCounts(v.agents, hasHosts) ? ` · ${placementCounts(v.agents, true)}` : ""}{groups.filter(g => g.count).map(g => <Text key={g.label} color={g.color}> · {g.count} {g.label}</Text>)}</> : "no agents"}</Text>,
      ...(v.prs.length ? [<Text key="prs">{TITLE_INDENT}PRs {v.prs.length}{v.prs.map(pr => {
        const { glyph, color, label } = prStateDisplay(pr.state);
        return <React.Fragment key={pr.id}> · #{pr.number ?? "?"} <Text color={color}>{glyph} {label}</Text>{prHasConflicts(pr) && <Text color="red"> ⚠ conflicts</Text>}</React.Fragment>;
      })}</Text>] : []),
    ];
    const height = Math.min(Math.max(0, available), body.length + 4);
    const room = Math.max(0, height - 4);
    const overflow = body.length > room;
    const start = Math.min(scroll, Math.max(0, body.length - Math.max(1, room - 1)));
    let shown = body;
    let above = 0, below = 0;
    if (overflow) {
      above = room > 0 ? start : 0;
      let capacity = Math.max(0, room - (above ? 1 : 0));
      if (start + capacity < body.length) capacity = Math.max(0, capacity - 1);
      shown = body.slice(start, start + capacity);
      below = room > (above ? 1 : 0) ? body.length - start - shown.length : 0;
    }
    const node = <Box borderStyle="round" borderColor="cyan" flexDirection="column" height={height} overflowY="hidden">
      {full[0] && React.cloneElement(full[0], { wrap: "truncate" })}
      {above > 0 && <Text dimColor wrap="truncate">↑ {above} more</Text>}
      {shown.map((line, i) => React.cloneElement(line, { key: i, wrap: "truncate" }))}
      {below > 0 && <Text dimColor wrap="truncate">↓ {below} more</Text>}
      <Text dimColor wrap="truncate">{TITLE_INDENT}{expanded ? `space collapse · ${overflow ? "ctrl-d/u scroll · " : ""}o open · S actions` : "space expand · o open · S actions"}</Text>
    </Box>;
    return { node, height };
  };
  const indicatorRoom = active && budget >= 2 ? (cursor > 0 ? 1 : 0) + (cursor < list.length - 1 && budget >= 3 ? 1 : 0) : 0;
  const selectedCard = active ? card(active, Math.max(0, budget - indicatorRoom)) : null;
  const counts = list.map((_, i) => selectedCard && i === cursor ? selectedCard.height : 1);
  const window = windowSessionLines(counts, cursor, budget);
  const lines: React.ReactNode[] = [];
  for (let i = 0, offset = 0; i < list.length && offset < window.end; offset += counts[i]!, i++) {
    if (offset + counts[i]! <= window.start) continue;
    if (selectedCard && i === cursor) lines.push(<React.Fragment key={i}>{selectedCard.node}</React.Fragment>);
    else lines.push(...sessionRowLines(list[i]!, false, frame, config, contentWidth, sessionStatus.get(list[i]!.session.id)).map(line => React.cloneElement(line, { key: i, wrap: "truncate" })));
  }
  const empty = tile === "hold" ? "No sessions on hold." : board ? "No sessions." : "No sessions. Press c to create one.";

  return (
    <Box flexDirection="column" width={size.columns} maxHeight={Math.max(0, size.rows - 1)} overflowY="hidden">
      {header}
      {healthLine ? <Text dimColor wrap="truncate">{healthLine}</Text> : null}
      {shownGlobal ? <StatusLine status={shownGlobal} frame={frame} /> : null}
      {labelRows ? <Text bold>Sessions</Text> : null}
      {list.length === 0 && <Text dimColor wrap="truncate">{empty}</Text>}
      {window.above > 0 && <Text dimColor wrap="truncate">↑ {window.above} more</Text>}
      {lines}
      {window.below > 0 && <Text dimColor wrap="truncate">↓ {window.below} more</Text>}
      <Footer lines={footer} columns={size.columns} confirming={Boolean(confirmText)} />
    </Box>
  );
}
