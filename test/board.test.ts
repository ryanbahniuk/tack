import { expect, test } from "bun:test";
import { boardFocusMove, boardTileHeights } from "../src/cli/board";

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
