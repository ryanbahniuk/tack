import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "./dashboard-view";
import { dashboardBodyHeight, windowSessionLines, wrapFooter } from "../src/cli/dashboard";
import { createAgent, createSession, deleteSession, setAgentStatus, upsertSessionPr } from "../src/db";
import * as repositories from "../src/db/repositories";
import { REPAINT, REPAINT_DELAY_MS } from "../src/cli/views/hooks";

test("body budget reserves the header, wrapped footer, margin and a spare row", () => {
  expect(dashboardBodyHeight(30, 160, ["x".repeat(180)])).toBe(25);
  expect(dashboardBodyHeight(30, 160, ["notice", "gh missing", "jira unavailable", "x".repeat(180)])).toBe(22);
  expect(dashboardBodyHeight(4, 10, ["x".repeat(100)])).toBe(0);
  expect(wrapFooter("hello world", 8)).toEqual(["hello", "world"]);
  expect(wrapFooter("界界界", 4)).toEqual(["界界", "界"]);
});

test("session window keeps every cursor visible with bounded expanded detail and indicators", () => {
  for (const height of [1, 2, 3, 5, 10, 30]) {
    for (let cursor = 0; cursor < 40; cursor++) {
      const counts = Array.from({ length: 40 }, (_, i) => i === cursor ? 20 : 1);
      const window = windowSessionLines(counts, cursor, height);
      expect(window.start).toBeLessThanOrEqual(cursor);
      expect(window.end).toBeGreaterThan(cursor);
      expect(window.end - window.start + Number(window.above > 0) + Number(window.below > 0)).toBeLessThanOrEqual(height);
      if (height >= 3 && height <= 10 && cursor > 0 && cursor < 39) {
        expect(window.above).toBeGreaterThan(0);
        expect(window.below).toBeGreaterThan(0);
      }
    }
  }
  expect(windowSessionLines([1, 3, 1], 1, 5)).toEqual({ start: 0, end: 5, above: 0, below: 0 });
  expect(windowSessionLines([1, 20, 1], 1, 0).end).toBe(1);
});

test("short sessions view fits every frame while navigating overflowing sessions", async () => {
  const sessions = Array.from({ length: 45 }, () => createSession({ title: "A long session title ".repeat(20) }));
  for (let i = 0; i < 35; i++) {
    const agent = createAgent({ sessionId: sessions[0]!.id, projectName: "test" });
    setAgentStatus(agent.id, "done");
  }
  upsertSessionPr({ sessionId: sessions[0]!.id, url: "https://example.com/a/very/long/pr/url", state: "merged", number: 30 });
  const list = spyOn(repositories, "listSessions").mockReturnValue(sessions);
  const output = new PassThrough() as PassThrough & { columns: number; rows: number };
  Object.assign(output, { columns: 160, rows: 30, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  const frames: { text: string; rows: number }[] = [];
  output.on("data", chunk => {
    frame = chunk.toString();
    frames.push({ text: stripVTControlCharacters(frame).trimEnd(), rows: output.rows });
  });
  const app = render(<Dashboard config={null} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const checkFrame = () => {
    const text = stripVTControlCharacters(frame).trimEnd();
    expect(text.split("\n").slice(0, 2).join(" ")).toContain("Tack ·");
    expect(text.split("\n").length).toBeLessThanOrEqual(output.rows - 1);
    expect(text.includes("q quit") || text.includes("(y/N)")).toBe(true);
    return text;
  };
  const press = async (key: string) => {
    frame = "";
    input.write(key);
    await new Promise(resolve => setTimeout(resolve, 25));
    await app.waitUntilRenderFlush();
    return checkFrame();
  };
  try {
    await app.waitUntilRenderFlush();
    const first = checkFrame();
    expect(first).toContain(`❯ ● ${sessions[0]!.id}`);
    const visible = sessions.filter(session => first.includes(session.id)).length;
    expect(first).toContain(`↓ ${sessions.length - visible} more`);
    await press("s");
    for (let i = 0; i < 25; i++) await press("j");
    const middle = await press("j");
    expect(middle).toContain(`❯ ○ ${sessions[26]!.id}`);
    expect(middle).toContain("↑");
    expect(middle).toContain("↓");
    expect(await press("d")).toContain("Delete");
    await press("n");
    frame = "";
    Object.assign(output, { columns: 40, rows: 12 });
    output.emit("resize");
    await new Promise(resolve => setTimeout(resolve, 25));
    await app.waitUntilRenderFlush();
    checkFrame();
    for (const rendered of frames) {
      expect(rendered.text.split("\n").slice(0, 2).join(" ")).toContain("Tack ·");
      expect(rendered.text.split("\n").length).toBeLessThanOrEqual(rendered.rows - 1);
    }
  } finally {
    app.unmount();
    list.mockRestore();
    for (const session of sessions) deleteSession(session.id);
  }
});

test("narrow sessions view opens on list-only", async () => {
  const session = createSession({ title: "list-only title" });
  const list = spyOn(repositories, "listSessions").mockReturnValue([session]);
  const output = new PassThrough();
  Object.assign(output, { columns: 80, rows: 30, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  const app = render(<Dashboard config={null} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await app.waitUntilRenderFlush();
    expect(frame).toContain("list-only title");
    expect(frame).toContain("list-only");
    for (const line of frame.trimEnd().split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
  } finally {
    app.unmount();
    list.mockRestore();
    deleteSession(session.id);
  }
});

test("dashboard distinguishes unread work from pending prompts and sorts prompts first", async () => {
  const unread = createSession({ title: "unread session" });
  const pending = createSession({ title: "pending session" });
  const worker = createAgent({ sessionId: unread.id, projectName: "test" });
  setAgentStatus(worker.id, "done");
  repositories.setSessionAwaitingInput(pending.id, "question");
  const list = spyOn(repositories, "listSessions").mockReturnValue([unread, repositories.getSession(pending.id)!]);
  const output = new PassThrough();
  Object.assign(output, { columns: 160, rows: 30, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  const app = render(<Dashboard config={null} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await app.waitUntilRenderFlush();
    input.write("s"); await Bun.sleep(30);
    await app.waitUntilRenderFlush();
    expect(frame).toContain("1 need input");
    expect(frame.split("\n").slice(0, 2).join(" ")).toContain("1 unread");
    const promptLine = frame.split("\n").find(line => line.includes(pending.id) && line.includes("◆ needs input"))!;
    const unreadLine = frame.split("\n").find(line => line.includes(unread.id) && line.includes("✦ unread"))!;
    expect(promptLine).toContain("◆ needs input");
    expect(unreadLine).toContain("✦ unread");
    expect(frame.indexOf(pending.id)).toBeLessThan(frame.indexOf(unread.id));
  } finally {
    app.unmount();
    list.mockRestore();
    deleteSession(unread.id);
    deleteSession(pending.id);
  }
});



async function renderPrs(inDashboard: boolean, columns: number, rows: number, tty = false) {
  const output = new PassThrough() as PassThrough & { columns: number; rows: number };
  Object.assign(output, { columns, rows, isTTY: tty });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let raw = "", frame = "";
  output.on("data", chunk => { raw += chunk.toString(); frame = stripVTControlCharacters(chunk.toString()); });
  const app = render(<Dashboard view="prs" host={{ inDashboard }} config={null} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: !tty, patchConsole: false, exitOnCtrlC: false,
  });
  await app.waitUntilRenderFlush();
  return { app, output, raw: () => raw, frame: () => frame };
}

test("dashboard PR pane gives the heading and footer rows back to the list", async () => {
  const sessions = Array.from({ length: 30 }, (_, i) => {
    const session = createSession({ title: `pr session ${i}` });
    upsertSessionPr({ sessionId: session.id, url: `https://github.com/acme/app/pull/${100 + i}`, number: 100 + i, title: `change ${i}`, state: "open", projectName: "app" });
    return session;
  });
  const list = spyOn(repositories, "listSessions").mockReturnValue(sessions);
  const shownPrs = (frame: string) => frame.split("\n").filter(line => /#1\d\d /.test(line)).length;
  try {
    const standalone = await renderPrs(false, 160, 20);
    const alone = standalone.frame();
    standalone.app.unmount();
    const docked = await renderPrs(true, 160, 20);
    const inPane = docked.frame();
    docked.app.unmount();
    expect(alone).toContain("Open PRs");
    expect(inPane).not.toContain("Open PRs");
    expect(inPane).not.toContain("q quit");
    expect(shownPrs(inPane)).toBeGreaterThan(shownPrs(alone));
    expect(inPane.trimEnd().split("\n").length).toBeLessThanOrEqual(19);
  } finally {
    list.mockRestore();
    for (const session of sessions) deleteSession(session.id);
  }
});

test("after a resize the view clears the screen and repaints its whole frame, leaving no line of the old one", async () => {
  const session = createSession({ title: "resized session" });
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/acme/app/pull/7", number: 7, title: "Resized change ".repeat(12), state: "open", projectName: "app" });
  const list = spyOn(repositories, "listSessions").mockReturnValue([session]);
  const ui = await renderPrs(false, 200, 50, true);
  try {
    expect(stripVTControlCharacters(ui.raw())).toContain("Open PRs");
    Object.assign(ui.output, { columns: 90, rows: 12 });
    ui.output.emit("resize");
    await Bun.sleep(REPAINT_DELAY_MS + 60);
    await ui.app.waitUntilRenderFlush();
    const raw = ui.raw();
    const repaint = raw.lastIndexOf(REPAINT);
    expect(repaint).toBeGreaterThan(0);
    const repainted = stripVTControlCharacters(raw.slice(repaint + REPAINT.length)).trimEnd().split("\n");
    expect(repainted[0]).toBe("Open PRs");
    expect(repainted.filter(line => line === "Open PRs")).toHaveLength(1);
    expect(repainted.length).toBeLessThanOrEqual(11);
    expect(repainted.every(line => Bun.stringWidth(line) <= 90)).toBe(true);
    expect(repainted.join("\n")).toContain("#7");
  } finally {
    ui.app.unmount();
    list.mockRestore();
    deleteSession(session.id);
  }
});

test("a view repaints once per burst of resizes, not once per event", async () => {
  const list = spyOn(repositories, "listSessions").mockReturnValue([]);
  const ui = await renderPrs(false, 120, 30, true);
  try {
    for (const columns of [110, 100, 90]) {
      Object.assign(ui.output, { columns });
      ui.output.emit("resize");
      await Bun.sleep(10);
    }
    await Bun.sleep(REPAINT_DELAY_MS + 60);
    expect(ui.raw().split(REPAINT)).toHaveLength(2);
  } finally {
    ui.app.unmount();
    list.mockRestore();
  }
});
