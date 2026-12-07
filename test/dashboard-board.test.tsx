import { expect, spyOn, test } from "bun:test";
import React from "react";
import chalk from "chalk";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "../src/cli/dashboard";
import type { TackConfig } from "../src/config/schema";
import { createSession, deleteSession, getDb, getSession, listSessionPrs, setSessionStatus, upsertSessionPr } from "../src/db";
import * as repositories from "../src/db/repositories";
import * as opener from "../src/cli/open-url";
import * as clipboard from "../src/cli/clipboard";
import * as prwatch from "../src/prwatch/watch";
import * as tmux from "../src/session/tmux";
import * as prfix from "../src/session/pr-fix";

async function mount(columns: number, rows: number, secondPr = false, feedback = 0) {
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
    nav: spyOn(tmux, "tmuxPaneNavKeys").mockReturnValue({ prefix: "C-a", left: "h", right: "l", up: "k", down: "j", lines: {} }),
    install: spyOn(tmux, "installDashboardPaneNav").mockReturnValue(false),
    list: spyOn(repositories, "listSessions").mockImplementation(() => [getSession(active.id)!, getSession(held.id)!]),
    refresh: spyOn(prs, "refreshSessionPrs").mockResolvedValue({ ghMissing: false } as never),
    jira: spyOn(jira, "refreshSessionJiraTickets").mockResolvedValue({ unavailable: false } as never),
    open: spyOn(opener, "openUrl").mockImplementation(() => {}),
    copy: spyOn(clipboard, "copyToClipboard").mockResolvedValue(true),
    poll: spyOn(prwatch, "triggerPrWatch").mockResolvedValue({ kind: "signalled", pid: 42 }),
    fix: spyOn(prfix, "setPrFix").mockResolvedValue(undefined as never),
  };
  const level = chalk.level; chalk.level = 1;
  const output = new PassThrough(); Object.assign(output, { columns, rows, isTTY: false });
  const input = new PassThrough(); Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let raw = "";
  output.on("data", chunk => { raw = chunk.toString(); });
  const app = render(<Dashboard config={config} onLaunch={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { input.write(key); await Bun.sleep(40); await app.waitUntilRenderFlush(); };
  await app.waitUntilRenderFlush();
  for (let i = 0; i < (columns < 140 ? 3 : 0); i++) await press("s");
  const text = () => stripVTControlCharacters(raw);
  const colors = () => raw.split("\n").filter(line => line.includes("╭")).map(line => {
    const parts = line.split("╭");
    return parts.slice(0, -1).map(part => part.includes("\x1b[36m") ? "cyan" : "dim");
  });
  const cleanup = () => { app.unmount(); Object.values(spies).forEach(spy => spy.mockRestore()); chalk.level = level; deleteSession(active.id); deleteSession(held.id); };
  return { active, held, pr, url, spies, text, colors, press, cleanup };
}

for (const [columns, rows] of [[80, 24], [140, 40], [200, 50]] as const) {
  test(`${columns >= 140 ? "opens on board with Inbox and" : "board"} tiles and focus at ${columns}x${rows}`, async () => {
    const ui = await mount(columns, rows);
    try {
      const frame = ui.text(), lines = frame.split("\n");
      expect(lines.length).toBeLessThanOrEqual(rows - 1);
      expect(lines.every(line => Bun.stringWidth(line) <= columns)).toBe(true);
      expect(frame).toContain("Tack · board");
      if (columns >= 140) expect(frame).toContain("No prompts awaiting input.");
      const sessions = lines.findIndex(line => line.includes("Sessions"));
      const prs = lines.findIndex(line => line.includes("Open PRs"));
      const hold = lines.findIndex(line => line.includes("On hold"));
      expect(sessions).toBeLessThan(prs); expect(prs).toBeLessThan(hold);
      expect(lines.slice(sessions, prs).join("\n")).toContain(ui.active.id);
      expect(lines.slice(sessions, prs).join("\n")).not.toContain(ui.held.id);
      expect(lines.slice(prs, hold).join("\n")).toContain("#42");
      expect(lines.slice(hold).join("\n")).toContain(ui.held.id);
      expect(lines.slice(hold).join("\n")).not.toContain("#42");
      expect(frame).not.toContain("#44");
      expect(ui.colors()[0]![0]).toBe("cyan");
      await ui.press("\x01j");
      expect(ui.colors()[1]![0]).toBe("cyan");
      expect(ui.text()).toContain("auto-fix: on→off");
      await ui.press("\x01j"); expect(ui.colors()[2]![0]).toBe("cyan");
      await ui.press("\x01k"); expect(ui.colors()[1]![0]).toBe("cyan");
      if (columns >= 140) {
        await ui.press("\x01l"); expect(ui.colors()[0]![1]).toBe("cyan");
        await ui.press("\x01h"); expect(ui.colors()[1]![0]).toBe("cyan");
      }
      await ui.press("\t"); expect(ui.colors()[2]![0]).toBe("cyan");
      await ui.press("\x1b[Z"); expect(ui.colors()[1]![0]).toBe("cyan");
      await ui.press("g"); expect(ui.colors()[0]![0]).toBe("cyan");
      expect(ui.text().split("\n").find(line => line.includes(ui.active.id) && line.includes("❯"))).toContain("❯");
    } finally { ui.cleanup(); }
  });
}

test("board PR shortcuts target the selected PR's session", async () => {
  const ui = await mount(200, 50, true);
  try {
    await ui.press("\t");
    await ui.press("j");
    expect(ui.text()).toContain("› #42");
    await ui.press("o"); expect(ui.spies.open).toHaveBeenCalledWith(ui.url);
    await ui.press("c"); expect(ui.spies.copy).toHaveBeenCalledWith(ui.url);
    await ui.press("p"); expect(ui.spies.poll).toHaveBeenCalledWith(ui.active.id, expect.anything(), undefined, { prId: ui.pr.id });
    await ui.press("f"); expect(ui.spies.fix).toHaveBeenCalledWith(ui.active.id, false, expect.anything(), { prId: ui.pr.id });
    await ui.press("S"); expect(ui.text()).toContain("Squash #42 onto main and force-push?");
  } finally { ui.cleanup(); }
});

test("board header stats exclude on-hold sessions while list layouts still count them", async () => {
  const ui = await mount(200, 50);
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
  const ui = await mount(200, 50);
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
    setSessionStatus(ui.held.id, "on_hold");
    await refreshed();
    expect(ui.text()).not.toContain("#44");
  } finally { ui.cleanup(); }
});

test("board keeps PR badges visible before a truncated long title and shows the selected URL below", async () => {
  const ui = await mount(140, 40, false, 2);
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
  const ui = await mount(140, 40, false, 1);
  try {
    const row = ui.text().split("\n").find(line => line.includes("› #42"))!;
    expect(row).toContain("1 comment");
    expect(row).not.toContain("1 comments");
  } finally { ui.cleanup(); }
});

test("focused On hold tile grows to fit its session card", async () => {
  const ui = await mount(200, 50);
  try {
    await ui.press("\t");
    await ui.press("\t");
    const held = ui.text().split("\n").slice(ui.text().split("\n").findIndex(line => line.includes("On hold"))).join("\n");
    expect(held).toContain(ui.held.id);
    expect(held).toContain("    no agents");
    expect(held).toContain("    space expand · o open · v agents");
    await ui.press(" ");
    expect(ui.text()).toContain("└─ PR 44");
  } finally { ui.cleanup(); }
});

test("space in the Inbox expands its item without expanding the session card", async () => {
  const ui = await mount(200, 50);
  try {
    repositories.setSessionAwaitingInput(ui.active.id, "plan", { kind: "plan", summary: "Review this plan" });
    await Bun.sleep(1100);
    await ui.press("\x01l");
    expect(ui.text()).toContain("Review this plan");
    await ui.press(" ");
    expect(ui.text()).toContain("space collapse");
    await ui.press("\x01h");
    expect(ui.text()).toContain("space expand · o open · v agents");
  } finally { ui.cleanup(); }
});
