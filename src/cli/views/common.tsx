import React from "react";
import { Box, Text, type Key } from "ink";
import type { TackConfig } from "../../config/schema";
import type { HostClientOptions } from "../../remote/client";
import type { ViewHost } from "../../dashboard/host";
import type { DashboardState } from "../../dashboard/state";
import { nextLayout } from "../inbox";
import { RANGES } from "../stats";
import { hostStatusColor } from "../remote-panel";
import { wrapFooter } from "./format";
import { layoutOf } from "./hooks";

export interface ViewProps {
  config: TackConfig | null;
  host: ViewHost;
  initialNotice?: string;
  remoteOptions?: HostClientOptions;
}

export type WindowOpener = (view: "todos" | "remote") => void;

export function handleNavigation(input: string, key: Key, nav: { host: ViewHost; config: TackConfig | null; open: WindowOpener }): boolean {
  if (key.tab) { nav.host.cycleFocus(key.shift ? -1 : 1); return true; }
  if (input === "l") { nav.open("todos"); return true; }
  if (input === "H" && nav.config?.hosts?.length) { nav.open("remote"); return true; }
  return false;
}

export function cycleLayout(state: DashboardState, columns: number, update: (patch: Partial<DashboardState>) => void, host: ViewHost): void {
  update({ layout: nextLayout(layoutOf(state, columns).layout) });
  host.relayout();
}

export function handleGlobalKey(input: string, ctx: {
  state: DashboardState; columns: number; update: (patch: Partial<DashboardState>) => void; host: ViewHost; openTicketMenu: () => void;
}): boolean {
  if (input === "s") { cycleLayout(ctx.state, ctx.columns, ctx.update, ctx.host); return true; }
  if (input === "[" || input === "]") {
    const index = RANGES.indexOf(ctx.state.range ?? "30d") + (input === "]" ? 1 : -1);
    ctx.update({ range: RANGES[Math.max(0, Math.min(RANGES.length - 1, index))]! });
    return true;
  }
  if (input === "t") { ctx.openTicketMenu(); return true; }
  if (input === "q") { ctx.host.quit(); return true; }
  if (input === "C") { ctx.host.handoff({ kind: "config" }); return true; }
  return false;
}

export function footerHeight(footer: readonly string[], columns: number): number {
  return footer.reduce((n, line) => n + wrapFooter(line, columns).length, 0);
}

export function Footer({ lines, columns, confirming }: { lines: readonly string[]; columns: number; confirming: boolean }) {
  if (!lines.length) return null;
  return <Box marginTop={1} flexDirection="column" flexShrink={0}>
    {lines.flatMap(line => wrapFooter(line, columns)).map((line, i) => <Text key={i} wrap="truncate" color={confirming ? "yellow" : hostStatusColor(line)} dimColor={!confirming && !hostStatusColor(line)}>{line}</Text>)}
  </Box>;
}
