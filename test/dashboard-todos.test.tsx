import { expect, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { TodosPanel } from "../src/cli/todos";
import { createTodo, getDb, listTodos } from "../src/db";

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

test("to-dos cut with an ellipsis show their full body only while highlighted", async () => {
  getDb().exec("DELETE FROM todos");
  const output = new PassThrough(), input = new PassThrough();
  Object.assign(output, { columns: 60, rows: 30, isTTY: false });
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = ""; output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  createTodo(`a long title ${"with many filler words ".repeat(7)}and a unique ending\nsecond body line`);
  createTodo("another item");
  const app = render(<TodosPanel config={null} width={60} height={30} onBack={() => {}} onOpen={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { input.write(key); await Bun.sleep(30); await app.waitUntilRenderFlush(); };
  const expectExpanded = () => {
    expect(frame).toContain("unique ending");
    expect(frame).toContain("second body line");
    expect(frame).not.toContain("…");
  };
  const expectCollapsed = () => {
    expect(frame).toContain("…");
    expect(frame).not.toContain("unique ending");
    expect(frame).not.toContain("second body line");
  };
  try {
    await app.waitUntilRenderFlush();
    expect(frame).toContain("╭"); expect(frame).toContain("╰");
    expectExpanded();
    expect(frame).not.toContain("space");
    await press("j"); expectCollapsed();
    await press("k"); expectExpanded();
  } finally { app.unmount(); getDb().exec("DELETE FROM todos"); }
});

test("a highlighted to-do taller than the panel is capped with its hint and markers visible", async () => {
  getDb().exec("DELETE FROM todos");
  const output = new PassThrough(), input = new PassThrough();
  Object.assign(output, { columns: 100, rows: 30, isTTY: false });
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = ""; output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  createTodo(Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"));
  createTodo("another item");
  const app = render(<TodosPanel config={null} width={100} height={15} onBack={() => {}} onOpen={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  try {
    await app.waitUntilRenderFlush();
    expect(frame).toContain("line 8…");
    expect(frame).not.toContain("line 9");
    expect(frame).toContain("x done");
    expect(frame).toContain("╰");
    expect(frame).toContain("↓ 1 more");
  } finally { app.unmount(); getDb().exec("DELETE FROM todos"); }
});

test("a to-do with a missing body artifact renders its title and picks up the body once readable", async () => {
  getDb().exec("DELETE FROM todos");
  const output = new PassThrough(), input = new PassThrough();
  Object.assign(output, { columns: 100, rows: 30, isTTY: false });
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = ""; output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  createTodo("stored title\nrecovered body line");
  const ref = listTodos()[0]!.body_ref;
  getDb().exec("UPDATE todos SET body_ref = 'missing/ref'");
  const app = render(<TodosPanel config={null} width={100} height={30} onBack={() => {}} onOpen={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  try {
    await app.waitUntilRenderFlush();
    expect(frame).toContain("stored title");
    expect(frame).not.toContain("recovered body line");
    getDb().query("UPDATE todos SET body_ref = ?").run(ref);
    await Bun.sleep(1100); await app.waitUntilRenderFlush();
    expect(frame).toContain("recovered body line");
  } finally { app.unmount(); getDb().exec("DELETE FROM todos"); }
});
