import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "./dashboard-view";
import type { TackConfig } from "../src/config/schema";
import { createAgent, createSession, deleteSession, getSession, saveRemoteHost, setAgentPlacement, setAgentStatus } from "../src/db";
import * as repositories from "../src/db/repositories";

 test("dashboard shows placement badges, host counts and health only when configured", async () => {
  const session = createSession({});
  const agents = ["remote", "local", "fallback", "old"].map(model => createAgent({ sessionId: session.id, projectName: "app", model, runtime: "claude" }));
  setAgentPlacement(agents[0]!.id, "remote", "devbox", "selected");
  setAgentPlacement(agents[1]!.id, "local", null, "pinned");
  setAgentPlacement(agents[2]!.id, "local", null, "fallback: host down");
  for (const agent of agents) setAgentStatus(agent.id, "running");
  saveRemoteHost({ name: "devbox", status: "unreachable", error: "connection refused", seenAt: new Date().toISOString(), info: null });
  const list = spyOn(repositories, "listSessions").mockImplementation(() => [getSession(session.id)!]);
  const mount = async (hosts?: { name: string; ssh: string }[]) => {
    const output = new PassThrough();
    Object.assign(output, { columns: 400, rows: 60, isTTY: false });
    const input = new PassThrough();
    Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
    let frame = "";
    output.on("data", chunk => { frame += stripVTControlCharacters(chunk.toString()); });
    const config = { projects: [], personas: [], prWatch: { enabled: false }, hosts } as unknown as TackConfig;
    const app = render(<Dashboard config={config} onLaunch={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
    await app.waitUntilRenderFlush();
    const initial = frame;
    frame = "";
    input.write("S");
    await Bun.sleep(25);
    input.write("v");
    await new Promise(resolve => setTimeout(resolve, 30));
    await app.waitUntilRenderFlush();
    return { app, initial, frame: () => frame };
  };
  try {
    const enabled = await mount([{ name: "devbox", ssh: "devbox" }]);
    expect(enabled.initial).toContain("devbox: unreachable");
    expect(enabled.initial).toContain("connection refused");
    expect(enabled.initial).toContain("devbox 1");
    expect(enabled.initial).toContain("local 2");
    expect(enabled.frame()).toContain("@devbox");
    expect(enabled.frame()).toContain("@local↩");
    expect(enabled.frame()).toContain("@local");
    const oldLine = enabled.frame().split("\n").find(line => line.includes(agents[3]!.id));
    expect(oldLine).not.toContain("@local");
    enabled.app.unmount();
    const disabled = await mount();
    expect(disabled.initial).not.toContain("devbox: unreachable");
    expect(disabled.frame()).not.toContain("@devbox");
    expect(disabled.frame()).not.toContain("@local");
    disabled.app.unmount();
  } finally { list.mockRestore(); deleteSession(session.id); }
});
