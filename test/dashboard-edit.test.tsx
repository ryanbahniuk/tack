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

test("session actions open agents and worktrees, while agents ignore e and n", async () => {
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
    expect(state.frame).not.toContain("Agents of");
    await press("S");
    await press("v");
    expect(state.frame).toContain("Agents of");
    expect(state.frame).toContain(" workspace · scratch ");
    expect(state.frame).not.toContain("null:null");
    await press("e");
    await press("n");
    expect(launches).toEqual([]);
    await press("q");
    await press("S");
    await press("T");
    expect(state.frame).toContain(`Worktrees · ${session.id}`);
    expect(state.frame).not.toContain("New scratch");
    expect(state.frame).toContain("enter shell · e editor · n new worktree · D discard workspace");
    await press("D");
    expect(launches).toEqual([]);
    await press("n");
    await press("j");
    await press("\r");
    expect(launches).toEqual([{ kind: "manual", sessionId: session.id, project: "alpha", open: "shell" }]);
  } finally {
    app.unmount();
    for (const s of spies) s.mockRestore();
    deleteSession(session.id);
  }
});

test("worktrees prompts before editing or shelling into a running agent's worktree", async () => {
  const session = createSession({});
  const path = mkdtempSync(join(tmpdir(), "tack-dashboard-agent-"));
  const agent = { ...createAgent({ sessionId: session.id, projectName: "beta" }), status: "running" as const, worktree_path: path, branch: "feature" };
  const spies = [
    spyOn(repositories, "listSessions").mockReturnValue([session]),
    spyOn(repositories, "listAgentsBySession").mockReturnValue(new Map([[session.id, [agent]]])),
    spyOn(repositories, "listAgents").mockReturnValue([agent]),
    ...await quietRefreshes(),
  ];
  const { app, press, launches, state } = await mountDashboard(twoProjects);
  try {
    await press("T");
    expect(state.frame).toContain(`${agent.id} · worker · beta`);
    expect(state.frame).toContain(`feature · ${collapseHome(path)}`);
    await press("e");
    expect(state.frame).toContain(`Agent ${agent.id} is still running. Edit its worktree anyway?`);
    await press("n");
    await press("\r");
    expect(state.frame).toContain("Open a shell in its worktree anyway?");
    await press("y");
    expect(launches).toEqual([{ kind: "shell", path, agentId: agent.id }]);
  } finally {
    app.unmount();
    for (const spy of spies) spy.mockRestore();
    deleteSession(session.id);
    rmSync(path, { recursive: true, force: true });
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
    expect(state.frame).toMatch(/❯ scratch agt_scratchy · beta/);
    expect(state.frame).not.toContain("New scratch");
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
    await press("T");
    expect(state.frame).toContain(`Worktrees · ${gone.id}`);
    // The picker's session disappears mid-choice (deleted elsewhere); the 1s poll sees it.
    list.mockReturnValue([other]);
    await new Promise(resolve => setTimeout(resolve, 1100));
    await press("x"); // any key while the picker has no session returns to the list
    await press("S");
    await press("v");
    expect(state.frame).toContain(`Agents of ${other.id}`);
    expect(state.frame).not.toContain("Worktrees ·");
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

async function mountEmptyWorktrees() {
  const session = createSession({});
  const spies = [spyOn(repositories, "listSessions").mockReturnValue([session]), ...await quietRefreshes()];
  const mounted = await mountDashboard(twoProjects);
  await mounted.app.waitUntilRenderFlush();
  await mounted.press("T");
  const cleanup = () => { mounted.app.unmount(); for (const s of spies) s.mockRestore(); deleteSession(session.id); };
  return { ...mounted, session, cleanup };
}

test("worktrees with nothing active shows an empty state and ignores list keys", async () => {
  const { press, launches, state, session, cleanup } = await mountEmptyWorktrees();
  try {
    expect(state.frame).toContain(`Worktrees · ${session.id}`);
    expect(state.frame).toContain("No worktrees yet · n to create one");
    for (const key of ["j", "k", "\r", "e", "D"]) await press(key);
    expect(launches).toEqual([]);
  } finally { cleanup(); }
});

test("worktrees n lists every project with the session's own first, and enter creates a scratch shell there", async () => {
  const session = createSession({});
  const worker = { ...createAgent({ sessionId: session.id, projectName: "beta" }), status: "done" as const, worktree_path: null };
  const spies = [
    spyOn(repositories, "listSessions").mockReturnValue([session]),
    spyOn(repositories, "listAgentsBySession").mockReturnValue(new Map([[session.id, [worker]]])),
    spyOn(repositories, "listAgents").mockReturnValue([worker]),
    ...await quietRefreshes(),
  ];
  const { app, press, launches, state } = await mountDashboard(twoProjects);
  try {
    await app.waitUntilRenderFlush();
    await press("T");
    await press("n");
    expect(state.frame).toContain(`Worktrees · ${session.id} · new · project`);
    expect(state.frame).toMatch(/❯ beta[\s\S]*alpha/);
    expect(state.frame).toContain("j/k move · enter shell · e editor · esc/q back");
    await press("\r");
    expect(launches).toEqual([{ kind: "manual", sessionId: session.id, project: "beta", open: "shell" }]);
  } finally {
    app.unmount();
    for (const s of spies) s.mockRestore();
    deleteSession(session.id);
  }
});

test("worktrees project step: j moves to the next project and e opens its editor", async () => {
  const { press, launches, state, session, cleanup } = await mountEmptyWorktrees();
  try {
    await press("n");
    await press("j");
    expect(state.frame).toMatch(/❯ beta/);
    await press("e");
    expect(launches).toEqual([{ kind: "manual", sessionId: session.id, project: "beta", open: "edit" }]);
  } finally { cleanup(); }
});

test("worktrees project step: esc goes back to the list instead of closing the view", async () => {
  const { press, launches, state, session, cleanup } = await mountEmptyWorktrees();
  try {
    await press("n");
    await press("\u001b");
    expect(state.frame).toContain(`Worktrees · ${session.id}`);
    expect(state.frame).not.toContain("new · project");
    expect(state.frame).toContain("No worktrees yet");
    expect(launches).toEqual([]);
  } finally { cleanup(); }
});
