import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "./dashboard-view";
import { AgentsPanel } from "../src/cli/views/components";
import type { View } from "../src/cli/views/data";
import { createAgent, createSession, deleteSession, setAgentPid, setAgentStatus } from "../src/db";
import * as repositories from "../src/db/repositories";
import { createRoleAgent, type TestRole } from "./agent-roles";

test("dashboard shows working for running agents, ignoring manual and screenshot ones, until they finish", async () => {
  const sessions = Array.from({ length: 4 }, () => createSession({}));
  const start = (i: number, role: TestRole) => {
    const agent = createRoleAgent({ sessionId: sessions[i]!.id, projectName: "demo" }, role);
    setAgentStatus(agent.id, "running");
    setAgentPid(agent.id, process.pid);
    return agent;
  };
  const running = [start(0, "pr_fix"), start(1, "manual"), start(1, "screenshot"), start(2, null), start(3, null), start(3, "review")];
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const rows = sessions.map((session, i) => ({
    ...session,
    pid: process.pid,
    supervisor_turn_started_at: i === 2 ? new Date(now - 180_000).toISOString() : null,
    awaiting_input_at: null,
  }));
  const list = spyOn(repositories, "listSessions").mockImplementation(() => rows);
  const output = new PassThrough();
  Object.assign(output, { columns: 240, rows: 30, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  let renders = 0;
  output.on("data", chunk => {
    frame = stripVTControlCharacters(chunk.toString());
    renders++;
  });
  const app = render(<Dashboard config={null} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  await app.waitUntilRenderFlush();
  input.write("s");
  await Bun.sleep(30);
  await app.waitUntilRenderFlush();
  try {
    const row = (i: number) => frame.split("\n").find(line => line.includes(sessions[i]!.id))!;
    const spinner = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";
    expect(frame.split("\n")[0]).toContain("4 live · 3 working");
    expect(row(0)).toMatch(new RegExp(`${spinner} working · 1 agent(?!s)`));
    expect(row(1)).not.toContain("working");
    expect(row(2)).toMatch(new RegExp(`${spinner} working 3m · 1 agent(?!s)`));
    expect(row(3)).toMatch(new RegExp(`${spinner} working · 2 agents`));
    const first = row(0);
    await Bun.sleep(180);
    await app.waitUntilRenderFlush();
    expect(row(0)).not.toBe(first);

    for (const agent of running) setAgentStatus(agent.id, "done");
    await Bun.sleep(1100);
    await app.waitUntilRenderFlush();
    expect(frame.split("\n")[0]).toContain("4 live · 1 working");
    expect(row(0)).not.toContain("working");
    expect(row(2)).toMatch(new RegExp(`${spinner} working 3m`));
    expect(row(2)).not.toContain("agent");
    expect(row(3)).not.toContain("working");

    rows[2]!.supervisor_turn_started_at = null;
    await Bun.sleep(1100);
    await app.waitUntilRenderFlush();
    expect(frame.split("\n")[0]).toContain("4 live · 0 working");
    const idleRenders = renders;
    await Bun.sleep(300);
    await app.waitUntilRenderFlush();
    expect(renders).toBe(idleRenders);
  } finally {
    app.unmount();
    list.mockRestore();
    clock.mockRestore();
    for (const session of sessions) deleteSession(session.id);
  }
});


test("agents panel labels the monitor without its arbitrary project", async () => {
  const session = createSession({});
  const monitor = createAgent({ sessionId: session.id, projectName: "unrelated-project", persona: "monitor" });
  const output = new PassThrough();
  Object.assign(output, { columns: 240, rows: 30, isTTY: false });
  let frame = "";
  output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  const view = { session, shownAgents: [monitor], agents: [monitor], prs: [], fixRuns: {}, fixCosts: {} } as unknown as View;
  const app = render(<AgentsPanel view={view} cursor={0} status={null} frame={0} confirmText={null} />, {
    stdout: output as unknown as NodeJS.WriteStream, debug: true, patchConsole: false,
  });
  try {
    await app.waitUntilRenderFlush();
    const row = frame.split("\n").find(line => line.includes(monitor.id))!;
    expect(row).toContain("monitor");
    expect(row).not.toContain("unrelated-project");
  } finally {
    app.unmount();
    deleteSession(session.id);
  }
});
