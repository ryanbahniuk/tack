import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { Dashboard } from "../src/cli/dashboard";
import { sessionRow } from "./dashboard-row";
import type { TackConfig } from "../src/config/schema";
import { createSession, deleteSession, getSession, listSessionDocuments } from "../src/db";
import * as repositories from "../src/db/repositories";
import * as opener from "../src/cli/open-url";
import { linkSessionDocument } from "../src/session/documents";

const config = { projects: [], personas: [], readme: { publisher: "local" }, prWatch: { intervalSeconds: 3600, enabled: false } } as unknown as TackConfig;

async function mount(columns: number) {
  const session = createSession({});
  const prs = await import("../src/projects/prs");
  const jira = await import("../src/projects/jira");
  const spies = {
    list: spyOn(repositories, "listSessions").mockImplementation(() => [getSession(session.id)!]),
    prs: spyOn(prs, "refreshSessionPrs").mockResolvedValue({ ghMissing: true } as never),
    jira: spyOn(jira, "refreshSessionJiraTickets").mockResolvedValue({ unavailable: false } as never),
    open: spyOn(opener, "openUrl").mockImplementation(() => {}),
  };
  const output = new PassThrough();
  Object.assign(output, { columns, rows: 60, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame += stripVTControlCharacters(chunk.toString()); });
  const start = async () => {
    const app = render(<Dashboard config={config} onLaunch={() => {}} />, {
      stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    for (let i = 0; i < 3; i++) await app.waitUntilRenderFlush();
    return app;
  };
  let app: Awaited<ReturnType<typeof start>> | null = null;
  const press = async (key: string) => {
    frame = "";
    input.write(key);
    await new Promise(resolve => setTimeout(resolve, 25));
    await app!.waitUntilRenderFlush();
  };
  const type = async (text: string) => { for (const ch of text) await press(ch); };
  return {
    id: session.id,
    spies,
    frame: () => frame,
    press,
    type,
    async start() { app = await start(); },
    cleanup() { app?.unmount(); Object.values(spies).forEach(s => s.mockRestore()); deleteSession(session.id); },
  };
}

function seed(sessionId: string) {
  const dir = mkdtempSync(join(tmpdir(), "tack-dash-docs-"));
  const path = join(dir, "brief.pdf");
  writeFileSync(path, "%PDF");
  const file = linkSessionDocument({ sessionId, input: path, addedBy: "human" }).document;
  const page = linkSessionDocument({ sessionId, input: "https://acme.atlassian.net/wiki/spaces/E/pages/1", title: "Design", addedBy: "human" }).document;
  return { file, page };
}

for (const [layout, columns] of [["list", 120], ["board", 400]] as const) {
  test(`${layout} layout shows the docs rollup and one DOC line per document for the selected session`, async () => {
    const ui = await mount(columns);
    try {
      const { file } = seed(ui.id);
      await ui.start();
      await ui.press(" ");
      expect(sessionRow(ui.frame(), ui.id)).toContain("📄 2 docs");
      expect(ui.frame()).toContain(`└─ DOC file brief.pdf  ${file.local_ref!.slice(0, 60)}`);
      expect(ui.frame()).toContain("└─ DOC confluence Design  https://acme.atlassian.net/wiki/spaces/E/pages/1");
    } finally { ui.cleanup(); }
  });
}

test("S → L lists documents; o opens the selected one, a links a new one and x removes after a confirm", async () => {
  const ui = await mount(120);
  try {
    const { file, page } = seed(ui.id);
    await ui.start();
    await ui.press("S");
    expect(ui.frame()).toContain("L  Documents… (2)");
    await ui.press("L");
    expect(ui.frame()).toContain(`Documents · ${ui.id}`);
    expect(ui.frame()).toContain("j/k move · a add · o/enter open · x remove · esc/q close");
    await ui.press("o");
    expect(ui.spies.open).toHaveBeenLastCalledWith(file.local_ref!);
    await ui.press("j");
    await ui.press("\r");
    expect(ui.spies.open).toHaveBeenLastCalledWith(page.source);

    await ui.press("a");
    expect(ui.frame()).toContain("Add document (URL or file path):");
    await ui.type("/no/such/file.pdf");
    await ui.press("\r");
    expect(ui.frame()).toContain("No such file: /no/such/file.pdf");
    await ui.press("a");
    await ui.type("https://docs.google.com/document/d/q/edit");
    await ui.press("\r");
    expect(ui.frame()).toContain("linked docs.google.com");
    expect(ui.frame()).toContain("google     docs.google.com  https://docs.google.com/document/d/q/edit");
    expect(listSessionDocuments(ui.id).map(d => d.kind)).toEqual(["file", "confluence", "google"]);

    await ui.press("x");
    expect(ui.frame()).toContain(`Remove document docs.google.com from ${ui.id}? (y/N)`);
    await ui.press("n");
    expect(listSessionDocuments(ui.id)).toHaveLength(3);
    await ui.press("k");
    await ui.press("x");
    expect(ui.frame()).toContain("Remove document Design");
    await ui.press("y");
    expect(listSessionDocuments(ui.id).map(d => d.kind)).toEqual(["file", "google"]);
    expect(ui.frame()).toContain("removed document Design");
    await ui.press("\u001b");
    expect(ui.frame()).not.toContain(`Documents · ${ui.id}`);
  } finally { ui.cleanup(); }
});

test("selected session hides connector runs while counting their cost and activity", async () => {
  const ui = await mount(120);
  try {
    for (let i = 1; i <= 5; i++) repositories.insertConnectorRun({ id: `cn_dash_${i}`, sessionId: ui.id, connector: `connector_${i}`, mode: "read", model: "claude", taskRef: "", transcriptRef: "" });
    repositories.finishConnectorRun("cn_dash_1", { status: "done", outputRef: "", cost: 1.25, costSource: "reported", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    await ui.start();
    const frame = ui.frame();
    expect(frame).not.toContain("CONNECTOR");
    expect(frame).not.toContain("more connector runs");
    expect(sessionRow(frame, ui.id)).toContain("$1.25");
    expect(sessionRow(frame, ui.id)).toContain("working");
  } finally { ui.cleanup(); }
});
