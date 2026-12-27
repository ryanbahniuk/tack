import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "./dashboard-view";
import type { TackConfig } from "../src/config/schema";
import { createSession, deleteSession, getSession } from "../src/db";
import * as repositories from "../src/db/repositories";
import { updateState } from "../src/dashboard/state";
import { footerLines, sessionRow } from "./dashboard-row";

async function mount(opts: { config?: TackConfig | null; initialNotice?: string; ghMissing?: boolean }) {
  const sessions = [createSession({ title: "first" }), createSession({ title: "second" })];
  const prs = await import("../src/projects/prs");
  const jira = await import("../src/projects/jira");
  const spies = [
    spyOn(repositories, "listSessions").mockImplementation(() => sessions.map(s => getSession(s.id)!)),
    spyOn(prs, "refreshSessionPrs").mockResolvedValue({ ghMissing: opts.ghMissing ?? false } as never),
    spyOn(jira, "refreshSessionJiraTickets").mockResolvedValue({ tickets: [], skipped: [], unavailable: false } as never),
  ];
  const output = new PassThrough();
  Object.assign(output, { columns: 120, rows: 30, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  const app = render(<Dashboard config={opts.config ?? null} initialNotice={opts.initialNotice} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  await app.waitUntilRenderFlush();
  if (opts.ghMissing) updateState({ ghMissing: true });
  await new Promise(resolve => setTimeout(resolve, 25));
  const press = async (key: string) => {
    input.write(key);
    await new Promise(resolve => setTimeout(resolve, 25));
    await app.waitUntilRenderFlush();
  };
  const lines = () => frame.trimEnd().split("\n");
  const paneLines = () => lines().map(line => line.replace(/^│/, "").replace(/│$/, "").trimEnd());
  const cleanup = () => {
    app.unmount();
    spies.forEach(s => s.mockRestore());
    sessions.forEach(s => deleteSession(s.id));
  };
  return { ids: sessions.map(s => s.id), press, frame: () => frame, lines, paneLines, cleanup };
}

test("a session-scoped status renders on that session's row and stays there when the cursor moves away", async () => {
  const ui = await mount({});
  try {
    const [first, second] = [...ui.lines().filter(l => /[●○] ses_/.test(l)).map(l => l.match(/ses_\w+/)![0])];
    await ui.press("p");
    expect(sessionRow(ui.frame(), first!)).toContain("no PRs yet");
    expect(sessionRow(ui.frame(), second!)).not.toContain("no PRs yet");
    await ui.press("j");
    expect(sessionRow(ui.frame(), first!)).toMatch(/^  [●○] .*no PRs yet/);
    expect(footerLines(ui.frame()).join("\n")).not.toContain("no PRs yet");
  } finally { ui.cleanup(); }
});

test("a global status renders directly under the header, never in the footer", async () => {
  const ui = await mount({ initialNotice: "config unchanged" });
  try {
    expect(ui.lines()[0]).toStartWith("Tack ·");
    expect(ui.paneLines()[1]).toBe("config unchanged");
    expect(footerLines(ui.frame()).join("\n")).not.toContain("config unchanged");
    await ui.press("S");
    await ui.press("q");
    expect(ui.paneLines()[1]).toBe("cancelled");
    expect(footerLines(ui.frame())[0]).toStartWith("s layout");
  } finally { ui.cleanup(); }
});

test("a gh warning from the launcher shows as a persistent error under the header instead of in the footer", async () => {
  const config = { projects: [], personas: [], prWatch: { intervalSeconds: 3600, enabled: false } } as unknown as TackConfig;
  const ui = await mount({ config, ghMissing: true });
  try {
    expect(ui.paneLines()[1]).toBe("✖ gh not found — PR status not updating");
    expect(footerLines(ui.frame()).join("\n")).not.toContain("gh not found");
  } finally { ui.cleanup(); }
});
