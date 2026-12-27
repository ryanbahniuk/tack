import { expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "./dashboard-view";
import { collapsePrFixAgents } from "../src/cli/dashboard";
import {
  createAgent, createSession, deleteSession, getSession, insertPrFixRun, listSessionPrs, setAgentCost, setAgentError,
  setAgentStatus, upsertSessionPr, type AgentRow,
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
    const fix = createAgent({ sessionId: session.id, projectName: "app", kind: "pr_fix", sessionPrId: pr179!.id,
      model: "gpt-6.1-terra", runtime: "codex" });
    setAgentStatus(fix.id, "failed");
    fixes.push(fix);
  }
  const newest = fixes.at(-1)!;
  for (let i = 0; i < 4; i++) insertPrFixRun(newest.id, pr179!.id, "auto");
  setAgentCost(newest.id, 0.43, "pricing");
  setAgentError(newest.id, "latest run blew up");
  const other = createAgent({ sessionId: session.id, projectName: "app", kind: "pr_fix", sessionPrId: pr180!.id,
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
