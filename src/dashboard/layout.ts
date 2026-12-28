import type { Layout } from "../cli/inbox";
import type { ViewName } from "./views";

export const WIDE_COLUMNS = 140;

export interface PaneSpec {
  view: ViewName;
  from?: number;
  direction?: "-h" | "-v";
  size?: number;
}

export function effectiveLayout(layout: Layout, wide: boolean): Layout {
  return layout === "split" && !wide ? "list" : layout;
}

export function defaultLayout(columns: number): Layout {
  return columns >= WIDE_COLUMNS ? "board" : "list";
}

export interface PaneSizes {
  sessions: number;
  hold: number;
  inbox: number;
  prs: number;
}

export const DEFAULT_PANES: PaneSizes = { sessions: 80, hold: 20, inbox: 80, prs: 20 };

const portion = (total: number, percent: number) => Math.max(1, Math.min(total - 2, Math.floor((total * percent) / 100)));

export function layoutPanes(layout: Layout, width: number, height: number, panes: PaneSizes = DEFAULT_PANES): PaneSpec[] {
  const wide = width >= WIDE_COLUMNS;
  const side = Math.max(1, width - Math.floor(width * 0.55));
  switch (effectiveLayout(layout, wide)) {
    case "list": return [{ view: "sessions" }];
    case "insights": return [{ view: "insights" }];
    case "split": return [{ view: "sessions" }, { view: "insights", from: 0, direction: "-h", size: side }];
    case "inbox": return wide ? [{ view: "sessions" }, { view: "inbox", from: 0, direction: "-h", size: side }] : [{ view: "inbox" }];
    case "board": {
      if (wide) return [
        { view: "sessions" },
        { view: "inbox", from: 0, direction: "-h", size: side },
        { view: "hold", from: 0, direction: "-v", size: portion(height, panes.hold) },
        { view: "prs", from: 1, direction: "-v", size: portion(height, panes.prs) },
      ];
      const prs = portion(height, panes.prs);
      const rest = Math.max(1, height - prs - 1);
      return [
        { view: "sessions" },
        { view: "prs", from: 0, direction: "-v", size: prs },
        { view: "hold", from: 0, direction: "-v", size: portion(rest, (panes.hold * 100) / (panes.sessions + panes.hold)) },
      ];
    }
  }
}

const FOCUS_ORDER: ViewName[] = ["sessions", "hold", "inbox", "prs", "insights"];

export function nextFocus(present: readonly ViewName[], current: ViewName, step: 1 | -1): ViewName {
  const order = FOCUS_ORDER.filter((view) => present.includes(view));
  const index = order.indexOf(current);
  if (index < 0) return order[0] ?? current;
  return order[(index + step + order.length) % order.length]!;
}
