import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../src/config/schema";
import { DEFAULT_PANES } from "../src/dashboard/layout";

const roles = { agent: "x", supervisor: "x", summary: "x" };
const parse = (dashboard?: unknown) => ConfigSchema.safeParse({ roles, ...(dashboard === undefined ? {} : { dashboard }) });

describe("dashboard.panes config", () => {
  test("defaults to sessions 80 / hold 20 and inbox 80 / PRs 20 when dashboard is omitted", () => {
    const parsed = parse();
    expect(parsed.success && parsed.data.dashboard).toEqual({ shellAfterEdit: true, shellInTmux: true, panes: { sessions: 80, hold: 20, inbox: 80, prs: 20 } });
    expect(DEFAULT_PANES).toEqual({ sessions: 80, hold: 20, inbox: 80, prs: 20 });
  });
  test("fills pane defaults when only other dashboard settings are given", () => {
    const parsed = parse({ shellInTmux: false });
    expect(parsed.success && parsed.data.dashboard.panes).toEqual(DEFAULT_PANES);
  });
  test("accepts custom sizes whose columns each add up to 100", () => {
    const parsed = parse({ panes: { sessions: 65, hold: 35, inbox: 70, prs: 30 } });
    expect(parsed.success && parsed.data.dashboard.panes).toEqual({ sessions: 65, hold: 35, inbox: 70, prs: 30 });
  });
  test("derives hold from sessions when only sessions is given", () => {
    const parsed = parse({ panes: { sessions: 70 } });
    expect(parsed.success && parsed.data.dashboard.panes).toEqual({ sessions: 70, hold: 30, inbox: 80, prs: 20 });
  });
  test("derives inbox from PRs when only PRs is given", () => {
    const parsed = parse({ panes: { prs: 35 } });
    expect(parsed.success && parsed.data.dashboard.panes).toEqual({ sessions: 80, hold: 20, inbox: 65, prs: 35 });
  });
  test("rejects a left column given in full that does not add up to 100 with a clear message", () => {
    const parsed = parse({ panes: { sessions: 70, hold: 20 } });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message)).toEqual(["dashboard.panes.sessions + dashboard.panes.hold must equal 100 (got 70 + 20)"]);
  });
  test("rejects a right column given in full that does not add up to 100 with a clear message", () => {
    const parsed = parse({ panes: { inbox: 50, prs: 40 } });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message)).toEqual(["dashboard.panes.inbox + dashboard.panes.prs must equal 100 (got 50 + 40)"]);
  });
  test("rejects fractional and out-of-range percents", () => {
    expect(parse({ panes: { sessions: 80.5, hold: 19.5 } }).success).toBe(false);
    expect(parse({ panes: { sessions: 100, hold: 0 } }).success).toBe(false);
    expect(parse({ panes: { prs: 100 } }).success).toBe(false);
  });
});
