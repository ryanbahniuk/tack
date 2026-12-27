import { expect, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "./dashboard-view";
import { dashboardLaunchCommand } from "../src/cli/dashboard";
import { remoteAttachNotice } from "../src/cli/remote-panel";
import type { TackConfig } from "../src/config/schema";
import { box, clearMirror, fakeTransport, host } from "./remote-fake";

test("dashboard shows host status, badged read-only remote sessions and a host filter", async () => {
  const boxes = {
    alpha: box([{ id: "ses_same", title: "alpha work", agents: ["agt_alpha"] }]),
    beta: box([{ id: "ses_same", title: "beta work" }]),
    gone: box([], { down: true }),
  };
  const config = { hosts: [host("alpha"), host("beta"), host("gone")], projects: [], models: [], prWatch: { enabled: false, intervalSeconds: 300 }, baseCache: { enabled: false } } as unknown as TackConfig;
  const output = new PassThrough();
  Object.assign(output, { columns: 200, rows: 40, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", (chunk) => { frame = stripVTControlCharacters(chunk.toString()); });
  const app = render(<Dashboard config={config} onLaunch={() => {}} remoteOptions={{ transport: fakeTransport(boxes) }} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const press = async (key: string) => {
    input.write(key);
    await Bun.sleep(50);
    await app.waitUntilRenderFlush();
  };
  try {
    await Bun.sleep(200);
    await app.waitUntilRenderFlush();
    expect(frame).toContain("host alpha: ok · 1 session");
    expect(frame).toContain("host gone: unreachable, last seen never");
    await press("H");
    expect(frame).toContain("[alpha] ses_same");
    expect(frame).toContain("[beta] ses_same");
    await press("f");
    expect(frame).toContain("[alpha] ses_same");
    expect(frame).toContain("agt_alpha");
    expect(frame).not.toContain("[beta]");
    await press("f");
    expect(frame).not.toContain("[alpha]");
    expect(frame).toContain("[beta] ses_same");
    await press("q");
    expect(frame).toContain("H remote");
  } finally {
    app.unmount();
    clearMirror();
  }
});


test("remote panel opens a selected session through the dashboard launch", async () => {
  const boxes = { alpha: box([{ id: "ses_12345678", title: "remote work" }]) };
  const config = { hosts: [host("alpha")], projects: [], models: [], prWatch: { enabled: false, intervalSeconds: 300 }, baseCache: { enabled: false } } as unknown as TackConfig;
  const output = new PassThrough();
  Object.assign(output, { columns: 200, rows: 40, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const launches: Parameters<typeof dashboardLaunchCommand>[0][] = [];
  const app = render(<Dashboard config={config} onLaunch={(launch) => launches.push(launch as Parameters<typeof dashboardLaunchCommand>[0])} remoteOptions={{ transport: fakeTransport(boxes) }} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await Bun.sleep(200);
    input.write("H"); await Bun.sleep(50);
    input.write("o"); await Bun.sleep(50);
    expect(launches).toEqual([{ kind: "resume", id: "ses_12345678", host: "alpha" }]);
  } finally { app.unmount(); clearMirror(); }
});


test("remote attach rejects archived and orphaned sessions and missing hosts", () => {
  const session = { status: "active", orphaned_at: null, origin_host: "alpha" };
  expect(remoteAttachNotice(session, [host("alpha")])).toBeNull();
  expect(remoteAttachNotice({ ...session, status: "archived" }, [host("alpha")])).toContain("Archived");
  expect(remoteAttachNotice({ ...session, orphaned_at: "2026-01-01" }, [host("alpha")])).toContain("Orphaned");
  expect(remoteAttachNotice(session, [])).toContain("not configured");
});
