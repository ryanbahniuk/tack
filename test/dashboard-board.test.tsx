import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "./dashboard-view";
import type { ViewHost } from "../src/dashboard/host";
import { readState, updateState } from "../src/dashboard/state";
import type { TackConfig } from "../src/config/schema";
import { createSession, deleteSession, getDb, getSession, listSessionPrs, setSessionStatus, upsertSessionPr } from "../src/db";
import * as repositories from "../src/db/repositories";
import * as opener from "../src/cli/open-url";
import * as clipboard from "../src/cli/clipboard";
import * as prwatch from "../src/prwatch/watch";
import * as prfix from "../src/session/pr-fix";
import { HOLD_HINT, INBOX_HINT, KEY_HINT, boardFooterHint } from "../src/cli/dashboard-focus";

async function mount(view: "sessions" | "prs" | "hold" | "inbox", columns = 120, rows = 30, { secondPr = false, feedback = 0, host = {} as Partial<ViewHost> } = {}) {
  const active = createSession({}), held = createSession({});
  setSessionStatus(held.id, "on_hold");
  const url = "https://github.com/acme/app/pull/42";
  upsertSessionPr({ sessionId: active.id, url, number: 42, title: "Board change", state: "open", projectName: "app", headBranch: "feature", baseBranch: "main" });
  const pr = listSessionPrs(active.id)[0]!;
  if (feedback) {
    getDb().prepare("UPDATE session_prs SET title = ?, mergeable = ?, ci_status = ? WHERE id = ?").run("Long title ".repeat(30), "CONFLICTING", "failing", pr.id);
    for (let i = 0; i < feedback; i++) getDb().prepare("INSERT INTO pr_feedback (id, session_pr_id, source_id, source_kind, created_at) VALUES (?, ?, ?, 'issue_comment', ?)").run(`feedback-${pr.id}-${i}`, pr.id, `${i}`, new Date().toISOString());
  }
  upsertSessionPr({ sessionId: held.id, url: "https://github.com/acme/app/pull/44", number: 44, title: "Held change", state: "open", projectName: "app" });
  if (secondPr) {
    upsertSessionPr({ sessionId: active.id, url: "https://github.com/acme/app/pull/43", number: 43, title: "Other change", state: "open", projectName: "app" });
    getDb().prepare("UPDATE session_prs SET created_at = ? WHERE id = ?").run("2025-01-01", pr.id);
    getDb().prepare("UPDATE session_prs SET created_at = ? WHERE number = ?").run("2026-01-01", 43);
  }
  const config = { projects: [{ name: "app", path: process.cwd() }], personas: [], prWatch: { enabled: true, intervalSeconds: 3600 } } as unknown as TackConfig;
  const prs = await import("../src/projects/prs"), jira = await import("../src/projects/jira");
  const spies = {
    list: spyOn(repositories, "listSessions").mockImplementation(() => [getSession(active.id)!, getSession(held.id)!]),
    refresh: spyOn(prs, "refreshSessionPrs").mockResolvedValue({ ghMissing: false } as never),
    jira: spyOn(jira, "refreshSessionJiraTickets").mockResolvedValue({ unavailable: false } as never),
    open: spyOn(opener, "openUrl").mockImplementation(() => {}),
    copy: spyOn(clipboard, "copyToClipboard").mockResolvedValue(true),
    poll: spyOn(prwatch, "triggerPrWatch").mockResolvedValue({ kind: "signalled", pid: 42 }),
    fix: spyOn(prfix, "setPrFix").mockResolvedValue(undefined as never),
  };
  const output = new PassThrough(); Object.assign(output, { columns, rows, isTTY: false });
  const input = new PassThrough(); Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let raw = "";
  output.on("data", chunk => { raw = chunk.toString(); });
  const app = render(<Dashboard view={view} host={host} config={config} onLaunch={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { input.write(key); await Bun.sleep(40); await app.waitUntilRenderFlush(); };
  await app.waitUntilRenderFlush();
  if (columns < 140) updateState({ layout: "board" });
  await app.waitUntilRenderFlush();
  const text = () => stripVTControlCharacters(raw);
  const cleanup = () => { app.unmount(); Object.values(spies).forEach(spy => spy.mockRestore()); deleteSession(active.id); deleteSession(held.id); };
  return { active, held, pr, url, spies, text, press, cleanup };
}

for (const [columns, rows] of [[80, 24], [50, 14]] as const) {
  test(`each board view fits its own pane at ${columns}x${rows} and shows only its own sessions`, async () => {
    for (const view of ["sessions", "prs", "hold"] as const) {
      const ui = await mount(view, columns, rows);
      try {
        const frame = ui.text(), lines = frame.trimEnd().split("\n");
        expect(lines.length).toBeLessThanOrEqual(rows - 1);
        expect(lines.every(line => Bun.stringWidth(line) <= columns)).toBe(true);
        expect(frame.includes(ui.active.id)).toBe(view !== "hold");
        expect(frame.includes(ui.held.id)).toBe(view === "hold");
        expect(frame).not.toContain("#44 ");
      } finally { ui.cleanup(); }
    }
  });
}

test("board PR shortcuts target the selected PR's session", async () => {
  const ui = await mount("prs", 200, 40, { secondPr: true });
  try {
    await ui.press("j");
    expect(ui.text()).toContain("› #42");
    await ui.press("o"); expect(ui.spies.open).toHaveBeenCalledWith(ui.url);
    await ui.press("c"); expect(ui.spies.copy).toHaveBeenCalledWith(ui.url);
    await ui.press("p"); expect(ui.spies.poll).toHaveBeenCalledWith(ui.active.id, expect.anything(), undefined, { prId: ui.pr.id });
    await ui.press("f"); expect(ui.spies.fix).toHaveBeenCalledWith(ui.active.id, false, expect.anything(), { prId: ui.pr.id });
    await ui.press("S"); expect(ui.text()).toContain("Squash #42 onto main and force-push?");
  } finally { ui.cleanup(); }
});

test("g on a PR selects its session for every view and moves focus to Sessions", async () => {
  const focused: string[] = [];
  const ui = await mount("prs", 120, 30, { host: { focusView: view => { focused.push(view); } } });
  try {
    await ui.press("g");
    expect(focused).toEqual(["sessions"]);
    expect(readState().sessionId).toBe(ui.active.id);
  } finally { ui.cleanup(); }
});

test("tab and shift-tab ask to move focus between panes", async () => {
  const steps: number[] = [];
  const ui = await mount("inbox", 80, 24, { host: { cycleFocus: step => { steps.push(step); } } });
  try {
    await ui.press("\t"); await ui.press("\x1b[Z");
    expect(steps).toEqual([1, -1]);
  } finally { ui.cleanup(); }
});

test("a confirmation zooms the pane that opened it and unzooms after", async () => {
  const zooms: boolean[] = [];
  const ui = await mount("sessions", 120, 30, { host: { setZoom: zoomed => { zooms.push(zoomed); } } });
  try {
    await ui.press("S"); expect(zooms).toEqual([true]);
    await ui.press("x"); expect(zooms).toEqual([true]);
    await ui.press("n"); expect(zooms).toEqual([true, false]);
  } finally { ui.cleanup(); }
});

test("to-dos open in their own dashboard window when the view is inside the dashboard", async () => {
  const opened: string[] = [];
  const ui = await mount("sessions", 120, 30, { host: { openWindow: view => { opened.push(view); return true; } } });
  try {
    await ui.press("l");
    expect(opened).toEqual(["todos"]);
    expect(ui.text()).not.toContain("To-dos");
  } finally { ui.cleanup(); }
});

test("moving in another view moves the Sessions selection without waiting for a poll", async () => {
  const ui = await mount("sessions", 120, 30);
  try {
    updateState({ layout: "list", sessionId: ui.held.id });
    await Bun.sleep(40);
    expect(ui.text().split("\n").find(line => line.includes(ui.held.id) && line.includes("❯"))).toBeDefined();
  } finally { ui.cleanup(); }
});

test("board header stats exclude on-hold sessions while list layouts still count them", async () => {
  const ui = await mount("sessions", 200, 40);
  try {
    const header = () => ui.text().split("\n").find(line => line.includes("Tack ·"))!;
    expect(header()).toContain("Tack · board");
    expect(header()).toContain("· 1 session ·");
    await ui.press("s");
    await ui.press("s");
    expect(header()).toContain("list-only");
    expect(header()).toContain("· 2 sessions ·");
  } finally { ui.cleanup(); }
});

test("board Open PRs follow hold changes on the next refresh", async () => {
  const ui = await mount("prs", 200, 40);
  const refreshed = async () => { await Bun.sleep(1100); await ui.press(""); };
  try {
    expect(ui.text()).not.toContain("#44");
    setSessionStatus(ui.held.id, "active");
    await refreshed();
    expect(ui.text()).toContain("#44");
    setSessionStatus(ui.active.id, "on_hold");
    await refreshed();
    expect(ui.text()).not.toContain("#42");
    expect(ui.text()).toContain("#44");
  } finally { ui.cleanup(); }
});

test("board keeps PR badges visible before a truncated long title and shows the selected URL below", async () => {
  const ui = await mount("prs", 140, 30, { feedback: 2 });
  try {
    const lines = ui.text().split("\n");
    const row = lines.findIndex(line => line.includes("› #42"));
    expect(lines[row]).toContain("⚠ conflicts");
    expect(lines[row]).toContain("CI ✖ failing");
    expect(lines[row]).toContain("2 comments");
    expect(lines[row]).not.toContain("Long title ".repeat(30));
    expect(lines[row + 1]).toContain(ui.url);
  } finally { ui.cleanup(); }
});

test("board pluralizes a single open PR comment", async () => {
  const ui = await mount("prs", 140, 30, { feedback: 1 });
  try {
    const row = ui.text().split("\n").find(line => line.includes("› #42"))!;
    expect(row).toContain("1 comment");
    expect(row).not.toContain("1 comments");
  } finally { ui.cleanup(); }
});

test("the On hold view expands its selected session card", async () => {
  const ui = await mount("hold", 120, 30);
  try {
    await ui.press("j");
    expect(ui.text()).toContain("    no agents");
    expect(ui.text()).toContain("    space expand · o open · S actions");
    await ui.press(" ");
    expect(ui.text()).toContain("└─ PR 44");
  } finally { ui.cleanup(); }
});

test("the Inbox view shows a new prompt and expands it", async () => {
  const ui = await mount("inbox", 100, 30);
  try {
    repositories.setSessionAwaitingInput(ui.active.id, "plan", { kind: "plan", summary: "Review this plan" });
    await Bun.sleep(1100);
    expect(ui.text()).toContain("Review this plan");
    await ui.press(" ");
    expect(ui.text()).toContain("space collapse");
  } finally { ui.cleanup(); }
});

test("a monitor flag is its own Inbox item beside a pending plan, and y approves while x stops it", async () => {
  const runFlags = await import("../src/session/run-flags");
  const ui = await mount("inbox", 100, 40);
  const approve = spyOn(runFlags, "approveRunFlag").mockReturnValue({ agentId: "agt_x", outcome: "continued" });
  const reject = spyOn(runFlags, "rejectRunFlag").mockImplementation(() => {});
  const delegate = spyOn(runFlags, "delegateRunFlag").mockReturnValue({ agentId: "agt_x" });
  try {
    repositories.setSessionAwaitingInput(ui.active.id, "plan", { kind: "plan", summary: "Review this plan" });
    await Bun.sleep(5);
    const flag = repositories.createRunFlag({ sessionId: ui.active.id, agentId: "agt_x", reason: "Reads credentials", severity: "high" });
    await Bun.sleep(1100);
    expect(ui.text()).toContain("Review this plan");
    expect(ui.text()).toContain("monitor flag");
    expect(ui.text()).toContain("Reads credentials");
    await ui.press("k"); await ui.press("j");
    expect(ui.text()).toContain("y approve · x stop");
    await ui.press("y");
    expect(approve).toHaveBeenCalledWith(flag.id);
    await ui.press("x");
    expect(reject).toHaveBeenCalledWith(flag.id);
    await ui.press("f");
    expect(ui.text()).toContain("note for supervisor (optional):");
    await ui.press("Fix this"); await ui.press("\r");
    expect(delegate).toHaveBeenCalledWith(flag.id, "Fix this");
  } finally {
    approve.mockRestore(); reject.mockRestore(); delegate.mockRestore();
    getDb().prepare("DELETE FROM run_flags WHERE session_id = ?").run(ui.active.id);
    ui.cleanup();
  }
});

const headings = { sessions: /^Sessions$/m, prs: /^Open PRs$/m, hold: /^On hold$/m, inbox: /^Inbox$/m } as const;

for (const view of ["sessions", "prs", "hold", "inbox"] as const) {
  test(`the ${view} view leaves its title to the pane border and its keys to the bar inside the dashboard`, async () => {
    const ui = await mount(view, 200, 40, { host: { inDashboard: true } });
    try {
      expect(ui.text()).not.toMatch(headings[view]);
      expect(ui.text()).not.toContain("q quit");
    } finally { ui.cleanup(); }
  });
  test(`the ${view} view keeps its own title outside the dashboard`, async () => {
    const ui = await mount(view, 200, 40);
    try {
      expect(ui.text()).toMatch(headings[view]);
    } finally { ui.cleanup(); }
  });
}

test("the sessions stats line stays in the dashboard pane", async () => {
  const ui = await mount("sessions", 200, 40, { host: { inDashboard: true } });
  try {
    expect(ui.text()).toContain("Tack · board");
  } finally { ui.cleanup(); }
});

test("each board view publishes its own keys for the bar", async () => {
  const published = new Map<string, string[]>();
  for (const view of ["sessions", "hold", "prs", "inbox"] as const) {
    const hints: string[] = [];
    const ui = await mount(view, 200, 40, { host: { inDashboard: true, publishKeys: hint => { hints.push(hint); } } });
    try { published.set(view, hints); } finally { ui.cleanup(); }
  }
  expect(published.get("sessions")).toEqual([KEY_HINT]);
  expect(published.get("hold")).toEqual([HOLD_HINT]);
  expect(published.get("hold")![0]).toContain("h unhold");
  expect(published.get("prs")).toEqual([boardFooterHint("prs", true)]);
  expect(published.get("inbox")).toEqual([INBOX_HINT]);
  for (const hints of published.values()) expect(hints.join()).not.toContain("focus");
});

test("the PR view's published auto-fix label follows the selected PR", async () => {
  const hints: string[] = [];
  const ui = await mount("prs", 200, 40, { secondPr: true, host: { inDashboard: true, publishKeys: hint => { hints.push(hint); } } });
  try {
    getDb().prepare("UPDATE session_prs SET pr_fix_enabled = 0 WHERE id = ?").run(ui.pr.id);
    await Bun.sleep(1100);
    await ui.press("j");
    expect(ui.text()).toContain("› #42");
    expect(hints.at(-1)).toContain("f auto-fix: off→on");
    await ui.press("k");
    expect(hints.at(-1)).toContain("f auto-fix: on→off");
    expect(hints.filter((hint, i) => hint === hints[i - 1])).toEqual([]);
  } finally { ui.cleanup(); }
});

test("a confirmation prompt still shows in the dashboard pane", async () => {
  const ui = await mount("prs", 200, 40, { host: { inDashboard: true } });
  try {
    await ui.press("S");
    expect(ui.text()).toContain("Squash #42 onto main and force-push?");
  } finally { ui.cleanup(); }
});
