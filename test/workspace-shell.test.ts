import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { tmuxEnsureWorkspaceSession, tmuxWorkspaceSessionName, workspaceStatusHintText } from "../src/session/tmux";

describe("workspace tmux sessions", () => {
  test("names sessions separately from supervisors", () => {
    expect(tmuxWorkspaceSessionName("agt_123")).toBe("tack-ws-agt_123");
  });

  test("hints show the return destination and nested prefix", () => {
    for (const destination of ["dashboard", "cli"] as const) {
      for (const nested of [false, true]) {
        const hint = workspaceStatusHintText("PR #12", "penny", destination, "C-b", nested);
        expect(hint).toContain(destination === "dashboard" ? "back to dashboard" : "leave");
        expect(hint).toContain(nested ? "C-b C-b d" : "C-b d");
        expect(hint).toContain("PR #12 · penny");
        expect(hint).not.toContain("new session");
      }
    }
  });

  test("creates with workspace environment on the private server and reuses existing sessions", () => {
    const calls: string[][] = [];
    const spawn = ((_cmd: string, args: string[]) => {
      calls.push(args);
      return { status: calls.length === 1 ? 1 : 0 };
    }) as typeof spawnSync;
    expect(tmuxEnsureWorkspaceSession("agt_123", "/work tree", { TACK_WORKSPACE_ID: "agt_123", TACK_RETURN_TO: "dashboard" }, "/bin/zsh", spawn)).toBe(true);
    expect(calls).toEqual([
      ["-L", "tack", "has-session", "-t", "=tack-ws-agt_123"],
      ["-L", "tack", "new-session", "-d", "-s", "tack-ws-agt_123", "-c", "/work tree", "env", "TACK_WORKSPACE_ID=agt_123", "TACK_RETURN_TO=dashboard", "/bin/zsh"],
    ]);
    const existing = (() => ({ status: 0 })) as typeof spawnSync;
    expect(tmuxEnsureWorkspaceSession("agt_123", "/work", {}, "/bin/sh", existing)).toBe(true);
  });
});

import { spyOn } from "bun:test";
import * as tmux from "../src/session/tmux";
import { runWorkspaceShell, shellExitNotice } from "../src/session/shell";
import type { AgentRow } from "../src/db";

const agent = { id: "agt_test", session_id: "ses_test", project_name: "penny", kind: "worker", worktree_path: "/tmp" } as AgentRow;

test("runner attaches to tmux or falls back to the shell", async () => {
  const available = spyOn(tmux, "tmuxAvailable").mockReturnValue(true);
  const ensure = spyOn(tmux, "tmuxEnsureWorkspaceSession").mockReturnValue(true);
  const hint = spyOn(tmux, "tmuxSetWorkspaceStatusHint").mockImplementation(() => {});
  const has = spyOn(tmux, "tmuxHasSession").mockReturnValue(true);
  const spawn = spyOn(Bun, "spawn").mockReturnValue({ exited: Promise.resolve(0) } as never);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await runWorkspaceShell(agent, [], "/tmp", "dashboard")).toBe(true);
    expect(spawn.mock.calls[0]![0]).toEqual(["tmux", "-L", "tack", "attach-session", "-t", "=tack-ws-agt_test"]);
    expect(await runWorkspaceShell(agent, [], "/tmp", "cli", false)).toBe(false);
    expect(spawn.mock.calls[1]![0]).toEqual([process.env.SHELL || "/bin/sh"]);
    expect(ensure).toHaveBeenCalledTimes(1);
  } finally { for (const mock of [available, ensure, hint, has, spawn, log]) mock.mockRestore(); }
});

test("parked notice includes the reattach shortcut", () => {
  expect(shellExitNotice(agent, [], { changes: [], ahead: 0 } as never, true)).toBe("agt_test · clean · shell parked · T to reattach");
});

test("bare tack refuses a nested dashboard while subcommands remain available", () => {
  const env = { ...process.env, TACK_HOME: `/tmp/tack-shell-guard-${process.pid}`, TACK_RETURN_TO: "dashboard" };
  const bare = spawnSync(process.execPath, ["run", "./bin/tack.ts"], { env, encoding: "utf8" });
  expect(bare.status).toBe(1);
  expect(bare.stderr).toContain("exit (or C-b d) to return to the dashboard");
  const help = spawnSync(process.execPath, ["run", "./bin/tack.ts", "--help"], { env, encoding: "utf8" });
  expect(help.status).toBe(0);
});
