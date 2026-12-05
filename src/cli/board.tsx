export type BoardFocus = "sessions" | "prs" | "hold" | "inbox";
export type BoardDirection = "left" | "right" | "up" | "down";

export function boardFocusMove(current: BoardFocus, direction: BoardDirection, wide: boolean, lastLeft: Exclude<BoardFocus, "inbox">): BoardFocus {
  if (direction === "left") return current === "inbox" ? lastLeft : current;
  if (direction === "right") return wide ? "inbox" : current;
  if (current === "inbox") return current;
  const tiles = ["sessions", "prs", "hold"] as const;
  const index = tiles.indexOf(current);
  return tiles[Math.max(0, Math.min(2, index + (direction === "down" ? 1 : -1)))]!;
}

export function boardTileHeights(height: number, prContent: number, holdContent: number, focus?: BoardFocus, sessionsMin = 0): [number, number, number] {
  const total = Math.max(9, height);
  const prs = Math.max(total >= 11 ? 4 : 3, Math.min(prContent + 3, Math.floor(total * 0.4)));
  const minimum = total >= 11 ? 4 : 3;
  const hold = focus === "hold"
    ? Math.max(minimum, Math.min(holdContent + 3, total - prs - Math.max(minimum, sessionsMin)))
    : Math.max(minimum, Math.min(holdContent + 3, Math.floor(total * 0.25)));
  return [total - prs - hold, prs, hold];
}

export function orderBoardPrs<T extends { pr: { state: string | null; created_at: string }; view: { session: { status: string } } }>(rows: T[], attention: (row: T) => boolean): T[] {
  return rows.filter(row => (row.pr.state === "open" || row.pr.state === "draft") && row.view.session.status !== "on_hold").sort((a, b) => Number(attention(b)) - Number(attention(a)) || b.pr.created_at.localeCompare(a.pr.created_at));
}
