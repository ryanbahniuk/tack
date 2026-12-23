import type { Layout } from "./inbox";
import type { PaneNavKeys } from "../session/tmux";

export const KEY_HINT = "s layout · [/] range · j/k move · space expand · enter/o open · v agents/output · T shell · S session actions · p PR actions · t ticket actions · l to-dos · c new · O ops · h hold/unhold · a archive/unarchive · d delete · C config · z archived · q quit";
export const INBOX_HINT = "s layout · j/k move · y/n plan · 1–9 answer · r reply · space expand/collapse · o/enter open · l to-dos · q quit";

export function prefixToInk(prefix: string): { input: string; ctrl: boolean; byte: string } | null {
  const match = /^C-([a-z])$/i.exec(prefix);
  if (!match) return null;
  const input = match[1]!.toLowerCase();
  return { input, ctrl: true, byte: String.fromCharCode(input.charCodeAt(0) - 96) };
}

export function dashboardFooterHint(layout: Layout, split: boolean, focus: boolean, nav: PaneNavKeys): string {
  if (layout !== "inbox") return KEY_HINT;
  const hint = split && !focus ? KEY_HINT : INBOX_HINT;
  if (!split) return hint;
  const chord = prefixToInk(nav.prefix) ? ` or ${nav.prefix} ${nav.left}/${nav.right}` : "";
  return `${hint} · tab${chord} focus`;
}

export function paneNavInput(input: string, key: { ctrl?: boolean; meta?: boolean }, nav: PaneNavKeys, pendingAt: number, now: number): { pendingAt: number; focus?: "left" | "right" | "up" | "down"; consumed: boolean } {
  const prefix = prefixToInk(nav.prefix);
  if (!prefix) return { pendingAt: 0, consumed: false };
  const direction = (value: string) => value === nav.left ? "left" as const : value === nav.right ? "right" as const : value === nav.up ? "up" as const : value === nav.down ? "down" as const : undefined;
  if (input.startsWith(prefix.byte) && input.length > 1) {
    const focus = direction(input.slice(1));
    if (focus) return { pendingAt: 0, focus, consumed: true };
  }
  if (pendingAt && now - pendingAt < 1000 && !key.ctrl && !key.meta) {
    const focus = direction(input);
    if (focus) return { pendingAt: 0, focus, consumed: true };
  }
  if ((key.ctrl && input.toLowerCase() === prefix.input) || input === prefix.byte) return { pendingAt: now || 1, consumed: true };
  return { pendingAt: 0, consumed: false };
}

export const PR_ACTIONS = [
  { key: "o", label: "Open in browser", single: false },
  { key: "c", label: "Copy link", single: true },
  { key: "p", label: "Poll now", single: false },
  { key: "R", label: "Review with persona…", single: false },
  { key: "f", label: "Toggle auto-fix", single: false },
  { key: "s", label: "Squash & rebase onto base", single: true },
] as const;

export function boardFooterHint(focus: "sessions" | "prs" | "hold" | "inbox", wide: boolean, nav: PaneNavKeys, autoFix: boolean): string {
  const actions = PR_ACTIONS.map(a => a.key === "f" ? `f auto-fix: ${autoFix ? "on→off" : "off→on"}` : a.key === "s" ? "S squash & rebase" : `${a.key} ${a.label.replace(/…$/, "").toLowerCase()}`);
  const hint = focus === "prs" ? `j/k move · ${actions.join(" · ")} · enter actions · g go to session · s layout · q quit` : focus === "inbox" ? INBOX_HINT : KEY_HINT;
  const keys = wide ? `${nav.left}/${nav.down}/${nav.up}/${nav.right}` : `${nav.down}/${nav.up}`;
  return `${hint} · tab${prefixToInk(nav.prefix) ? ` or ${nav.prefix} ${keys}` : ""} focus`;
}
