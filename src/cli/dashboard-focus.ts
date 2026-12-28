export const KEY_HINT = "s layout · [/] range · j/k move · space expand · enter/o open · v agents/output · T shell · S session actions · p PR actions · t ticket actions · l to-dos · c new · O ops · h hold/unhold · a archive/unarchive · d delete · C config · z archived · q quit";
export const INBOX_HINT = "s layout · j/k move · y/n plan · 1–9 answer · r reply · space expand/collapse · o/enter open · l to-dos · q quit";

export const HOLD_HINT = "s layout · j/k move · space expand · enter/o open · v agents/output · T shell · S session actions · p PR actions · h unhold · a archive · d delete · q quit";
export const INSIGHTS_HINT = "s layout · [/] range · q quit";

export function focusHint(prefix = "C-b", nested = false): string {
  return ` · ${navigationHint(prefix, nested)}`;
}

export function navigationHint(prefix = "C-b", nested = false): string {
  return `tab or ${nested ? `${prefix} ${prefix}` : prefix} ←↓↑→ focus`;
}

export const PR_ACTIONS = [
  { key: "o", label: "Open in browser", single: false },
  { key: "c", label: "Copy link", single: true },
  { key: "p", label: "Poll now", single: false },
  { key: "R", label: "Review with persona…", single: false },
  { key: "f", label: "Toggle auto-fix", single: false },
  { key: "s", label: "Squash & rebase onto base", single: true },
] as const;

export function boardFooterHint(focus: "sessions" | "prs" | "hold" | "inbox", autoFix: boolean): string {
  const actions = PR_ACTIONS.map(a => a.key === "f" ? `f auto-fix: ${autoFix ? "on→off" : "off→on"}` : a.key === "s" ? "S squash & rebase" : `${a.key} ${a.label.replace(/…$/, "").toLowerCase()}`);
  return focus === "prs" ? `j/k move · ${actions.join(" · ")} · enter actions · g go to session · s layout · q quit` : focus === "inbox" ? INBOX_HINT : KEY_HINT;
}
