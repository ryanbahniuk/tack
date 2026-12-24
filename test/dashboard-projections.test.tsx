import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "./dashboard-view";
import { dashboardLaunchCommand } from "../src/cli/dashboard";
import { footerLines, sessionRow } from "./dashboard-row";
import type { TackConfig } from "../src/config/schema";
import { createSession, deleteSession, getSession, listSessionProjections, updateProjection } from "../src/db";
import { linkProjection } from "../src/projection";
import { withBuiltInConnections } from "../src/publish";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as repositories from "../src/db/repositories";
import * as runner from "../src/projection/runner";
import * as opener from "../src/cli/open-url";
import * as clipboard from "../src/cli/clipboard";

const config = { projects: [], personas: [], connections: withBuiltInConnections([]), projections: { defaultConnection: "local" }, dashboard: { shellInTmux: false, shellAfterEdit: false }, prWatch: { intervalSeconds: 3600, enabled: false } } as unknown as TackConfig;
const URL = "https://claude.ai/artifact/abc";

async function mount(opts: { url?: string | null; file?: boolean; handEdited?: boolean; copyOk?: boolean } = {}) {
  const session = createSession({});
  let id = "";
  if (opts.url !== null) {
    id = linkProjection(config, session.id, opts.url ?? URL).projection.id;
    if (opts.file) {
      const file = join(mkdtempSync(join(tmpdir(), "prj-dash-")), "content.html");
      writeFileSync(file, "<html></html>");
      updateProjection(id, { source_ref: file, hand_edited: opts.handEdited ? 1 : 0 });
    }
  }
  const launches: unknown[] = [];
  const prs = await import("../src/projects/prs");
  const jira = await import("../src/projects/jira");
  const spies = {
    list: spyOn(repositories, "listSessions").mockImplementation(() => [getSession(session.id)!]),
    prs: spyOn(prs, "refreshSessionPrs").mockResolvedValue({ ghMissing: true } as never),
    jira: spyOn(jira, "refreshSessionJiraTickets").mockResolvedValue({ unavailable: false } as never),
    run: spyOn(runner, "spawnProjectionRun").mockImplementation((() => {}) as never),
    open: spyOn(opener, "openUrl").mockImplementation(() => {}),
    copy: spyOn(clipboard, "copyToClipboard").mockResolvedValue(opts.copyOk ?? true),
  };
  const output = new PassThrough();
  Object.assign(output, { columns: 400, rows: 60, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame += stripVTControlCharacters(chunk.toString()); });
  const app = render(<Dashboard config={config} onLaunch={(l) => launches.push(l)} />, {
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
  const open = async (key?: string) => { await press("S"); await press("D"); if (key) await press(key); };
  return { id: session.id, projectionId: id, press, open, launches, spies, frame: () => frame, cleanup };
}

test("D lists the session's projections and esc closes the menu", async () => {
  const ui = await mount();
  try {
    await ui.open();
    expect(ui.frame()).toContain(`Projections · ${ui.id}`);
    expect(ui.frame()).toContain(`claude-artifact  ${ui.projectionId}`);
    expect(ui.frame()).toContain("n new · r refresh · e edit · p republish · o open · c copy · x unlink");
    await ui.press("\u001b");
    expect(ui.frame()).toContain("cancelled");
    expect(sessionRow(ui.frame(), ui.id)).toBeDefined();
    expect(ui.frame()).not.toContain(`Projections · ${ui.id}`);
  } finally { ui.cleanup(); }
});

test("n picks a connection, confirms, then starts a detached create", async () => {
  const ui = await mount({ url: null });
  try {
    await ui.open("n");
    for (const row of ["1  claude-artifact", "2  confluence", "3  google-doc", "4  local", "default"]) expect(ui.frame()).toContain(row);
    await ui.press("3");
    expect(ui.frame()).toContain(`Generate a projection of ${ui.id} and publish it to Google Doc (private)? (y/N)`);
    await ui.press("y");
    expect(ui.spies.run).toHaveBeenCalledWith({ action: "create", sessionId: ui.id, connection: "google-doc" });
  } finally { ui.cleanup(); }
});

test("r confirms before regenerating; n spawns nothing", async () => {
  const ui = await mount({ file: true });
  try {
    await ui.open("r");
    expect(ui.frame()).toContain(`Regenerate ${ui.projectionId} and publish it to Claude Artifact (private)? (y/N)`);
    await ui.press("n");
    expect(ui.spies.run).not.toHaveBeenCalled();
    await ui.open("r");
    await ui.press("y");
    expect(ui.spies.run).toHaveBeenCalledWith({ action: "refresh", sessionId: ui.id, projectionId: ui.projectionId });
  } finally { ui.cleanup(); }
});

test("refreshing a hand-edited projection asks to overwrite and passes force", async () => {
  const ui = await mount({ file: true, handEdited: true });
  try {
    await ui.open();
    expect(ui.frame()).toContain("✎");
    await ui.press("r");
    expect(ui.frame()).toContain("overwrite hand edits? (y/N)");
    await ui.press("y");
    expect(ui.spies.run).toHaveBeenCalledWith({ action: "refresh", sessionId: ui.id, projectionId: ui.projectionId, force: true });
  } finally { ui.cleanup(); }
});

test("p confirms then republishes without regenerating", async () => {
  const ui = await mount({ file: true });
  try {
    await ui.open("p");
    await ui.press("y");
    expect(ui.spies.run).toHaveBeenCalledWith({ action: "publish", sessionId: ui.id, projectionId: ui.projectionId });
  } finally { ui.cleanup(); }
});

test("e hands the terminal to tack projection edit", async () => {
  const ui = await mount({ file: true });
  try {
    await ui.open("e");
    expect(ui.launches).toEqual([{ kind: "projectionEdit", projectionId: ui.projectionId }]);
    expect(dashboardLaunchCommand(ui.launches[0] as never).args.slice(-3)).toEqual(["projection", "edit", ui.projectionId]);
  } finally { ui.cleanup(); }
});

test("a linked projection has nothing to edit until refreshed", async () => {
  const ui = await mount();
  try {
    await ui.open("e");
    expect(ui.frame()).toContain("has no local content");
    expect(ui.launches).toEqual([]);
  } finally { ui.cleanup(); }
});

test("o opens and c copies the projection URL", async () => {
  const ui = await mount();
  try {
    await ui.open("o");
    expect(ui.spies.open).toHaveBeenCalledWith(URL);
    await ui.open("c");
    expect(ui.spies.copy).toHaveBeenCalledWith(URL);
    expect(sessionRow(ui.frame(), ui.id)).toContain("✔ copied projection link");
  } finally { ui.cleanup(); }
});

test("x confirms before unlinking", async () => {
  const ui = await mount();
  try {
    await ui.open("x");
    expect(ui.frame()).toContain(`Unlink ${ui.projectionId}?`);
    await ui.press("y");
    expect(listSessionProjections(ui.id)).toEqual([]);
  } finally { ui.cleanup(); }
});
