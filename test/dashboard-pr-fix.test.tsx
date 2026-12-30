import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "./dashboard-view";
import { collapsePrFixAgents } from "../src/cli/dashboard";
import { snapshot } from "../src/cli/views/data";
import { displayedAgentCost } from "../src/cli/views/format";
import {
  createAgent, createSession, deleteSession, finishConnectorRun, getSession, insertConnectorRun, insertPrFixRun,
  listSessionPrs, setAgentCost, setAgentError, setAgentStatus, setSessionCost, setSessionRoutedModel, upsertSessionPr,
  type AgentRow,
} from "../src/db";
import * as repositories from "../src/db/repositories";

/** A legacy session: three pr_fix records for PR #179 (one per attempt, 7 runs in
 * total), plus a worker and a fix record for another PR with a single run. */
function legacySession() {
  const session = createSession({ title: "Legacy fixes" });
  const worker = createAgent({ sessionId: session.id, projectName: "app" });
  setAgentStatus(worker.id, "done");
  upsertSessionPr({ sessionId: session.id, agentId: worker.id, projectName: "app", number: 179,
    url: "https://example.com/pull/179", state: "open", headBranch: "pr-179" });
  upsertSessionPr({ sessionId: session.id, agentId: worker.id, projectName: "app", number: 180,
    url: "https://example.com/pull/180", state: "open", headBranch: "pr-180" });
  const [pr179, pr180] = ["pr-179", "pr-180"].map(b => listSessionPrs(session.id).find(p => p.head_branch === b)!);
  const fixes: AgentRow[] = [];
  for (let i = 0; i < 3; i++) {
    const fix = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr179!.id,
      model: "gpt-6.1-terra", runtime: "codex" });
    setAgentStatus(fix.id, "failed");
    fixes.push(fix);
  }
  const newest = fixes.at(-1)!;
  for (let i = 0; i < 4; i++) insertPrFixRun(newest.id, pr179!.id, "auto");
  setAgentCost(newest.id, 0.43, "pricing");
  setAgentError(newest.id, "latest run blew up");
  const other = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr180!.id,
    model: "gpt-6.1-terra", runtime: "codex" });
  setAgentStatus(other.id, "done");
  return { session, worker, fixes, newest, other };
}

async function mount(sessionId: string) {
  const list = spyOn(repositories, "listSessions").mockImplementation(() => [getSession(sessionId)!]);
  const output = new PassThrough();
  Object.assign(output, { columns: 220, rows: 50, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  const launches: unknown[] = [];
  const app = render(<Dashboard config={null} onLaunch={launch => launches.push(launch)} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  await app.waitUntilRenderFlush();
  return {
    lines: () => frame.trimEnd().split("\n"),
    launches,
    press: async (key: string) => {
      input.write(key);
      await Bun.sleep(30);
      await app.waitUntilRenderFlush();
    },
    cleanup: () => { app.unmount(); list.mockRestore(); },
  };
}

test("collapsePrFixAgents keeps only the newest fix record per PR and leaves other agents in order", () => {
  const { session, worker, newest, other } = legacySession();
  try {
    const all = repositories.listAgentsBySession([session.id]).get(session.id)!;
    expect(all).toHaveLength(5);
    expect(collapsePrFixAgents(all).map(a => a.id)).toEqual([worker.id, newest.id, other.id]);
  } finally { deleteSession(session.id); }
});

test("session tree shows one pr-fix line per PR with the total run count and the latest run's error", async () => {
  const { session } = legacySession();
  const ui = await mount(session.id);
  try {
    await ui.press(" ");
    const fixLines = ui.lines().filter(l => l.includes("├─") && l.includes("pr-fix"));
    expect(fixLines).toHaveLength(2);
    const pr179 = fixLines.find(l => l.includes("pr-fix #179"))!;
    expect(pr179).toMatch(/pr-fix #179 failed\s+codex:gpt-6\.1-terra \$0\.4300 ×7 runs/);
    expect(fixLines.find(l => l.includes("pr-fix #180"))).not.toContain("runs");
    expect(ui.lines().filter(l => l.includes("✖ latest run blew up"))).toHaveLength(1);
  } finally {
    ui.cleanup();
    deleteSession(session.id);
  }
});

test("agents panel lists the collapsed agents and its cursor selects the row it highlights", async () => {
  const { session, worker, newest, other } = legacySession();
  const ui = await mount(session.id);
  try {
    await ui.press("S");
    await ui.press("v");
    expect(ui.lines().filter(l => l.includes("pr-fix #179"))).toHaveLength(1);
    expect(ui.lines().find(l => l.includes("pr-fix #179"))).toContain("×7 runs");
    expect(ui.lines().find(l => l.includes("❯ "))).toContain(worker.id);
    await ui.press("j");
    expect(ui.lines().find(l => l.includes("❯ "))).toContain(newest.id);
    await ui.press("j");
    expect(ui.lines().find(l => l.includes("❯ "))).toContain(other.id);
    await ui.press("j");
    expect(ui.lines().find(l => l.includes("❯ "))).toContain(other.id);
  } finally {
    ui.cleanup();
    deleteSession(session.id);
  }
});

/** Supervisor $1.50, a connector run $0.75, a worker $0.25 and two fix records for
 * PR #181 ($2.00 + $0.50): $5.00 in total. */
function costedSession({ connector = true } = {}) {
  const session = createSession({ title: "Costed", runtime: "claude", supervisorModel: "opus" });
  setSessionCost(session.id, 1.5);
  setSessionRoutedModel(session.id, "opus-routed");
  const worker = createAgent({ sessionId: session.id, projectName: "app", model: "sonnet", runtime: "claude" });
  setAgentStatus(worker.id, "done");
  setAgentCost(worker.id, 0.25, "claude");
  upsertSessionPr({ sessionId: session.id, agentId: worker.id, projectName: "app", number: 181,
    url: "https://example.com/pull/181", state: "open", headBranch: "pr-181" });
  const pr = listSessionPrs(session.id).find(p => p.head_branch === "pr-181")!;
  const fixes = [2, 0.5].map(cost => {
    const fix = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr.id,
      model: "gpt-6.1-terra", runtime: "codex" });
    setAgentStatus(fix.id, "done");
    setAgentCost(fix.id, cost, "pricing");
    return fix;
  });
  if (connector) {
    const runId = `con_${session.id}`;
    insertConnectorRun({ id: runId, sessionId: session.id, connector: "jira", mode: "read", model: "haiku", taskRef: "t", transcriptRef: "x" });
    finishConnectorRun(runId, { status: "done", outputRef: "o", cost: 0.75, costSource: "claude", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  }
  return { session, worker, fixes };
}

function viewOf(sessionId: string) {
  const list = spyOn(repositories, "listSessions").mockImplementation(() => [getSession(sessionId)!]);
  try { return snapshot(false, null, { probes: false })[0]!; } finally { list.mockRestore(); }
}

test("session tree lists the supervisor and connections cost lines above the agents", async () => {
  const { session, worker } = costedSession();
  const ui = await mount(session.id);
  try {
    await ui.press(" ");
    expect(ui.lines().find(l => l.includes(session.id))).toContain("$5.0000");
    const tree = ui.lines().filter(l => l.includes("├─"));
    expect(tree[0]).toMatch(/├─ Supervisor claude:opus → opus-routed \$1\.5000/);
    expect(tree[1]).toMatch(/├─ Connections \$0\.7500/);
    await ui.press("S");
    await ui.press("v");
    expect(ui.lines().find(l => l.includes(worker.id))).toContain("$0.2500");
  } finally {
    ui.cleanup();
    deleteSession(session.id);
  }
});

test("session tree hides the connections line when the session has no connector cost", async () => {
  const { session } = costedSession({ connector: false });
  const ui = await mount(session.id);
  try {
    await ui.press(" ");
    expect(ui.lines().some(l => l.includes("├─ Supervisor"))).toBe(true);
    expect(ui.lines().some(l => l.includes("Connections"))).toBe(false);
  } finally {
    ui.cleanup();
    deleteSession(session.id);
  }
});

test("a collapsed pr-fix row shows the summed cost of every fix record for its PR, in the tree and the agents panel", async () => {
  const { session, fixes } = costedSession();
  expect(viewOf(session.id).fixCosts).toEqual({ [fixes[0]!.session_pr_id!]: 2.5 });
  const ui = await mount(session.id);
  try {
    await ui.press(" ");
    expect(ui.lines().filter(l => l.includes("pr-fix #181"))).toEqual([expect.stringContaining("$2.5000")]);
    await ui.press("S");
    await ui.press("v");
    expect(ui.lines().filter(l => l.includes("pr-fix #181"))).toEqual([expect.stringContaining("$2.5000")]);
  } finally {
    ui.cleanup();
    deleteSession(session.id);
  }
});

test("supervisor, connections and displayed agent-row costs add up to the session header total", () => {
  const { session } = costedSession();
  try {
    const v = viewOf(session.id);
    const rows = v.shownAgents.reduce((sum, a) => sum + (displayedAgentCost(a, v) ?? 0), 0);
    expect(v.cost).toBeCloseTo(5);
    expect(v.supervisorCost + v.connectorCost + rows).toBeCloseTo(v.cost);
  } finally { deleteSession(session.id); }
});

test("a collapsed pr-fix row whose newest fix record hasn't reported yet still shows its PR's reported fix cost", async () => {
  const session = createSession({ title: "Fix in progress", runtime: "claude", supervisorModel: "opus" });
  setSessionCost(session.id, 1);
  const worker = createAgent({ sessionId: session.id, projectName: "app" });
  setAgentStatus(worker.id, "done");
  setAgentCost(worker.id, 0.25, "claude");
  upsertSessionPr({ sessionId: session.id, agentId: worker.id, projectName: "app", number: 182,
    url: "https://example.com/pull/182", state: "open", headBranch: "pr-182" });
  const pr = listSessionPrs(session.id).find(p => p.head_branch === "pr-182")!;
  const older = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr.id, model: "gpt-6.1-terra", runtime: "codex" });
  setAgentStatus(older.id, "done");
  setAgentCost(older.id, 2, "pricing");
  const newest = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr.id, model: "gpt-6.1-terra", runtime: "codex" });
  setAgentStatus(newest.id, "running");
  const v = viewOf(session.id);
  expect(v.shownAgents.find(a => a.session_pr_id === pr.id)!.id).toBe(newest.id);
  const rows = v.shownAgents.reduce((sum, a) => sum + (displayedAgentCost(a, v) ?? 0), 0);
  expect(v.supervisorCost + v.connectorCost + rows).toBeCloseTo(v.cost);
  const ui = await mount(session.id);
  try {
    await ui.press(" ");
    expect(ui.lines().filter(l => l.includes("pr-fix #182"))).toEqual([expect.stringContaining("$2.0000")]);
  } finally {
    ui.cleanup();
    deleteSession(session.id);
  }
});

test("a collapsed pr-fix row shows no cost while none of its PR's fix records has reported", () => {
  const { session, newest } = legacySession();
  try {
    const v = viewOf(session.id);
    const other = v.shownAgents.find(a => a.session_pr_id && a.session_pr_id !== newest.session_pr_id)!;
    expect(displayedAgentCost(other, v)).toBeNull();
  } finally { deleteSession(session.id); }
});
