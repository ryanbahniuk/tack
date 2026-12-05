import { expect, test } from "bun:test";
import { boardFocusMove, boardTileHeights, orderBoardPrs } from "../src/cli/board";

test("board focus respects edges, width, and the last left tile", () => {
  expect(boardFocusMove("sessions", "up", true, "sessions")).toBe("sessions");
  expect(boardFocusMove("sessions", "down", true, "sessions")).toBe("prs");
  expect(boardFocusMove("hold", "down", true, "hold")).toBe("hold");
  expect(boardFocusMove("prs", "right", false, "prs")).toBe("prs");
  expect(boardFocusMove("prs", "right", true, "prs")).toBe("inbox");
  expect(boardFocusMove("inbox", "down", true, "prs")).toBe("inbox");
  expect(boardFocusMove("inbox", "left", true, "prs")).toBe("prs");
});

test("board tile heights fill the pane and retain space for each tile", () => {
  for (const height of [9, 17, 35, 45]) {
    const heights = boardTileHeights(height, 100, 100);
    expect(heights.reduce((a, b) => a + b)).toBe(height);
    expect(heights.every(value => value >= 3)).toBe(true);
  }
});

test("board tile heights cap small content and assign remaining rows to sessions", () => {
  expect(boardTileHeights(40, 1, 1)).toEqual([32, 4, 4]);
  expect(boardTileHeights(40, 100, 100)).toEqual([14, 16, 10]);
});

test("focused on-hold tile grows to fit its content and sessions shrinks", () => {
  expect(boardTileHeights(40, 1, 6, "hold", 6)).toEqual([27, 4, 9]);
});

test("focused on-hold tile stops growing at the sessions minimum", () => {
  expect(boardTileHeights(20, 100, 100, "hold", 6)).toEqual([6, 8, 6]);
});

test("unfocused tiles keep the default sizing", () => {
  for (const focus of ["sessions", "prs", "inbox"] as const) {
    expect(boardTileHeights(40, 100, 100, focus, 30)).toEqual(boardTileHeights(40, 100, 100));
  }
});

test("heights still sum to total when focused on hold in a short pane", () => {
  for (const height of [9, 10, 11, 12]) {
    const heights = boardTileHeights(height, 100, 100, "hold", 100);
    expect(heights.reduce((a, b) => a + b)).toBe(height);
    expect(heights.every(value => value >= 3)).toBe(true);
    expect(heights[1]).toBeGreaterThanOrEqual(height >= 11 ? 4 : 3);
    expect(heights[2]).toBeGreaterThanOrEqual(height >= 11 ? 4 : 3);
  }
});

test("board PRs leave out closed PRs and PRs of on-hold sessions", () => {
  const row = (id: string, state: string, status: string, created_at = "2026-01-01") => ({ id, pr: { state, created_at }, view: { session: { status } } });
  const rows = [row("open", "open", "active", "2026-01-01"), row("draft", "draft", "active", "2026-02-01"), row("merged", "merged", "active"), row("held", "open", "on_hold"), row("heldDraft", "draft", "on_hold")];
  expect(orderBoardPrs(rows, () => false).map(r => r.id)).toEqual(["draft", "open"]);
});
