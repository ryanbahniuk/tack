import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "../src/cli/dashboard";
import { createSession, deleteSession, getSession, setSessionStatus, upsertSessionPr } from "../src/db";
import * as repositories from "../src/db/repositories";

for (const [columns, rows] of [[80, 24], [140, 40], [200, 50]]) {
  test(`board renders its tiles within ${columns}x${rows}`, async () => {
    const active = createSession({}), held = createSession({});
    setSessionStatus(held.id, "on_hold");
    upsertSessionPr({ sessionId: held.id, url: "https://github.com/acme/app/pull/42", number: 42, title: "Board change", state: "open", projectName: "app" });
    const list = spyOn(repositories, "listSessions").mockImplementation(() => [getSession(active.id)!, getSession(held.id)!]);
    const output = new PassThrough();
    Object.assign(output, { columns, rows, isTTY: false });
    const input = new PassThrough();
    Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
    let frame = "";
    output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
    const app = render(<Dashboard config={null} onLaunch={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
    try {
      await app.waitUntilRenderFlush();
      input.write("s");
      await Bun.sleep(40);
      await app.waitUntilRenderFlush();
      expect(frame).toContain("Tack · board");
      expect(frame).toContain("Sessions");
      expect(frame).toContain("Open PRs");
      expect(frame).toContain("On hold");
      expect(frame).toContain("#42 Board change");
      expect(frame).toContain(held.id);
      expect(frame.split("\n").length).toBeLessThanOrEqual(rows - 1);
      input.write("\t");
      await Bun.sleep(40);
      await app.waitUntilRenderFlush();
      expect(frame).toContain("auto-fix: on→off");
    } finally { app.unmount(); list.mockRestore(); deleteSession(active.id); deleteSession(held.id); }
  });
}
