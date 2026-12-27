import { expect, test } from "bun:test";
import { orderBoardPrs } from "../src/cli/board";

test("board PRs leave out closed PRs and PRs of on-hold sessions", () => {
  const row = (id: string, state: string, status: string, created_at = "2026-01-01") => ({ id, pr: { state, created_at }, view: { session: { status } } });
  const rows = [row("open", "open", "active", "2026-01-01"), row("draft", "draft", "active", "2026-02-01"), row("merged", "merged", "active"), row("held", "open", "on_hold"), row("heldDraft", "draft", "on_hold")];
  expect(orderBoardPrs(rows, () => false).map(r => r.id)).toEqual(["draft", "open"]);
});
