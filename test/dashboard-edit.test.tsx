import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { openSplit } from "./dashboard-row";
import { Dashboard } from "./dashboard-view";
import { agentLabel } from "../src/cli/dashboard";
import { collapseHome } from "../src/paths";
import { createAgent, createSession, deleteSession } from "../src/db";
import * as repositories from "../src/db/repositories";
import type { SessionPrRow } from "../src/db";
import type { TackConfig } from "../src/config/schema";

test("dashboard shows the worktree and requires y/Y to edit a running agent", async () => {
  const session = createSession({});
  const path = mkdtempSync(join(tmpdir(), "tack-dashboard-edit-"));
  const agent = { ...createAgent({ sessionId: session.id, projectName: "test" }), status: "running" as const, worktree_path: path };
  const list = spyOn(repositories, "listSessions").mockReturnValue([session]);
  const agents = spyOn(repositories, "listAgentsBySession").mockReturnValue(new Map([[session.id, [agent]]]));
  const output = new PassThrough();
  Object.assign(output, { columns: 240, rows: 60, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame += chunk.toString(); });
  const launches: Parameters<Parameters<typeof Dashboard>[0]["onLaunch"]>[0][] = [];
  const app = render(<Dashboard config={null} onLaunch={launch => launches.push(launch)} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const press = async (key: string) => {
    frame = "";
    input.write(key);
    await new Promise(resolve => setTimeout(resolve, 25));
    await app.waitUntilRenderFlush();
  };
  try {
    await openSplit(app, input);
    await press("v");
    expect(frame).toContain(collapseHome(path));
    expect(frame).toContain("e edit worktree");
    await press("e");
    expect(frame).toContain(`Agent ${agent.id} is still running. Edit its worktree anyway? (y/N)`);
    await press("\r");
    expect(launches).toEqual([]);
    expect(frame).toContain("cancelled");
    await press("e");
    await press("Y");
    expect(launches).toEqual([{ kind: "edit", path, agentId: agent.id }]);
  } finally {
    app.unmount();
    list.mockRestore();
    agents.mockRestore();
    deleteSession(session.id);
    rmSync(path, { recursive: true, force: true });
  }
});

for (const insights of [false, true]) {
  test(`dashboard C edits config with zero sessions${insights ? " in insights" : ""}`, async () => {
    const list = spyOn(repositories, "listSessions").mockReturnValue([]);
    const output = new PassThrough();
    Object.assign(output, { columns: 100, rows: 30, isTTY: false });
    let frame = "";
    output.on("data", chunk => { frame = chunk.toString(); });
    const input = new PassThrough();
    Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
    const launches: Parameters<Parameters<typeof Dashboard>[0]["onLaunch"]>[0][] = [];
    const app = render(<Dashboard view={insights ? "insights" : "sessions"} config={null} initialNotice="config unchanged" onLaunch={launch => launches.push(launch)} />, {
      stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    try {
      await app.waitUntilRenderFlush();
      expect(frame).toContain(insights ? "Insights · 30d · all sessions" : "list-only");
      input.write("C");
      await Bun.sleep(25);
      expect(launches).toEqual([{ kind: "config" }]);
    } finally { app.unmount(); list.mockRestore(); }
  });
}

async function mountDashboard(config: TackConfig | null) {
  const output = new PassThrough();
  Object.assign(output, { columns: 240, rows: 60, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const state = { frame: "" };
  output.on("data", chunk => { state.frame += chunk.toString(); });
  const launches: Parameters<Parameters<typeof Dashboard>[0]["onLaunch"]>[0][] = [];
  const app = render(<Dashboard config={config} onLaunch={launch => launches.push(launch)} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  await openSplit(app, input);
  const press = async (key: string) => {
    state.frame = "";
    input.write(key);
    await new Promise(resolve => setTimeout(resolve, 25));
    await app.waitUntilRenderFlush();
  };
  return { app, press, launches, state };
}

async function quietRefreshes() {
  const prs = await import("../src/projects/prs");
  const jira = await import("../src/projects/jira");
  return [
    spyOn(prs, "refreshSessionPrs").mockResolvedValue({ ghMissing: true } as never),
    spyOn(jira, "refreshSessionJiraTickets").mockResolvedValue({ unavailable: false } as never),
  ];
}

const twoProjects = { projects: [{ name: "alpha" }, { name: "beta" }], prWatch: { intervalSeconds: 3600, enabled: false } } as unknown as TackConfig;

test("agents picker n opens the shell picker, session projects first, and enter creates + shells", async () => {
  const session = createSession({});
  const worker = { ...createAgent({ sessionId: session.id, projectName: "beta" }), status: "done" as const };
  const manual = { ...worker, id: "agt_manualx", workspace_type: "manual" as const, persona: null, runtime: null, model: null, worktree_path: "/nowhere" };
  const spies = [
    spyOn(repositories, "listSessions").mockReturnValue([session]),
    spyOn(repositories, "listAgentsBySession").mockReturnValue(new Map([[session.id, [worker, manual]]])),
    ...await quietRefreshes(),
  ];
  const { app, press, launches, state } = await mountDashboard(twoProjects);
  try {
    await app.waitUntilRenderFlush();
    await press("v");
    expect(state.frame).toContain("n workspace shell");
    expect(state.frame).toContain(" workspace · scratch ");
    expect(state.frame).not.toContain("null:null");
    await press("n");
    expect(state.frame).toContain(`Shell in ${session.id}`);
    expect(state.frame).toMatch(/❯ New scratch · beta[\s\S]*New scratch · alpha/);
    expect(state.frame).toContain("enter shell · e editor · D discard workspace");
    await press("D");
    expect(launches).toEqual([]);
    await press("j");
    await press("\r");
    expect(launches).toEqual([{ kind: "manual", sessionId: session.id, project: "alpha", open: "shell" }]);
  } finally {
    app.unmount();
    for (const s of spies) s.mockRestore();
    deleteSession(session.id);
  }
});

test("top-level T shells straight into an existing workspace, e opens its editor, D confirms a discard", async () => {
  const session = createSession({});
  const path = mkdtempSync(join(tmpdir(), "tack-dashboard-shell-"));
  const ws = repositories.createManualAgent({ id: "agt_scratchy", sessionId: session.id, projectName: "beta", worktreePath: path, branch: "b", diffBase: "x" });
  const spies = [spyOn(repositories, "listSessions").mockReturnValue([session]), ...await quietRefreshes()];
  const { app, press, launches, state } = await mountDashboard(twoProjects);
  try {
    await app.waitUntilRenderFlush();
    await press("T");
    expect(state.frame).toMatch(/❯ scratch agt_scratchy · beta[\s\S]*New scratch · beta[\s\S]*New scratch · alpha/);
    await press("D");
    expect(state.frame).toContain("Discard scratch agt_scratchy? Nothing uncommitted or unpushed.");
    await press("n");
    expect(repositories.getAgent(ws.id)).not.toBeNull();
    await press("e");
    expect(launches).toEqual([{ kind: "edit", path, agentId: ws.id }]);
  } finally {
    app.unmount();
    for (const s of spies) s.mockRestore();
    deleteSession(session.id);
    rmSync(path, { recursive: true, force: true });
  }
});

test("a shell picker never survives its session disappearing", async () => {
  const gone = createSession({});
  const other = createSession({});
  const worker = (sessionId: string) => ({ ...createAgent({ sessionId, projectName: "beta" }), status: "done" as const });
  const agentsBySession = new Map([[gone.id, [worker(gone.id)]], [other.id, [worker(other.id)]]]);
  const list = spyOn(repositories, "listSessions").mockReturnValue([gone, other]);
  const spies = [
    list,
    spyOn(repositories, "listAgentsBySession").mockImplementation(() => agentsBySession),
    ...await quietRefreshes(),
  ];
  const { app, press, state } = await mountDashboard(twoProjects);
  try {
    await app.waitUntilRenderFlush();
    await press("v");
    await press("n");
    expect(state.frame).toContain(`Shell in ${gone.id}`);
    // The picker's session disappears mid-choice (deleted elsewhere); the 1s poll sees it.
    list.mockReturnValue([other]);
    await new Promise(resolve => setTimeout(resolve, 1100));
    await press("x"); // any key while the picker has no session returns to the list
    await press("v");
    expect(state.frame).toContain(`Agents of ${other.id}`);
    expect(state.frame).not.toContain("Shell in");
  } finally {
    app.unmount();
    for (const s of spies) s.mockRestore();
    deleteSession(gone.id);
    deleteSession(other.id);
  }
});

test("manual workspace labels use the linked branch without a PR number", () => {
  const agent = { ...createAgent({ sessionId: createSession({}).id, projectName: "app" }), workspace_type: "manual" as const, persona: null, session_pr_id: "pr_1", branch: "local" };
  const pr = { id: "pr_1", number: 12, head_branch: "feature" } as SessionPrRow;
  expect(agentLabel(agent, [pr])).toBe("workspace · feature");
  expect(agentLabel(agent, [pr])).not.toContain("PR #");
  expect(agentLabel(agent, [{ ...pr, head_branch: null }])).toBe("workspace · local");
  expect(agentLabel({ ...agent, branch: null }, [{ ...pr, head_branch: null }])).toBe("workspace");
});

test("plain agent labels show the persona", () => {
  const sessionId = createSession({}).id;
  expect(agentLabel(createAgent({ sessionId, projectName: "app" }), [])).toBe("builder");
  expect(agentLabel(createAgent({ sessionId, projectName: "app", persona: "monitor" }), [])).toBe("monitor");
});

test("plain agent labels fall back to Agent when persona is missing", () => {
  const agent = createAgent({ sessionId: createSession({}).id, projectName: "app" });
  expect(agentLabel({ ...agent, persona: null }, [])).toBe("Agent");
  expect(agentLabel({ ...agent, persona: "" }, [])).toBe("Agent");
});
