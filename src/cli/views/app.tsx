import React from "react";
import { useInput } from "ink";
import type { ViewName } from "../../dashboard/views";
import type { ViewProps } from "./common";
import { useRepaintOnResize, useShared } from "./hooks";
import { InboxView } from "./inbox-view";
import { InsightsView } from "./insights-view";
import { PrsView } from "./prs";
import { RemoteView } from "./remote-view";
import { SessionsView } from "./sessions";
import { TicketsView } from "./tickets";
import { TodosView } from "./todos-view";

export function ViewApp({ view, ...props }: ViewProps & { view: ViewName }) {
  const [state] = useShared();
  useRepaintOnResize();
  const key = state.opened?.[view] ?? 0;
  const windowed = view === "tickets" || view === "todos" || view === "remote";
  useInput((input, key) => { if (key.ctrl && input === "c") props.host.quit(); }, { isActive: windowed });
  const back = () => { if (!props.host.closeWindow()) props.host.quit(); };
  switch (view) {
    case "sessions": return <SessionsView {...props} />;
    case "hold": return <SessionsView {...props} tile="hold" />;
    case "prs": return <PrsView {...props} />;
    case "inbox": return <InboxView {...props} />;
    case "insights": return <InsightsView {...props} />;
    case "tickets": return <TicketsView key={key} {...props} onBack={back} />;
    case "todos": return <TodosView key={key} {...props} onBack={back} />;
    case "remote": return <RemoteView key={key} {...props} onBack={back} />;
  }
}
