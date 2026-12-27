import { expect, test, mock } from "bun:test";
import { agentWaitTerminal } from "../src/mcp/supervisor-server";
import { nudgePrWatch } from "../src/agent/execute";
import type { AgentRow } from "../src/db";
import type { TackConfig } from "../src/config/schema";

const fix = { kind: "pr_fix", workspace_type: null, fix_target_pr_id: "pr", status: "done", post_fixed_at: null, fix_outcome: null, session_id: "session", session_pr_id: "pr" } as AgentRow;

test("waiting includes post-fix unless signing is blocked or the watcher is disabled", () => {
  expect(agentWaitTerminal(fix, true)).toBe(false);
  expect(agentWaitTerminal({ ...fix, fix_outcome: "awaiting_signature" }, true)).toBe(true);
  expect(agentWaitTerminal(fix, false)).toBe(true);
  expect(agentWaitTerminal({ ...fix, status: "failed" }, true)).toBe(true);
});

test("completed fix nudges its PR watcher without propagating failures", async () => {
  const trigger = mock(async () => { throw new Error("offline"); });
  const config = {} as TackConfig;
  nudgePrWatch(fix, config, trigger);
  await Promise.resolve();
  expect(trigger).toHaveBeenCalledWith("session", config, undefined, { prId: "pr" });
  nudgePrWatch({ ...fix, kind: null, fix_target_pr_id: null }, config, trigger);
  expect(trigger).toHaveBeenCalledTimes(1);
});
