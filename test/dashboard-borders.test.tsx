import { expect, spyOn, test } from "bun:test";
import React from "react";
import chalk from "chalk";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "../src/cli/dashboard";
import { nextLayout, type Layout } from "../src/cli/inbox";
import type { TackConfig } from "../src/config/schema";
import { createAgent, createAmendment, createSession, deleteSession, getDb, getSession, upsertSessionJiraTicket, upsertSessionPr } from "../src/db";
import * as repositories from "../src/db/repositories";

type Color = "cyan" | "dim" | "plain";

function borderColors(line: string): Color[] {
  const colors: Color[] = [];
  let from = 0;
  for (let at = line.indexOf("╭"); at >= 0; at = line.indexOf("╭", at + 1)) {
    const codes = line.slice(from, at);
    colors.push(codes.includes("\u001b[36m") ? "cyan" : codes.includes("\u001b[2m") ? "dim" : "plain");
    from = line.indexOf("╮", at) + 1;
  }
  return colors;
}

async function mount(columns: number, rows: number, config: TackConfig | null = null) {
  const sessions = Array.from({ length: 30 }, () => createSession({ title: "A long session title ".repeat(12) }));
  for (let n = 1; n <= 2; n++) upsertSessionPr({ sessionId: sessions[0]!.id, url: `https://github.com/acme/app/pull/${n}`, number: n, title: `Change ${n} `.repeat(30), state: "open", projectName: "app" });
  upsertSessionJiraTicket({ sessionId: sessions[0]!.id, key: "MISSION-1", title: "Ticket title ".repeat(20), status: "To Do", statusCategory: "new" });
  const agent = createAgent({ sessionId: sessions[0]!.id, projectName: "app" });
  for (let n = 0; n < 2; n++) getDb().prepare(`UPDATE agents SET worktree_path = ? WHERE id = ?`).run(process.cwd(), createAgent({ sessionId: sessions[0]!.id, projectName: "app" }).id);
  createAmendment({ sessionId: sessions[0]!.id, proposedBy: agent.id, proposalRef: "/nonexistent/proposal.md" });
  const prs = await import("../src/projects/prs");
  const jira = await import("../src/projects/jira");
  const spies = [
    spyOn(repositories, "listSessions").mockImplementation(() => sessions.map(s => getSession(s.id)!)),
    spyOn(repositories, "listAllSessionJiraTickets").mockImplementation(() => []),
    spyOn(prs, "refreshSessionPrs").mockResolvedValue({ ghMissing: false } as never),
    spyOn(jira, "refreshSessionJiraTickets").mockResolvedValue({ tickets: [], skipped: [], unavailable: false } as never),
  ];
  const level = chalk.level;
  chalk.level = 1;
  const output = new PassThrough();
  Object.assign(output, { columns, rows, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let raw = "";
  output.on("data", chunk => { raw = chunk.toString(); });
  const app = render(<Dashboard config={config} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  await app.waitUntilRenderFlush();
  const lines = () => stripVTControlCharacters(raw).trimEnd().split("\n");
  const frame = () => {
    const text = lines();
    expect(text.length).toBeLessThanOrEqual(rows - 1);
    for (const line of text) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
    const rawLines = raw.trimEnd().split("\n");
    const top = text.findIndex(line => line.includes("╭"));
    const bottom = text.findLastIndex(line => line.includes("╰"));
    expect(top).toBeGreaterThanOrEqual(0);
    expect(bottom).toBeGreaterThan(top);
    return { text, colors: borderColors(rawLines[top]!), below: text.slice(bottom + 1).join("\n"), top, bottom };
  };
  const press = async (key: string) => {
    input.write(key);
    await new Promise(resolve => setTimeout(resolve, 30));
    await app.waitUntilRenderFlush();
  };
  const cleanup = () => {
    app.unmount();
    spies.forEach(s => s.mockRestore());
    chalk.level = level;
    sessions.forEach(s => deleteSession(s.id));
  };
  return { press, frame, cleanup };
}

const expectedColors = (layout: Layout, columns: number): Color[] =>
  columns >= 140 && (layout === "inbox" || layout === "split") ? ["cyan", "dim"] : ["cyan"];

for (const [columns, rows] of [[80, 24], [140, 40], [200, 50]] as const) {
  test(`every layout at ${columns}x${rows} draws cyan-focused rounded panes, fits rows - 1, and keeps the key hints below the borders`, async () => {
    const ui = await mount(columns, rows);
    try {
      let layout: Layout = columns >= 140 ? "inbox" : "list";
      for (let i = 0; i < 5; i++) {
        const { text, colors, below, top } = ui.frame();
        expect(colors).toEqual(layout === "board" && columns >= 140 ? ["cyan", "dim"] : expectedColors(layout, columns));
        expect(below.replace(/\s+/g, " ")).toContain("q quit");
        expect(below).not.toMatch(/[│╭╮╰╯]/);
        const header = text.findIndex(line => line.includes("Tack ·"));
        const shownLayout = layout === "split" && columns < 140 ? "list" : layout;
        if (shownLayout === "insights" || (shownLayout === "inbox" && columns < 140)) expect(header).toBeLessThan(top);
        else expect(header).toBe(top + 1);
        await ui.press("s");
        layout = nextLayout(layout);
      }
    } finally {
      ui.cleanup();
    }
  });
}

test("split shows the sessions pane cyan and the insights pane dim, with the insights charts nested inside", async () => {
  const ui = await mount(160, 40);
  try {
    await ui.press("s");
    await ui.press("s");
    const { text, colors } = ui.frame();
    expect(colors).toEqual(["cyan", "dim"]);
    expect(text[1]).toContain("Insights · 30d · all sessions");
    const listWidth = Math.floor(160 * 0.55);
    expect(text[2]!.slice(listWidth)).toMatch(/^│╭/);
  } finally {
    ui.cleanup();
  }
});

test("full-screen insights wraps the charts in one cyan border with the grid inside it", async () => {
  const ui = await mount(160, 50);
  try {
    for (let i = 0; i < 4; i++) await ui.press("s");
    const { text, colors, top } = ui.frame();
    expect(colors).toEqual(["cyan"]);
    expect(text[top]).toBe(`╭${"─".repeat(158)}╮`);
    expect(text[top + 1]).toStartWith("│Insights · 30d");
    expect(text[top + 2]!.match(/╭/g)).toHaveLength(2);
  } finally {
    ui.cleanup();
  }
});

const config = {
  projects: [{ name: "app", path: process.cwd(), boot: { run: "true" } }], personas: [{ name: "strict", description: "strict" }],
  readme: { publisher: "local" }, prWatch: { intervalSeconds: 3600, enabled: false },
} as unknown as TackConfig;

const panels: [string, string[], string][] = [
  ["session actions", ["S"], "esc/q cancel"],
  ["ticket actions", ["t"], "esc/q cancel"],
  ["PR target picker", ["p"], "enter choose · esc/q cancel"],
  ["PR action picker", ["p", "\r"], "o/c/p/R/f/s · esc/q cancel"],
  ["agents panel", ["v"], "esc/q back"],
  ["amendments panel", ["S", "m"], "esc/q back"],
  ["tickets panel", ["t", "t"], "esc/q back"],
  ["shell picker", ["T"], "esc/q cancel"],
  ["persona picker", ["p", "\r", "R"], "enter review · esc/q cancel"],
  ["README actions picker", ["S", "D"], "r/o/c/p · esc/q cancel"],
  ["README destination picker", ["S", "D", "p"], "a/c/g/l · esc/q cancel"],
  ["boot worktree picker", ["S", "b"], "enter choose · esc/q cancel"],
];

for (const [columns, rows] of [[80, 24], [200, 50]] as const) {
  for (const [name, keys, hint] of panels) {
    test(`${name} at ${columns}x${rows} wraps its title and rows in a cyan rounded border with the key hints outside it`, async () => {
      const ui = await mount(columns, rows, config);
      try {
        for (const key of columns >= 140 ? ["s", ...keys] : keys) await ui.press(key);
        const { text, colors, below, top } = ui.frame();
        expect(colors).toEqual(["cyan"]);
        expect(top).toBe(0);
        expect(text[0]).toBe(`╭${"─".repeat(columns - 2)}╮`);
        expect(below.replace(/\s+/g, " ")).toContain(hint);
        expect(below).not.toMatch(/[│╭╮╰╯]/);
        for (const line of text.slice(1, text.findLastIndex(line => line.includes("╰")))) {
          expect(line[0]).toBe("│");
          expect(line.at(-1)).toBe("│");
        }
      } finally {
        ui.cleanup();
      }
    });
  }
}
