import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "../src/cli/dashboard";
import { sessionRow } from "./dashboard-row";
import { createSession, deleteSession, getSession, setSessionAwaitingInput, setSessionStatus } from "../src/db";
import * as repositories from "../src/db/repositories";

test("hold sorts last and dashboard toggles it while refusing archived sessions", async () => {
  const [active, held, archived] = Array.from({ length: 3 }, () => createSession({}));
  setSessionStatus(held!.id, "on_hold");
  setSessionAwaitingInput(held!.id, "plan");
  setSessionStatus(archived!.id, "archived");
  const ids = [held!.id, active!.id, archived!.id];
  const list = spyOn(repositories, "listSessions").mockImplementation(all => ids.map(id => getSession(id)!).filter(s => all || s.status !== "archived"));
  const output = new PassThrough();
  Object.assign(output, { columns: 200, rows: 60, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  const app = render(<Dashboard config={null} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  await app.waitUntilRenderFlush();
  input.write("s");
  await Bun.sleep(30);
  await app.waitUntilRenderFlush();
  const press = async (key: string) => {
    frame = ""; input.write(key);
    await new Promise(resolve => setTimeout(resolve, 30));
    await app.waitUntilRenderFlush();
  };
  try {
    await app.waitUntilRenderFlush();
    expect(frame.indexOf(active!.id)).toBeLessThan(frame.indexOf(held!.id));
    await press("k");
    await press("h");
    expect(getSession(active!.id)?.status).toBe("on_hold");
    expect(sessionRow(frame, active!.id)).toContain("✔ on hold · PR auto-fix off");
    expect(getSession(active!.id)?.pr_fix_enabled).toBe(0);
    await press("j");
    await press("h");
    expect(getSession(active!.id)?.status).toBe("active");
    expect(sessionRow(frame, active!.id)).toContain("✔ off hold · PR auto-fix on");
    expect(getSession(active!.id)?.pr_fix_enabled).toBe(1);
    await press("z");
    await press("j");
    await press("h");
    expect(getSession(archived!.id)?.status).toBe("archived");
    expect(getSession(archived!.id)?.pr_fix_enabled).toBe(1);
    expect(sessionRow(frame, archived!.id)).toContain("archived · a to unarchive");
  } finally {
    app.unmount(); list.mockRestore();
    for (const id of ids) deleteSession(id);
  }
});
