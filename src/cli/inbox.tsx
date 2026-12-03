import React from "react";
import { Box, Text } from "ink";
import type { AwaitingDetail, SessionRow } from "../db/repositories";

export type Layout = "split" | "inbox" | "list" | "insights";
export function nextLayout(layout: Layout): Layout {
  return ({ split: "inbox", inbox: "list", list: "insights", insights: "split" } as const)[layout];
}
export function inboxItems<T extends { session: SessionRow }>(rows: T[]): T[] {
  return rows.filter(v => v.session.status !== "archived" && v.session.awaiting_input_at).sort((a, b) => a.session.awaiting_input_at!.localeCompare(b.session.awaiting_input_at!));
}
export function inboxDetail(session: SessionRow): AwaitingDetail | null {
  try { return session.awaiting_detail ? JSON.parse(session.awaiting_detail) : null; } catch { return null; }
}
export function Inbox({ items, selectedId, focused, width, height, capture, scroll, status, typing }: { items: SessionRow[]; selectedId: string | null; focused: boolean; width: number; height: number; capture: string; scroll: number; status: string; typing: string | null }) {
  return <Box width={width} height={height} flexDirection="column" overflowY="hidden">
    <Text bold>{focused ? "▶ " : "  "}inbox</Text>
    {items.length === 0 && <Text dimColor>No prompts awaiting input.</Text>}
    {items.map(session => {
      const selected = session.id === selectedId;
      const detail = selected ? inboxDetail(session) : null;
      const age = Math.max(0, Math.floor((Date.now() - Date.parse(session.awaiting_input_at!)) / 60000));
      let body = "";
      if (detail?.kind === "plan") body = detail.summary.split("\n").slice(scroll).join("\n");
      if (detail?.kind === "text") body = detail.message.split("\n").slice(-Math.max(1, height - items.length - 4)).join("\n");
      if (detail?.kind === "permission") body = detail.message;
      if (detail?.kind === "ask") body = detail.questions.map(q => `${q.question}\n${q.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`).join("\n")}`).join("\n");
      if (selected && (!detail || detail.kind === "permission")) body += `\n${capture}`;
      return <Box key={session.id} flexDirection="column"><Text color={selected ? "cyan" : undefined} wrap="truncate">{selected ? "›" : " "} {session.id} {session.title ?? ""} · {session.awaiting_reason} · {age}m</Text>{selected && <><Text wrap="truncate">{body.split("\n").slice(0, Math.max(1, height - items.length - 4)).join("\n")}</Text>{status && <Text color="yellow">{status}</Text>}{typing !== null && <Text>{typing}▏</Text>}</>}</Box>;
    })}
  </Box>;
}
