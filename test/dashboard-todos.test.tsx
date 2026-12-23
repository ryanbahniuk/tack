import { expect, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { TodosPanel } from "../src/cli/todos";
import { getDb, listTodos } from "../src/db";

test("to-do panel adds, reorders and confirms completion", async () => {
  getDb().exec("DELETE FROM todos");
  const output = new PassThrough(), input = new PassThrough();
  Object.assign(output, { columns: 120, rows: 30, isTTY: false });
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = ""; output.on("data", chunk => { frame += stripVTControlCharacters(chunk.toString()); });
  const app = render(<TodosPanel config={null} width={120} onBack={() => {}} onOpen={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { input.write(key); await Bun.sleep(30); await app.waitUntilRenderFlush(); };
  try {
    await app.waitUntilRenderFlush();
    await press("a"); await press("first"); await press("\r");
    await press("a"); await press("second"); await press("\r");
    expect(frame).toContain("first"); expect(frame).toContain("second");
    await press("J"); expect(listTodos().map(t => t.title)).toEqual(["second", "first"]);
    await press("x"); await press("n"); expect(listTodos()).toHaveLength(2);
    await press("x"); await press("y"); expect(listTodos().map(t => t.title)).toEqual(["second"]);
  } finally { app.unmount(); getDb().exec("DELETE FROM todos"); }
});

test("to-dos render bordered items and expand until the cursor moves", async () => {
  getDb().exec("DELETE FROM todos");
  const output = new PassThrough(), input = new PassThrough();
  Object.assign(output, { columns: 60, rows: 30, isTTY: false });
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = ""; output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  const app = render(<TodosPanel config={null} width={60} height={30} onBack={() => {}} onOpen={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { input.write(key); await Bun.sleep(30); await app.waitUntilRenderFlush(); };
  try {
    await app.waitUntilRenderFlush();
    await press("a"); await press("a long title with a unique ending that should appear when expanded"); await press("\r");
    await press("a"); await press("another item"); await press("\r");
    expect(frame).toContain("╭"); expect(frame).toContain("╰");
    expect(frame).toContain("space expand"); expect(frame).not.toContain("when expanded");
    await press(" "); expect(frame).toContain("when expanded"); expect(frame).toContain("space collapse");
    await press(" "); expect(frame).not.toContain("when expanded");
    await press(" "); await press("j"); expect(frame).toContain("space expand"); expect(frame).not.toContain("when expanded");
  } finally { app.unmount(); getDb().exec("DELETE FROM todos"); }
});
