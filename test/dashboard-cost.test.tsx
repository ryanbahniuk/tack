import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "./dashboard-view";
import { createAgent, createSession, deleteSession, getDb, getSession, setAgentCost, setAgentStatus, setSessionCost } from "../src/db";
import * as repositories from "../src/db/repositories";

const COLUMNS = 200;
const ROWS = 40;

async function mount(ids: string[]) {
  const list = spyOn(repositories, "listSessions").mockImplementation(() => ids.map(id => getSession(id)!));
  const output = new PassThrough();
  Object.assign(output, { columns: COLUMNS, rows: ROWS, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  const app = render(<Dashboard config={null} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  await app.waitUntilRenderFlush();
  const listPane = () => frame.trimEnd().split("\n").map(line => line.trimEnd());
  return {
    frame: () => frame.trimEnd(),
    listPane,
    header: () => listPane().slice(0, 2).join(""),
    press: async (key: string) => {
      input.write(key);
      await Bun.sleep(30);
      await app.waitUntilRenderFlush();
    },
    cleanup: () => {
      app.unmount();
      list.mockRestore();
      for (const id of ids) deleteSession(id);
    },
  };
}

function runningAgent(sessionId: string, projectName: string) {
  const agent = createAgent({ sessionId, projectName });
  setAgentStatus(agent.id, "running");
  return agent;
}

test("running agent with no reported cost shows no $ amount on its row, its session row or the header", async () => {
  const session = createSession({ title: "Unreported" });
  const agent = runningAgent(session.id, "proj-unreported");
  const ui = await mount([session.id]);
  try {
    await ui.press(" ");
    const pane = ui.listPane();
    const sessionLine = pane.find(line => line.includes(session.id))!;
    expect(sessionLine).not.toContain("$");
    expect(sessionLine.replace(/│/g, "").trimEnd()).not.toMatch(/\S {2,}\S/);
    const agentLine = pane.find(line => line.includes("├─"))!;
    expect(agentLine).toBeDefined();
    expect(agentLine).not.toContain("$");
    expect(ui.header()).toContain("unread");
    expect(ui.header()).not.toContain("in flight");
    expect(ui.header()).not.toContain("$");
    expect(agent.cost_source).toBeNull();
  } finally {
    ui.cleanup();
  }
});

test("session with a reported agent shows supervisor plus agent cost, and only reported agent rows show a cost", async () => {
  const session = createSession({ title: "Reported" });
  setSessionCost(session.id, 0.5);
  const reported = runningAgent(session.id, "proj-reported");
  setAgentCost(reported.id, 0.25, "pricing");
  const pending = runningAgent(session.id, "proj-pending");
  const ui = await mount([session.id]);
  try {
    await ui.press(" ");
    const pane = ui.listPane();
    expect(pane.find(line => line.includes(session.id))).toMatch(/\S \$0\.7500/);
    expect(pane.find(line => line.includes("├─ Supervisor"))).toContain("$0.5000");
    expect(ui.header()).toContain("$0.7500 in flight");
    await ui.press("S");
    await ui.press("v");
    const agentLines = ui.listPane().filter(line => line.includes(reported.id) || line.includes(pending.id));
    expect(agentLines).toHaveLength(2);
    expect(agentLines.filter(line => line.includes("$0.2500"))).toHaveLength(1);
    expect(agentLines.filter(line => line.includes("$"))).toHaveLength(1);
  } finally {
    ui.cleanup();
  }
});

test("supervisor cost alone counts as reported for the session row", async () => {
  const session = createSession({ title: "Supervisor only" });
  setSessionCost(session.id, 0.1);
  const ui = await mount([session.id]);
  try {
    expect(ui.listPane().find(line => line.includes(session.id))).toContain("$0.1000");
    expect(ui.header()).toContain("$0.1000 in flight");
  } finally {
    ui.cleanup();
  }
});

test("header sums only sessions with reported cost, ignoring unreported agents' column values", async () => {
  const unreported = createSession({ title: "Unreported with stray cost" });
  const stray = runningAgent(unreported.id, "proj-stray");
  getDb().prepare(`UPDATE agents SET cost = 3 WHERE id = ?`).run(stray.id);
  const reported = createSession({ title: "Reported" });
  const agent = runningAgent(reported.id, "proj-reported");
  setAgentCost(agent.id, 0.2, "runtime");
  const ui = await mount([unreported.id, reported.id]);
  try {
    expect(ui.header()).toContain("$0.2000 in flight");
    const rows = ui.listPane();
    expect(rows.find(line => line.includes(unreported.id))).not.toContain("$");
    expect(rows.find(line => line.includes(reported.id))).toContain("$0.2000");
  } finally {
    ui.cleanup();
  }
});

test("agents pane shows cost only for agents whose cost has been reported", async () => {
  const session = createSession({ title: "Agents pane" });
  const reported = runningAgent(session.id, "proj-reported");
  setAgentCost(reported.id, 0.3, "runtime");
  const pending = runningAgent(session.id, "proj-pending");
  const ui = await mount([session.id]);
  try {
    await ui.press("S");
    await ui.press("v");
    const lines = ui.frame().split("\n");
    const reportedLine = lines.find(line => line.includes(reported.id))!;
    const pendingLine = lines.find(line => line.includes(pending.id))!;
    expect(reportedLine).toContain("$0.3000");
    expect(pendingLine).toBeDefined();
    expect(pendingLine).not.toContain("$");
  } finally {
    ui.cleanup();
  }
});

test("session card summarizes agents, expands, and collapses when the cursor moves", async () => {
  const session = createSession({ title: "Many agents" });
  const other = createSession({ title: "Another session" });
  for (let i = 0; i < 12; i++) runningAgent(session.id, `project-${i}`);
  const ui = await mount([session.id, other.id]);
  try {
    await ui.press("s");
    expect(ui.frame()).toContain("    agents 12 · 12 working");
    expect(ui.frame()).not.toContain("├─ builder");
    await ui.press(" ");
    expect(ui.frame().match(/├─ builder/g)).toHaveLength(12);
    await ui.press("j");
    expect(ui.frame()).not.toContain("├─ builder");
    await ui.press("k");
    expect(ui.frame()).toContain("    space expand · o open · S actions");
    expect(ui.frame()).not.toContain("├─ builder");
  } finally { ui.cleanup(); }
});

test("expanded session card scrolls its body while keeping its summary and hint visible", async () => {
  const session = createSession({ title: "Scrollable" });
  for (let i = 0; i < 40; i++) runningAgent(session.id, `project-${i}`);
  const ui = await mount([session.id]);
  try {
    await ui.press("s");
    await ui.press(" ");
    expect(ui.frame()).toContain("↓ ");
    expect(ui.frame()).toContain("    space collapse · ctrl-d/u scroll");
    await ui.press("\x04");
    expect(ui.frame()).toContain("↑ 5 more");
    expect(ui.frame()).toContain(session.id);
    await ui.press("\x15");
    expect(ui.frame()).not.toContain("↑ 5 more");
  } finally { ui.cleanup(); }
});
