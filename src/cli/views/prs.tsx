import React, { useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import { boardFooterHint, focusHint } from "../dashboard-focus";
import { orderBoardPrs } from "../board";
import { useSessionActions, type PrAction } from "./actions";
import { Footer, cycleLayout, footerHeight, handleNavigation, type ViewProps } from "./common";
import { StatusLine } from "./components";
import { PrBadges, prHasConflicts } from "./format";
import { useKeyBar, useRows, useShared, useTerminalSize, useVisible } from "./hooks";
import { windowSessionLines } from "./session-rows";
import { TodosView } from "./todos-view";
import { RemoteView } from "./remote-view";

export function PrsView({ config, host, initialNotice, remoteOptions }: ViewProps) {
  const size = useTerminalSize();
  const [state, update] = useShared();
  const visible = useVisible(host);
  const { rows, refresh } = useRows(config, state.showArchived ?? false, visible, false);
  const [inline, setInline] = useState<"todos" | "remote" | null>(null);
  const open = (view: "todos" | "remote") => { if (!host.openWindow(view)) setInline(view); };
  const prs = orderBoardPrs(rows.flatMap(view => view.prs.map(pr => ({ view, pr }))), x => prHasConflicts(x.pr) || x.pr.ci_status === "failing" || (x.view.prWatch[x.pr.id]?.openFeedback ?? 0) > 0);
  const lastIndex = useRef(0);
  const found = prs.findIndex(x => x.pr.id === state.prId);
  const cursor = found >= 0 ? found : Math.min(lastIndex.current, Math.max(0, prs.length - 1));
  lastIndex.current = cursor;
  const current = prs[cursor];
  const keys = boardFooterHint("prs", Boolean(current?.pr.pr_fix_enabled));
  useKeyBar(host, keys);
  const actions = useSessionActions({ view: "prs", config, host, rows, refresh, selected: current?.view, state, update, height: size.rows, visible, initialNotice });

  useInput((input, key) => {
    if (key.ctrl && input === "c") return host.quit();
    if (inline) return;
    if (actions.handleModalKey(input, key)) return;
    if (handleNavigation(input, key, { host, config, open })) return;
    if (input === "s") return cycleLayout(state, size.columns, update, host);
    if (input === "q") return host.quit();
    if (input === "j" || key.downArrow || input === "k" || key.upArrow) {
      const next = prs[Math.max(0, Math.min(prs.length - 1, cursor + (input === "j" || key.downArrow ? 1 : -1)))];
      if (next) update({ prId: next.pr.id });
      return;
    }
    if (!current) return;
    if (input === "g") { update({ sessionId: current.view.session.id }); host.focusView("sessions"); return; }
    if (key.return) return actions.setPrPick({ sessionId: current.view.session.id, step: "action", target: current.pr.id, cursor: 0 });
    if (["o", "c", "p", "R", "f", "S"].includes(input)) actions.runPrAction(current.view, current.pr.id, (input === "S" ? "s" : input) as PrAction);
  });

  if (actions.modal) return actions.modal;
  if (inline === "todos") return <TodosView config={config} host={host} onBack={() => setInline(null)} />;
  if (inline === "remote") return <RemoteView config={config} host={host} remoteOptions={remoteOptions} onBack={() => setInline(null)} />;

  const { frame, confirmText, sessionStatus, shownGlobal } = actions;
  const hint = `${keys}${focusHint(state.prefix, state.nested)}`;
  const footer = confirmText ? [confirmText] : !host.inDashboard && size.rows >= 16 ? [hint] : [];
  const headingRows = host.inDashboard ? 0 : 1;
  const room = Math.max(1, size.rows - 1 - headingRows - (shownGlobal ? 1 : 0) - (footer.length ? footerHeight(footer, size.columns) + 1 : 0));
  const counts = prs.map((x, i) => i === cursor ? 1 + (x.pr.url ? 1 : 0) + (sessionStatus.has(x.view.session.id) ? 1 : 0) : 1);
  const window = windowSessionLines(counts, cursor, room);
  let offset = 0;
  const lines = prs.flatMap((entry, i) => {
    const start = offset; offset += counts[i]!;
    if (start >= window.end || offset <= window.start) return [];
    const { pr, view } = entry;
    const status = sessionStatus.get(view.session.id);
    const row = [<Text key={pr.id} wrap="truncate" color={i === cursor ? "cyan" : undefined}>{i === cursor ? "› " : "  "}#{pr.number ?? "?"} <PrBadges pr={pr} watch={view.prWatch[pr.id]} /> · {pr.project_name ?? "?"} · {view.session.id} {pr.title ?? ""}</Text>];
    if (i === cursor && pr.url) row.push(<Text key={`${pr.id}-url`} wrap="truncate">    <Text underline>{pr.url}</Text></Text>);
    if (i === cursor && status) row.push(<StatusLine key={`${pr.id}-status`} status={status} frame={frame} />);
    return row.slice(Math.max(0, window.start - start), window.end - start);
  });

  return (
    <Box flexDirection="column" width={size.columns} maxHeight={Math.max(0, size.rows - 1)} overflowY="hidden">
      {headingRows ? <Text bold>Open PRs</Text> : null}
      {shownGlobal ? <StatusLine status={shownGlobal} frame={frame} /> : null}
      {prs.length === 0 && <Text dimColor>No open PRs.</Text>}
      {window.above > 0 && <Text dimColor>↑ {window.above} more</Text>}
      {lines}
      {window.below > 0 && <Text dimColor>↓ {window.below} more</Text>}
      <Footer lines={footer} columns={size.columns} confirming={Boolean(confirmText)} />
    </Box>
  );
}
