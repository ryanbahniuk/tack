import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { Dashboard } from "../src/cli/dashboard";
import { createAgent, createSession, deleteSession, upsertSessionPr, listSessionPrs } from "../src/db";
import * as repositories from "../src/db/repositories";
import type { TackConfig } from "../src/config/schema";

test("dashboard displays boot badge, chooses worktrees, and confirms unboot", async () => {
  const session = createSession({});
  const dir = mkdtempSync(join(tmpdir(), "tack-dashboard-boot-"));
  const a = { ...createAgent({ sessionId: session.id, projectName: "web" }), worktree_path: dir };
  const secondDir = join(dir, "second"); mkdirSync(secondDir);
  const b = { ...createAgent({ sessionId: session.id, projectName: "web" }), worktree_path: secondDir };
  upsertSessionPr({ sessionId: session.id, agentId: b.id, projectName: "web", url: "https://github.com/acme/web/pull/42", number: 42, state: "open" });
  const prs = listSessionPrs(session.id);
  const plan = join(dir, "plan.json"); const log = join(dir, "boot.log");
  writeFileSync(plan, JSON.stringify({ run: "sleep 30", url: "http://localhost:3000" })); writeFileSync(log, "log");
  const launches: unknown[] = [];
  const spies = [
    spyOn(repositories, "listSessions").mockReturnValue([session]),
    spyOn(repositories, "listAgentsBySession").mockReturnValue(new Map([[session.id, [a, b]]])),
    spyOn(repositories, "listSessionPrsBySession").mockReturnValue(new Map([[session.id, prs]])),
    spyOn(repositories, "listBootLinksBySession").mockReturnValue(new Map([[session.id, [{ lock: "web", session_id: session.id, agent_id: a.id, project_name: "web", worktree_path: dir, pid: 99999999, plan_path: plan, log_path: log, status: "running", error: null, started_at: null, updated_at: null }]]])),
  ];
  const config = { projects: [{ name: "web", boot: { run: "sleep 30" } }], prWatch: { intervalSeconds: 3600, enabled: false } } as unknown as TackConfig;
  const output = new PassThrough(); Object.assign(output, { columns: 240, rows: 60, isTTY: false });
  const input = new PassThrough(); Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = ""; output.on("data", chunk => { frame += chunk.toString(); });
  const app = render(<Dashboard config={config} onLaunch={launch => launches.push(launch)} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { frame = ""; input.write(key); await Bun.sleep(30); await app.waitUntilRenderFlush(); };
  try {
    await app.waitUntilRenderFlush(); await press("s"); await press(" "); expect(frame).toContain("server down: web"); expect(frame).toContain("SRV web ⚠ down");
    await press("S"); await press("b"); expect(frame).toContain("Servers ·"); await press("b"); expect(frame).toContain("choose a worktree for web"); expect(frame).toContain(a.id); expect(frame).toContain(b.id); expect(frame).toContain("#42");
    await press("q"); await press("x"); expect(frame).toContain(`Stop servers web in ${session.id}? (y/N)`);
    await press("n"); expect(frame).toContain("Servers ·"); await press("l"); expect(launches).toContainEqual({ kind: "output", ref: log, title: "web boot log" });
  } finally { app.unmount(); for (const spy of spies) spy.mockRestore(); deleteSession(session.id); rmSync(dir, { recursive: true, force: true }); }
});

test("dashboard opens one frontend or selects and opens several", async () => {
  const session = createSession({});
  const agent = createAgent({ sessionId: session.id, projectName: "web" });
  const boot = await import("../src/boot");
  const browser = await import("../src/cli/open-url");
  const apps = [{ project: "web", url: "http://localhost:3001" }, { project: "admin", url: "http://localhost:3002" }];
  const frontend = spyOn(boot, "bootedFrontends").mockReturnValue([]);
  const opener = spyOn(browser, "openUrl").mockImplementation(() => {});
  const spies = [spyOn(repositories, "listSessions").mockReturnValue([session]), spyOn(repositories, "listAgentsBySession").mockReturnValue(new Map([[session.id, [agent]]]))];
  const config = { projects: [{ name: "web", frontend: true }], prWatch: { intervalSeconds: 3600, enabled: false } } as unknown as TackConfig;
  const output = new PassThrough(); Object.assign(output, { columns: 240, rows: 60, isTTY: false });
  const input = new PassThrough(); Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = ""; output.on("data", chunk => { frame += chunk.toString(); });
  const app = render(<Dashboard config={config} onLaunch={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { frame = ""; input.write(key); await Bun.sleep(30); await app.waitUntilRenderFlush(); };
  try {
    await app.waitUntilRenderFlush(); await press("w"); expect(frame).toContain("no booted frontend apps");
    frontend.mockReturnValue([apps[0]!]); await press("w"); expect(opener).toHaveBeenCalledWith(apps[0]!.url); expect(frame).toContain("opened web in browser");
    frontend.mockReturnValue(apps); await press("S"); expect(frame).toContain("Open app in browser (2)"); await press("w"); expect(frame).toContain("web · http://localhost:3001"); await press("a"); expect(frame).toContain("opened 2 apps in browser"); expect(opener).toHaveBeenCalledTimes(3);
  } finally { app.unmount(); frontend.mockRestore(); opener.mockRestore(); for (const spy of spies) spy.mockRestore(); deleteSession(session.id); }
});

test("boot all leaves running servers alone", async () => {
  const session = createSession({});
  const spies = [
    spyOn(repositories, "listSessions").mockReturnValue([session]),
    spyOn(repositories, "listBootLinksBySession").mockReturnValue(new Map([[session.id, [{ lock: "web", session_id: session.id, agent_id: null, project_name: "web", worktree_path: null, pid: null, plan_path: null, log_path: null, status: "running", error: null, started_at: null, updated_at: null }]]])),
  ];
  const config = { projects: [{ name: "web", boot: { up: ["true"] } }], prWatch: { intervalSeconds: 3600, enabled: false } } as unknown as TackConfig;
  const output = new PassThrough(); Object.assign(output, { columns: 240, rows: 60, isTTY: false });
  const input = new PassThrough(); Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = ""; output.on("data", chunk => { frame += chunk.toString(); });
  const app = render(<Dashboard config={config} onLaunch={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { frame = ""; input.write(key); await Bun.sleep(30); await app.waitUntilRenderFlush(); };
  try {
    await app.waitUntilRenderFlush(); await press("S"); await press("b"); await press("B");
    expect(frame).toContain("all servers already running · R to restart");
  } finally { app.unmount(); for (const spy of spies) spy.mockRestore(); deleteSession(session.id); }
});

test("session row hides never-booted servers while the servers picker still offers them as stopped", async () => {
  const session = createSession({});
  const dir = mkdtempSync(join(tmpdir(), "tack-dashboard-boot-"));
  const agent = { ...createAgent({ sessionId: session.id, projectName: "web" }), worktree_path: dir };
  const spies = [
    spyOn(repositories, "listSessions").mockReturnValue([session]),
    spyOn(repositories, "listAgentsBySession").mockReturnValue(new Map([[session.id, [agent]]])),
    spyOn(repositories, "listBootLinksBySession").mockReturnValue(new Map()),
  ];
  const config = { projects: [{ name: "web", boot: { run: "sleep 30" } }], prWatch: { intervalSeconds: 3600, enabled: false } } as unknown as TackConfig;
  const output = new PassThrough(); Object.assign(output, { columns: 240, rows: 60, isTTY: false });
  const input = new PassThrough(); Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = ""; output.on("data", chunk => { frame += chunk.toString(); });
  const app = render(<Dashboard config={config} onLaunch={() => {}} />, { stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { frame = ""; input.write(key); await Bun.sleep(30); await app.waitUntilRenderFlush(); };
  try {
    await app.waitUntilRenderFlush(); await press("s"); await press(" "); expect(frame).toContain("Agent pending"); expect(frame).not.toContain("SRV web");
    await press("S"); await press("b"); expect(frame).toContain("Servers ·"); expect(frame).toContain("web"); expect(frame).toContain("stopped");
  } finally { app.unmount(); for (const spy of spies) spy.mockRestore(); deleteSession(session.id); rmSync(dir, { recursive: true, force: true }); }
});
