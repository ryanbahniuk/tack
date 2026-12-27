import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createRunFlag, createSession, deleteSession, getDb } from "../src/db";
import { ClaudeRuntime } from "../src/runtimes/claude";
import type { RunOptions } from "../src/runtimes/types";

const sessions: string[] = [];
afterEach(() => {
  for (const id of sessions.splice(0)) {
    getDb().prepare("DELETE FROM run_flags WHERE session_id = ?").run(id);
    deleteSession(id);
  }
});
function callGate(sessionId: string, agentId: string, input: string) {
  return spawnSync(process.execPath, ["bin/tack.ts", "gate", "check", sessionId, agentId], { input, encoding: "utf8", env: process.env });
}

test("gate blocks risky calls with pending flags and allows unflagged or read-only calls", () => {
  const session = createSession({}); sessions.push(session.id);
  const agent = createAgent({ sessionId: session.id, projectName: "p" });
  const other = createAgent({ sessionId: session.id, projectName: "p" });
  createRunFlag({ sessionId: session.id, agentId: agent.id, reason: "Review", severity: "high" });
  const paused = callGate(session.id, agent.id, JSON.stringify({ tool_name: "Bash" }));
  expect(paused.status).toBe(2);
  expect(paused.stderr).toContain("paused for human review");
  expect(callGate(session.id, other.id, JSON.stringify({ tool_name: "Write" })).status).toBe(0);
  expect(callGate(session.id, agent.id, JSON.stringify({ tool_name: "Read" })).status).toBe(0);
  expect(callGate(session.id, agent.id, JSON.stringify({ tool_name: "mcp__tack__read_shared_context" })).status).toBe(0);
  expect(callGate(session.id, agent.id, JSON.stringify({ tool_name: "mcp__tack__run_task" })).status).toBe(2);
});

test("malformed gate input fails closed", () => {
  const result = callGate("session", "agent", "{");
  expect(result.status).toBe(2);
  expect(result.stderr.trim()).toBe("gate error: action needs human approval");
});

test("database errors and missing agent IDs fail closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-gate-missing-db-"));
  try {
    const input = JSON.stringify({ tool_name: "Bash" });
    const dbError = spawnSync(process.execPath, ["bin/tack.ts", "gate", "check", "session", "agent"], { input, encoding: "utf8", env: { ...process.env, TACK_HOME: dir } });
    expect(dbError.status).toBe(2);
    expect(dbError.stderr.trim()).toBe("gate error: action needs human approval");
    const missing = spawnSync(process.execPath, ["bin/tack.ts", "gate", "check", "session"], { input, encoding: "utf8", env: process.env });
    expect(missing.status).toBe(2);
    expect(missing.stderr.trim()).toBe("gate error: action needs human approval");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Claude write agent settings include the gate and read-only settings omit it", () => {
  const opts: RunOptions = { bin: "claude", cwd: "/tmp", prompt: "", logPath: "/tmp/log", model: { key: "m", id: "m", name: "m", version: "1", provider: "p", runtime: "claude" }, agentSandbox: true, gateCheck: { command: "tack", args: ["gate", "check", "ses", "agt"] } };
  const runtime = new ClaudeRuntime();
  const build = (o: RunOptions) => (runtime as unknown as { buildCmd(o: RunOptions): string[] }).buildCmd(o);
  const settings = (cmd: string[]) => JSON.parse(cmd[cmd.indexOf("--settings") + 1]!);
  const write = settings(build(opts));
  expect(write.hooks.PreToolUse[0].hooks[0].command).toBe("'tack' 'gate' 'check' 'ses' 'agt'");
  const read = settings(build({ ...opts, readOnly: true }));
  expect(read.hooks).toBeUndefined();
});
