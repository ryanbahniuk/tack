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

export function layoutPanes(layout: Layout, width: number, height: number): PaneSpec[] {
  const wide = width >= WIDE_COLUMNS;
  const side = Math.max(1, width - Math.floor(width * 0.55));
  const cells = (share: number) => Math.max(1, Math.floor(height * share));
  switch (effectiveLayout(layout, wide)) {
    case "list": return [{ view: "sessions" }];
    case "insights": return [{ view: "insights" }];
    case "split": return [{ view: "sessions" }, { view: "insights", from: 0, direction: "-h", size: side }];
    case "inbox": return wide ? [{ view: "sessions" }, { view: "inbox", from: 0, direction: "-h", size: side }] : [{ view: "inbox" }];
    case "board": {
      const left: PaneSpec[] = [{ view: "sessions" }];
      if (wide) left.push({ view: "inbox", from: 0, direction: "-h", size: side });
      const prs = left.length;
      left.push({ view: "prs", from: 0, direction: "-v", size: Math.max(1, height - cells(0.45)) });
      left.push({ view: "hold", from: prs, direction: "-v", size: cells(0.25) });
      return left;
    }
  }
}

const FOCUS_ORDER: ViewName[] = ["sessions", "prs", "hold", "inbox", "insights"];

export function nextFocus(present: readonly ViewName[], current: ViewName, step: 1 | -1): ViewName {
  const order = FOCUS_ORDER.filter((view) => present.includes(view));
  const index = order.indexOf(current);
  if (index < 0) return order[0] ?? current;
  return order[(index + step + order.length) % order.length]!;
}
