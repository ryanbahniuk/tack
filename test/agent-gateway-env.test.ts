import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAgent, runAgent } from "../src/agent/execute";
import { ConfigSchema } from "../src/config/schema";
import { createSession, deleteSession } from "../src/db";
import { ClaudeRuntime } from "../src/runtimes/claude";
import { PRE_GATEWAY_ENV } from "../src/runtimes/gateway";
import * as availability from "../src/runtimes/availability";
import * as resolution from "../src/runtimes/resolve";
import * as worktrees from "../src/worktree/worktree";
import type { AgentEvent, RunOptions } from "../src/runtimes/types";

const SESSION_VARS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"];
const TOUCHED = [PRE_GATEWAY_ENV, "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "TACK_AGENT_ENV_TEST", "AGENT_ENV_TEST_USER", ...SESSION_VARS];

const mocks: Array<{ mockRestore(): void }> = [];
const sessions: string[] = [];
let saved: Record<string, string | undefined>;
let dir: string;
beforeEach(() => {
  saved = Object.fromEntries(TOUCHED.map((name) => [name, process.env[name]]));
  dir = mkdtempSync(join(tmpdir(), "tack-agent-env-"));
});
afterEach(() => {
  for (const mock of mocks.splice(0)) mock.mockRestore();
  for (const id of sessions.splice(0)) deleteSession(id);
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

async function runBaseEnv(): Promise<RunOptions["baseEnv"]> {
  const config = ConfigSchema.parse({
    models: [{ key: "m", provider: "p", name: "M", version: "1", runtime: "claude", id: "m" }],
    roles: { supervisor: "m", agent: "m", summary: "m" },
    personas: [{ name: "builder", description: "Build", model: ["m"], runtime: "claude", permissions: { access: "write", canOpenPr: true, network: "sandbox" } }],
    projects: [{ name: "p", path: dir, description: "P" }],
  });
  const session = createSession({}); sessions.push(session.id);
  const agent = prepareAgent({ session, project: config.projects[0]!, model: config.models[0]!, prompt: "Task" });
  mocks.push(spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }));
  mocks.push(spyOn(resolution, "resolveRuntime").mockReturnValue({ kind: "claude", bin: "claude", version: "test", policy: "off", satisfied: true }));
  mocks.push(spyOn(worktrees, "acquirePrimaryForBranch").mockReturnValue({ repo: dir, path: dir, branch: "test", base: "HEAD" }));
  mocks.push(spyOn(worktrees, "worktreeDiff").mockReturnValue(""));
  let seen: RunOptions | undefined;
  mocks.push(spyOn(ClaudeRuntime.prototype, "run").mockImplementation(async function* (opts: RunOptions): AsyncGenerator<AgentEvent> {
    seen = opts; yield { type: "done", ok: true };
  }));
  for await (const _ of runAgent(agent.id, config)) {}
  expect(seen).toBeDefined();
  return seen!.baseEnv;
}

function setClaudeSessionVars() {
  process.env.CLAUDECODE = "1";
  process.env.CLAUDE_CODE_ENTRYPOINT = "placeholder-entrypoint";
  process.env.CLAUDE_CODE_SSE_PORT = "12345";
}

test("runAgent starts the agent from the pre-gateway launch env instead of the gateway supervisor's env", async () => {
  process.env[PRE_GATEWAY_ENV] = JSON.stringify({ ANTHROPIC_BASE_URL: "user-url", AGENT_ENV_TEST_USER: "before" });
  process.env.ANTHROPIC_BASE_URL = "gateway-url";
  process.env.ANTHROPIC_AUTH_TOKEN = "gateway-placeholder";
  process.env.TACK_AGENT_ENV_TEST = "current";
  setClaudeSessionVars();

  const baseEnv = await runBaseEnv();

  expect(baseEnv).toMatchObject({ ANTHROPIC_BASE_URL: "user-url", AGENT_ENV_TEST_USER: "before", TACK_AGENT_ENV_TEST: "current" });
  for (const name of ["ANTHROPIC_AUTH_TOKEN", PRE_GATEWAY_ENV, ...SESSION_VARS]) expect(baseEnv?.[name]).toBeUndefined();
});

test("runAgent without a pre-gateway snapshot keeps the user's own ANTHROPIC_* and drops Claude session vars", async () => {
  delete process.env[PRE_GATEWAY_ENV];
  process.env.ANTHROPIC_BASE_URL = "user-url";
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  setClaudeSessionVars();

  const baseEnv = await runBaseEnv();

  expect(baseEnv?.ANTHROPIC_BASE_URL).toBe("user-url");
  for (const name of SESSION_VARS) expect(baseEnv?.[name]).toBeUndefined();
});
