import { expect, spyOn, test } from "bun:test";
import React from "react";
import chalk from "chalk";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard, dashboardBodyHeight, windowSessionLines, wrapFooter } from "../src/cli/dashboard";
import { createAgent, createSession, deleteSession, setAgentStatus, upsertSessionPr } from "../src/db";
import * as repositories from "../src/db/repositories";

test("body budget reserves the header, wrapped footer, margin and a spare row", () => {
  expect(dashboardBodyHeight(30, 160, ["x".repeat(180)])).toBe(25);
  expect(dashboardBodyHeight(30, 160, ["notice", "gh missing", "jira unavailable", "x".repeat(180)])).toBe(22);
  expect(dashboardBodyHeight(4, 10, ["x".repeat(100)])).toBe(0);
  expect(wrapFooter("hello world", 8)).toEqual(["hello", "world"]);
  expect(wrapFooter("界界界", 4)).toEqual(["界界", "界"]);
});

for (const columns of [160, 80]) {
  test(`footer bottom stays fixed while cycling layouts at ${columns} columns`, async () => {
    const sessions = Array.from({ length: 8 }, (_, i) => createSession({ title: `Session ${i}` }));
    upsertSessionPr({ sessionId: sessions[0]!.id, url: "https://example.com/pr/1", state: "open", number: 1 });
    const list = spyOn(repositories, "listSessions").mockReturnValue(sessions);
    const output = new PassThrough();
    Object.assign(output, { columns, rows: 35, isTTY: false });
    const input = new PassThrough();
    Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
    let frame = "";
    output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
    const app = render(<Dashboard config={null} onLaunch={() => {}} />, {
      stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    try {
      const positions: { lastFooterRow: number; frameLines: number }[] = [];
      for (let i = 0; i < 6; i++) {
        await app.waitUntilRenderFlush();
        const lines = frame.trimEnd().split("\n");
        expect(lines.join(" ")).toContain("q quit");
        positions.push({ lastFooterRow: lines.length - 1, frameLines: lines.length });
        if (i < 5) {
          input.write("s");
          await new Promise(resolve => setTimeout(resolve, 30));
        }
      }
      expect(positions).toEqual(Array(6).fill(positions[0]));
    } finally {
      app.unmount();
      list.mockRestore();
      for (const session of sessions) deleteSession(session.id);
    }
  });
}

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

for (const columns of [140, 160]) {
  test(`split dashboard draws two full-height rounded panes with no divider within ${columns} columns`, async () => {
    const list = spyOn(repositories, "listSessions").mockReturnValue([]);
    const output = new PassThrough();
    Object.assign(output, { columns, rows: 40, isTTY: false });
    const input = new PassThrough();
    Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
    let frame = "";
    output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
    const notice = "Divider test notice";
    const app = render(<Dashboard config={null} onLaunch={() => {}} initialNotice={notice} />, {
      stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    const checkWidth = () => {
      const lines = frame.trimEnd().split("\n");
      for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
      return lines;
    };
    try {
      await app.waitUntilRenderFlush();
      expect(frame).toContain("Open PRs");
      expect(frame).toContain("No prompts awaiting input.");
      input.write("s");
      await new Promise(resolve => setTimeout(resolve, 25));
      await app.waitUntilRenderFlush();
      const lines = checkWidth();
      const listWidth = Math.floor(columns * 0.55);
      expect(lines[0]).toBe(`╭${"─".repeat(listWidth - 2)}╮╭${"─".repeat(columns - listWidth - 2)}╮`);
      expect(lines[1]).toContain("Tack · 30d");
      expect(lines[1]).toContain("Insights · 30d · all sessions");
      expect(lines.length).toBeLessThanOrEqual(39);
      const header = lines.slice(1, 3).map(line => line.slice(1, listWidth - 1)).join("");
      expect(header).toContain("0 live");
      expect(header).toContain("0 working");
      expect(header).toContain("0 need input");
      expect(header).toContain("0 unread");
      expect(header).not.toContain("in flight");
      expect(header).not.toContain("$");
      const statusRow = lines.findIndex(line => line.includes(notice));
      expect(lines.slice(1, statusRow).map(line => line.slice(1, listWidth - 1).trimEnd()).join("")).toEndWith("0 unread");
      const footerStart = lines.findIndex(line => line.startsWith("s layout"));
      expect(footerStart).toBeGreaterThan(statusRow);
      expect(lines.slice(footerStart).join("\n")).not.toContain(notice);
      const budget = dashboardBodyHeight(40, columns, lines.slice(footerStart));
      const paneRows = lines.slice(0, footerStart - 1);
      expect(paneRows).toHaveLength(budget + 1);
      for (const row of paneRows.slice(1, -1)) expect([row[0], row[listWidth - 1], row[listWidth], row[columns - 1]]).toEqual(["│", "│", "│", "│"]);
      expect(paneRows.at(-1)).toBe(`╰${"─".repeat(listWidth - 2)}╯╰${"─".repeat(columns - listWidth - 2)}╯`);
      expect(lines[footerStart - 1]).toBe("");

      input.write("s");
      await new Promise(resolve => setTimeout(resolve, 25));
      await app.waitUntilRenderFlush();
      const listOnly = checkWidth();
      expect(listOnly[0]).toBe(`╭${"─".repeat(columns - 2)}╮`);
      expect(listOnly[1]).toContain("list-only");
    } finally {
      app.unmount();
      list.mockRestore();
    }
  });
}

test("short dashboard fits split, list and insights frames while navigating overflowing sessions", async () => {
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
    expect(first.split("\n")[0]).toContain("╭");
    expect(first).toContain(`❯ ● ${sessions[0]!.id}`);
    const visible = sessions.filter(session => first.includes(session.id)).length;
    expect(first).toContain(`↓ ${sessions.length - visible} more`);
    expect(first).toContain("No prompts awaiting input.");
    expect(await press("s")).toContain("Insights");
    for (let i = 0; i < 25; i++) await press("j");
    const middle = await press("j");
    expect(middle).toContain(`❯ ○ ${sessions[26]!.id}`);
    expect(middle).toContain("↑");
    expect(middle).toContain("↓");
    expect(await press("s")).toContain("list-only");
    expect(await press("s")).toContain("Insights");
    expect((await press("s")).split("\n")[1]).toContain("inbox");
    await press("\t");
    await press("\t");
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

test("narrow dashboard opens on list-only and inbox uses the full width", async () => {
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
    expect(frame).not.toContain("No prompts awaiting input.");
    for (let i = 0; i < 2; i++) {
      input.write("s");
      await new Promise(resolve => setTimeout(resolve, 30));
      await app.waitUntilRenderFlush();
    }
    expect(frame).toContain("inbox");
    expect(frame).toContain("No prompts awaiting input.");
    expect(frame).not.toContain("list-only title");
    const top = frame.split("\n").find(line => line.includes("╭"))!;
    expect(top).toBe(`╭${"─".repeat(78)}╮`);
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
    for (let i = 0; i < 4; i++) { input.write("s"); await Bun.sleep(30); }
    await app.waitUntilRenderFlush();
    expect(frame).toContain("1 need input");
    expect(frame.split("\n").slice(1, 3).map(line => line.slice(1, 87).trimEnd()).join("")).toContain("1 unread");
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


test("inbox split moves the cyan rounded border with focus", async () => {
  const list = spyOn(repositories, "listSessions").mockReturnValue([]);
  const level = chalk.level;
  chalk.level = 1;
  const output = new PassThrough();
  Object.assign(output, { columns: 160, rows: 30, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame = chunk.toString(); });
  const app = render(<Dashboard config={null} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await app.waitUntilRenderFlush();
    for (let i = 0; i < 4; i++) { input.write("s"); await Bun.sleep(30); }
    await app.waitUntilRenderFlush();
    const borders = () => {
      const top = frame.split("\n")[0]!;
      const second = top.indexOf("╭", top.indexOf("╭") + 1);
      const boundary = top.lastIndexOf("\u001b[", second);
      return [top.slice(0, boundary).includes("\u001b[36m"), top.slice(boundary).includes("\u001b[36m")];
    };
    expect(borders()).toEqual([true, false]);
    expect(frame).not.toContain("▶ sessions");
    expect(frame).not.toContain("▶ inbox");
    input.write("\t");
    await new Promise(resolve => setTimeout(resolve, 25));
    await app.waitUntilRenderFlush();
    expect(borders()).toEqual([false, true]);
  } finally {
    app.unmount();
    list.mockRestore();
    chalk.level = level;
  }
});
