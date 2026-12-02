import { expect, test } from "bun:test";
import {
  SPINNER_FRAMES, clearExpired, clearStatus, hasBusyStatus, renderStatus, setStatus, statusExpired, statusLabel, type RowStatus,
} from "../src/cli/dashboard-status";

const at = 1_000_000;
const status = (kind: RowStatus["kind"], text = kind): RowStatus => ({ kind, text, at });

test("busy statuses never expire on their own; ok/info last ~10s and errors ~30s", () => {
  expect(statusExpired(status("busy"), at + 86_400_000)).toBe(false);
  for (const kind of ["ok", "info"] as const) {
    expect(statusExpired(status(kind), at + 9_999)).toBe(false);
    expect(statusExpired(status(kind), at + 10_000)).toBe(true);
  }
  expect(statusExpired(status("error"), at + 29_999)).toBe(false);
  expect(statusExpired(status("error"), at + 30_000)).toBe(true);
});

test("clearExpired prunes only expired entries and keeps the same map when nothing expired", () => {
  const map = setStatus(setStatus(setStatus(new Map(), "a", status("ok")), "b", status("error")), "c", status("busy"));
  expect(clearExpired(map, at + 5_000)).toBe(map);
  const pruned = clearExpired(map, at + 15_000);
  expect([...pruned.keys()]).toEqual(["b", "c"]);
  expect([...map.keys()]).toEqual(["a", "b", "c"]);
  expect([...clearExpired(map, at + 60_000).keys()]).toEqual(["c"]);
});

test("a new status for the same session replaces the old one, error included, without mutating the input", () => {
  const before = setStatus(new Map(), "a", status("error", "squash failed"));
  const after = setStatus(before, "a", { kind: "busy", text: "polling PRs #1", at: at + 1 });
  expect(after.get("a")).toEqual({ kind: "busy", text: "polling PRs #1", at: at + 1 });
  expect(before.get("a")?.text).toBe("squash failed");
  expect(clearStatus(after, "a").has("a")).toBe(false);
  expect(clearStatus(after, "missing")).toBe(after);
});

test("busy shows the spinner frame in cyan, ok a green check, error a red cross, info plain yellow text", () => {
  expect(renderStatus(status("busy"), 0)).toEqual({ glyph: SPINNER_FRAMES[0]!, color: "cyan" });
  expect(renderStatus(status("busy"), 3).glyph).toBe(SPINNER_FRAMES[3]!);
  expect(renderStatus(status("ok"), 0)).toEqual({ glyph: "✔", color: "green" });
  expect(renderStatus(status("error"), 0)).toEqual({ glyph: "✖", color: "red" });
  expect(renderStatus(status("info"), 0)).toEqual({ glyph: "", color: "yellow" });
  expect(statusLabel(status("busy", "polling PRs #3121"), 0)).toBe("⠋ polling PRs #3121");
  expect(statusLabel(status("ok", "PR poll queued #3121"), 0)).toBe("✔ PR poll queued #3121");
  expect(statusLabel(status("info", "cancelled"), 0)).toBe("cancelled");
});

test("the spinner keeps running while any row or the global slot is busy", () => {
  expect(hasBusyStatus(new Map(), null)).toBe(false);
  expect(hasBusyStatus(new Map([["a", status("ok")]]), status("info"))).toBe(false);
  expect(hasBusyStatus(new Map([["a", status("busy")]]), null)).toBe(true);
  expect(hasBusyStatus(new Map(), status("busy"))).toBe(true);
});
