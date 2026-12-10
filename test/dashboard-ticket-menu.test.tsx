import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "../src/cli/dashboard";
import { footerLines, sessionRow } from "./dashboard-row";
import type { TackConfig } from "../src/config/schema";
import {
  createSession, deleteSession, getSession, getSessionPr, listSessionPrs, setSessionPrFixEnabled,
  setSessionPrFixEnabledForPr, upsertSessionJiraTicket, upsertSessionPr,
} from "../src/db";
import * as repositories from "../src/db/repositories";
import * as opener from "../src/cli/open-url";
import * as clipboard from "../src/cli/clipboard";
import * as prwatch from "../src/prwatch/watch";
import * as review from "../src/session/review";
import * as jirawatch from "../src/jirawatch/watch";

const URL_BASE = "https://github.com/acme/app/pull";

async function mount(opts: { prs: number; copyOk?: boolean; personas?: string[]; sessionFixOff?: boolean; prFixOff?: number[]; empty?: boolean; jira?: boolean; ticket?: boolean; tickets?: { key: string; status: string; statusCategory: string; title?: string }[] }) {
  const config = {
    projects: [], personas: (opts.personas ?? []).map(name => ({ name, description: name })),
    readme: { publisher: "local" }, prWatch: { intervalSeconds: 3600, enabled: true },
    ...(opts.jira ? { jira: { siteUrl: "https://example.atlassian.net", watch: { mode: "evaluate" } } } : {}),
  } as unknown as TackConfig;
  const session = createSession({});
  if (opts.ticket) upsertSessionJiraTicket({ sessionId: session.id, key: "MISSION-7", status: "To Do", statusCategory: "new" });
  for (const t of opts.tickets ?? []) upsertSessionJiraTicket({ sessionId: session.id, ...t });
  for (let n = 1; n <= opts.prs; n++)
    upsertSessionPr({ sessionId: session.id, url: `${URL_BASE}/${n}`, number: n, title: `Change ${n}`, state: "open", projectName: "app", headBranch: `b${n}` });
  const prRows = listSessionPrs(session.id).sort((a, b) => a.number! - b.number!);
  // Flags are set before the first render; the dashboard only re-snapshots every second.
  if (opts.sessionFixOff) setSessionPrFixEnabled(session.id, false);
  for (const n of opts.prFixOff ?? []) setSessionPrFixEnabledForPr(prRows[n - 1]!.id, false);
  const prs = await import("../src/projects/prs");
  const jira = await import("../src/projects/jira");
  const spies = {
    list: spyOn(repositories, "listSessions").mockImplementation(() => opts.empty ? [] : [getSession(session.id)!]),
    prs: spyOn(prs, "refreshSessionPrs").mockResolvedValue({ ghMissing: true } as never),
    jira: spyOn(jira, "refreshSessionJiraTickets").mockResolvedValue({ unavailable: false } as never),
    open: spyOn(opener, "openUrl").mockImplementation(() => {}),
    copy: spyOn(clipboard, "copyToClipboard").mockResolvedValue(opts.copyOk ?? true),
    trigger: spyOn(prwatch, "triggerPrWatch").mockResolvedValue({ kind: "signalled", pid: 42 }),
    review: spyOn(review, "startRemoteReview").mockReturnValue({ persona: "strict", reviews: [{}] } as never),
    jiraPass: spyOn(jirawatch, "jiraWatchPass").mockResolvedValue(true),
    jiraSpawn: spyOn(jirawatch, "spawnJiraWatcher").mockImplementation(() => undefined as never),
  };
  const output = new PassThrough();
  Object.assign(output, { columns: 400, rows: 60, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame += stripVTControlCharacters(chunk.toString()); });
  const app = render(<Dashboard config={config} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  await app.waitUntilRenderFlush();
  await app.waitUntilRenderFlush();
  await app.waitUntilRenderFlush();
  const press = async (key: string) => {
    frame = "";
    input.write(key);
    await new Promise(resolve => setTimeout(resolve, 25));
    await app.waitUntilRenderFlush();
  };
  const cleanup = () => {
    app.unmount();
    Object.values(spies).forEach(s => s.mockRestore());
    deleteSession(session.id);
  };
  const initial = frame;
  return { id: session.id, prs: prRows, config, press, spies, frame: () => frame, initial, cleanup };
}

test("ticket actions refuse empty tickets, browse and cancel", async () => {
  const ui = await mount({ prs: 0 });
  try {
    await ui.press("t"); expect(ui.frame()).toContain(`Ticket actions · ${ui.id}`);
    expect(ui.frame()).toContain("Open this session's tickets in the browser (0)");
    await ui.press("o"); expect(sessionRow(ui.frame(), ui.id)).toContain("no tickets yet");
    await ui.press("t"); await ui.press("q"); expect(ui.frame()).toContain("cancelled");
    await ui.press("t"); await ui.press("t"); expect(ui.frame()).toContain("Jira tickets");
  } finally { ui.cleanup(); }
});

test("ticket actions work without a session and in insights", async () => {
  const ui = await mount({ prs: 0, empty: true });
  try {
    await ui.press("s"); await ui.press("s"); await ui.press("s"); await ui.press("t");
    expect(ui.frame()).toContain("Ticket actions");
    await ui.press("o"); expect(ui.frame()).toContain("select a session to open its tickets");
    await ui.press("t"); await ui.press("c"); expect(ui.frame()).toContain("polling Jira");
  } finally { ui.cleanup(); }
});

test("ticket check on a session without tickets still polls Jira and says so on the row", async () => {
  const ui = await mount({ prs: 0, jira: true });
  try {
    ui.spies.jira.mockClear();
    await ui.press("t"); await ui.press("c");
    expect(ui.spies.jira).toHaveBeenCalledWith(ui.config, [ui.id]);
    expect(sessionRow(ui.frame(), ui.id)).toContain("no linked tickets");
    expect(ui.spies.jiraPass).not.toHaveBeenCalled();
  } finally { ui.cleanup(); }
});

test("ticket check polls Jira first, then rechecks the selected session without refetching it", async () => {
  const ui = await mount({ prs: 0, jira: true, ticket: true });
  try {
    const polled = { tickets: [], skipped: [], unavailable: false };
    ui.spies.jira.mockClear();
    ui.spies.jira.mockResolvedValue(polled);
    let pollsBeforePass = -1;
    let refreshed: unknown;
    ui.spies.jiraPass.mockImplementation(async (_id, cfg, options) => {
      pollsBeforePass = ui.spies.jira.mock.calls.length;
      refreshed = await options?.refresh?.(cfg, [ui.id]);
      return true;
    });
    await ui.press("t"); await ui.press("c");
    expect(pollsBeforePass).toBe(1);
    expect(ui.spies.jira).toHaveBeenCalledTimes(1);
    expect(ui.spies.jiraPass).toHaveBeenCalledWith(ui.id, ui.config, expect.objectContaining({ recheck: true }));
    expect(refreshed).toBe(polled);
    expect(sessionRow(ui.frame(), ui.id)).toContain("PRs not all merged/closed yet");
  } finally { ui.cleanup(); }
});

test("ticket check skips the recheck when Jira is unavailable", async () => {
  const ui = await mount({ prs: 0, jira: true, ticket: true });
  try {
    ui.spies.jira.mockResolvedValue({ tickets: [], skipped: [], unavailable: true });
    await ui.press("t"); await ui.press("c");
    expect(ui.spies.jira).toHaveBeenCalled();
    expect(ui.spies.jiraPass).not.toHaveBeenCalled();
  } finally { ui.cleanup(); }
});

test("ticket check during an in-flight poll says so and skips the recheck", async () => {
  const ui = await mount({ prs: 0, jira: true, ticket: true });
  try {
    ui.spies.jira.mockImplementation(() => new Promise(() => {}));
    await ui.press("t"); await ui.press("c");
    await ui.press("t"); await ui.press("c");
    expect(ui.frame()).toContain("Jira poll already in progress");
    expect(ui.spies.jiraPass).not.toHaveBeenCalled();
  } finally { ui.cleanup(); }
});

test("p in the ticket menu no longer polls Jira", async () => {
  const ui = await mount({ prs: 0, jira: true, ticket: true });
  try {
    ui.spies.jira.mockClear();
    await ui.press("t");
    expect(ui.frame()).not.toContain("Poll Jira now");
    await ui.press("p");
    expect(ui.spies.jira).not.toHaveBeenCalled();
    expect(ui.frame()).not.toContain("polling Jira");
  } finally { ui.cleanup(); }
});

test("ticket menu lists each linked ticket with its status glyph and status", async () => {
  const ui = await mount({ prs: 0, tickets: [
    { key: "MISSION-1", status: "To Do", statusCategory: "new", title: "First thing" },
    { key: "MISSION-2", status: "In Review", statusCategory: "indeterminate" },
    { key: "MISSION-3", status: "Done", statusCategory: "done" },
  ] });
  try {
    await ui.press("t");
    expect(ui.frame()).toContain("MISSION-1 ○ To Do  First thing");
    expect(ui.frame()).toContain("MISSION-2 ● In Review");
    expect(ui.frame()).toContain("MISSION-3 ✔ Done");
  } finally { ui.cleanup(); }
});

test("ticket menu hint names the o/t/c actions", async () => {
  const ui = await mount({ prs: 0 });
  try {
    await ui.press("t");
    expect(ui.frame()).toContain("o/t/c");
    expect(ui.frame()).not.toContain("o/t/p");
  } finally { ui.cleanup(); }
});

test("ticket menu caps its ticket list to the terminal height and counts the rest", async () => {
  const tickets = Array.from({ length: 80 }, (_, i) => ({ key: `MISSION-${i + 1}`, status: "To Do", statusCategory: "new" }));
  const ui = await mount({ prs: 0, tickets });
  try {
    await ui.press("t");
    expect(ui.frame()).toContain("MISSION-1 ○ To Do");
    expect(ui.frame()).not.toContain("MISSION-80 ");
    expect(ui.frame()).toMatch(/\+\d+ more/);
  } finally { ui.cleanup(); }
});
