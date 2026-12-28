import React, { useEffect, useRef, useState } from "react";
import { Box, useInput } from "ink";
import { Insights, insightChartWidth } from "../insights";
import { readInsights } from "../stats";
import { useSessionActions } from "./actions";
import { INSIGHTS_HINT } from "../dashboard-focus";
import { handleGlobalKey, handleNavigation, type ViewProps } from "./common";
import { StatusLine } from "./components";
import { layoutOf, useKeyBar, useRows, useShared, useTerminalSize, useVisible } from "./hooks";
import { TicketsView } from "./tickets";
import { TodosView } from "./todos-view";
import { RemoteView } from "./remote-view";

export function InsightsView({ config, host, initialNotice, remoteOptions }: ViewProps) {
  const size = useTerminalSize();
  const [state, update] = useShared();
  const visible = useVisible(host);
  const range = state.range ?? "30d";
  const full = layoutOf(state, size.columns).effective === "insights";
  const width = Math.max(1, size.columns);
  const chartWidth = full && width >= 70 ? insightChartWidth(Math.floor(width / 2)) : insightChartWidth(width);
  const [stats, setStats] = useState(() => readInsights(range, new Date(), chartWidth));
  const sigRef = useRef(JSON.stringify(stats));
  useEffect(() => {
    if (!visible) return;
    const tick = () => {
      const next = readInsights(range, new Date(), chartWidth);
      const sig = JSON.stringify(next);
      if (sig !== sigRef.current) {
        sigRef.current = sig;
        setStats(next);
      }
    };
    tick();
    const timer = setInterval(tick, 5000);
    return () => clearInterval(timer);
  }, [range, chartWidth, visible]);
  const { rows, refresh } = useRows(config, state.showArchived ?? false, visible, false);
  const selected = rows.find((r) => r.session.id === state.sessionId) ?? rows[0];
  const [inline, setInline] = useState<"tickets" | "todos" | "remote" | null>(null);
  const open = (view: "tickets" | "todos" | "remote") => { if (!host.openWindow(view)) setInline(view); };
  useKeyBar(host, INSIGHTS_HINT);
  const actions = useSessionActions({ view: "insights", config, host, rows, refresh, selected, state, update, height: size.rows, visible, initialNotice });
  actions.setOpenTickets(() => open("tickets"));

  useInput((input, key) => {
    if (key.ctrl && input === "c") return host.quit();
    if (inline) return;
    if (actions.handleModalKey(input, key)) return;
    if (handleNavigation(input, key, { host, config, open })) return;
    handleGlobalKey(input, { state, columns: size.columns, update, host, openTicketMenu: () => actions.setTicketPick({ cursor: 0 }) });
  });

  if (actions.modal) return actions.modal;
  if (inline === "tickets") return <TicketsView config={config} host={host} onBack={() => setInline(null)} />;
  if (inline === "todos") return <TodosView config={config} host={host} onBack={() => setInline(null)} />;
  if (inline === "remote") return <RemoteView config={config} host={host} remoteOptions={remoteOptions} onBack={() => setInline(null)} />;

  const statusRows = actions.shownGlobal ? 1 : 0;
  return (
    <Box flexDirection="column" width={size.columns} maxHeight={Math.max(0, size.rows - 1)} overflowY="hidden">
      {actions.shownGlobal ? <StatusLine status={actions.shownGlobal} frame={actions.frame} /> : null}
      <Insights stats={stats} width={width} rows={size.rows} height={Math.max(0, size.rows - 1 - statusRows)} full={full} titled={!host.inDashboard} />
    </Box>
  );
}
