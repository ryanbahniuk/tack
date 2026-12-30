import { describe, expect, spyOn, test } from "bun:test";
import type { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { LOGS_DIR } from "../src/paths";
import { adoptDashboardClient } from "../src/dashboard/attached-env";
import { startBackgroundDuties } from "../src/duties";
import { launcherAlive, registerLauncherClient, takeRequest, unregisterLauncherClient, writeRequest } from "../src/dashboard/handoff-request";
import { createViewHost, type ViewExit } from "../src/dashboard/host";
import { muteConsole, runLauncherLoop, type LauncherDeps } from "../src/dashboard/launcher";
import { dashboardDir, readState, updateState } from "../src/dashboard/state";
import type { TackConfig } from "../src/config/schema";
import { createSession, deleteSession, setSessionStatus } from "../src/db";

const reset = () => rmSync(dashboardDir(), { recursive: true, force: true });

function clients(list: { view?: string; dashboard?: string }) {
  const calls: string[][] = [];
  const spawn = ((_cmd: string, argv: string[]) => {
    const [, , command, ...args] = argv;
    calls.push([command!, ...args]);
    if (command === "list-panes") return { status: 0, stdout: "%1\tsessions\t/dev/pane\t1\n" };
    if (command === "list-clients") {
      const tty = args.includes("=tack-dashboard") ? list.dashboard : list.view;
      return { status: 0, stdout: tty ? `5\t4242\t${tty}\t${tty}\n` : "" };
    }
    return { status: 0, stdout: "" };
  }) as unknown as typeof spawnSync;
  return { calls, spawn };
}

describe("hand-off from a view", () => {
  test("inside the dashboard it records the request and detaches the launcher's client", () => {
    reset();
    registerLauncherClient(4242);
    const tmux = clients({ view: "/dev/pane", dashboard: "/dev/outer" });
    const exits: ViewExit[] = [];
    createViewHost("sessions", true, exit => exits.push(exit), { spawn: tmux.spawn }).handoff({ kind: "resume", id: "ses_a" });
    expect(exits).toEqual([]);
    expect(tmux.calls).toContainEqual(["detach-client", "-t", "/dev/outer"]);
    expect(takeRequest(4242)).toEqual({ kind: "handoff", launch: { kind: "resume", id: "ses_a" }, from: "sessions" });
    expect(takeRequest(4242)).toBeUndefined();
  });
  test("from a standalone client it runs in the view's own terminal", () => {
    reset();
    const exits: ViewExit[] = [];
    createViewHost("sessions", true, exit => exits.push(exit), { spawn: clients({ view: "/dev/mine", dashboard: "/dev/outer" }).spawn }).handoff({ kind: "ops" });
    expect(exits).toEqual([{ kind: "handoff", launch: { kind: "ops" } }]);
  });
  test("run directly in a terminal it never talks to tmux", () => {
    const tmux = clients({});
    const exits: ViewExit[] = [];
    const host = createViewHost("prs", false, exit => exits.push(exit), { spawn: tmux.spawn });
    host.handoff({ kind: "config" });
    host.quit();
    expect(exits).toEqual([{ kind: "handoff", launch: { kind: "config" } }, { kind: "exit" }]);
    expect(tmux.calls).toEqual([]);
  });
  test("with no launcher attached to the dashboard it falls back to its own pane", () => {
    reset();
    const exits: ViewExit[] = [];
    createViewHost("sessions", true, exit => exits.push(exit), { spawn: clients({ view: "/dev/pane", dashboard: "/dev/outer" }).spawn }).handoff({ kind: "ops" });
    expect(exits).toEqual([{ kind: "handoff", launch: { kind: "ops" } }]);
  });
  test("q in the dashboard asks the launcher to tear everything down", () => {
    reset();
    registerLauncherClient(4242);
    createViewHost("sessions", true, () => {}, { spawn: clients({ view: "/dev/pane", dashboard: "/dev/outer" }).spawn }).quit();
    expect(takeRequest(4242)).toEqual({ kind: "quit" });
  });
});

function launcher(steps: Awaited<ReturnType<LauncherDeps["attach"]>>[], results: { config: TackConfig | null; notice: string }[] = []) {
  const events: string[] = [];
  const deps: LauncherDeps = {
    ensure: () => { events.push("ensure"); return true; },
    attach: async () => { events.push("attach"); return steps.shift()!; },
    handoff: async launch => { events.push(`run ${launch.kind}`); return results.shift() ?? { config: null, notice: "" }; },
    teardown: () => { events.push("teardown"); },
    duties: () => { events.push("duties start"); return async () => { events.push("duties stop"); }; },
  };
  return { events, deps };
}

describe("launcher", () => {
  const detached = { code: 0, reattach: false };
  const handoff = { code: 0, reattach: false, request: { kind: "handoff" as const, launch: { kind: "create" as const }, from: "prs" as const } };

  test("runs a hand-off, records its notice for that view and reattaches", async () => {
    reset();
    const run = launcher([handoff, detached], [{ config: null, notice: "workspace ready" }]);
    await runLauncherLoop(null, run.deps);
    expect(run.events).toEqual(["ensure", "duties start", "attach", "run create", "ensure", "attach", "duties stop"]);
    expect(readState().notice).toMatchObject({ view: "prs", text: "workspace ready" });
  });
  test("restarts background duties once when a hand-off changes the config", async () => {
    const run = launcher([handoff, detached], [{ config: {} as TackConfig, notice: "" }]);
    await runLauncherLoop(null, run.deps);
    expect(run.events.filter(e => e === "duties start")).toHaveLength(2);
    expect(run.events.filter(e => e === "duties stop")).toHaveLength(2);
  });
  test("a hand-off that changes the config records its pane sizes for the next layout", async () => {
    reset();
    const panes = { sessions: 70, hold: 30, inbox: 60, prs: 40 };
    const run = launcher([handoff, detached], [{ config: { dashboard: { panes } } as TackConfig, notice: "" }]);
    await runLauncherLoop(null, run.deps);
    expect(readState().panes).toEqual(panes);
  });
  test("prefix d leaves the sessions running", async () => {
    const run = launcher([detached]);
    await runLauncherLoop(null, run.deps);
    expect(run.events).not.toContain("teardown");
  });
  test("q tears the sessions down", async () => {
    const run = launcher([{ code: 0, reattach: false, request: { kind: "quit" } }]);
    await runLauncherLoop(null, run.deps);
    expect(run.events).toContain("teardown");
  });
  test("reattaches after a prefix binding replaced its client", async () => {
    const run = launcher([{ code: 0, reattach: true }, detached]);
    await runLauncherLoop(null, run.deps);
    expect(run.events.filter(e => e === "attach")).toHaveLength(2);
  });
  test("is considered alive only while a registered client process exists", () => {
    reset();
    expect(launcherAlive()).toBe(false);
    registerLauncherClient(process.pid);
    expect(launcherAlive()).toBe(true);
    unregisterLauncherClient(process.pid);
    expect(launcherAlive()).toBe(false);
  });
});

describe("prefix bindings pressed in the dashboard", () => {
  test("tell the launcher to reattach and act on the selected session", () => {
    reset();
    mkdirSync(dashboardDir(), { recursive: true });
    updateState({ sessionId: "ses_selected" });
    const marker = join(dashboardDir(), "reattach-test");
    const env: NodeJS.ProcessEnv = { TACK_DASHBOARD_REATTACH: marker };
    adoptDashboardClient(env);
    expect(existsSync(marker)).toBe(true);
    expect(env).toEqual({ TACK_ATTACHED_SESSION: "ses_selected" });
  });
  test("change nothing for other attach clients", () => {
    const env: NodeJS.ProcessEnv = { TACK_ATTACHED_SESSION: "ses_x" };
    adoptDashboardClient(env);
    expect(env).toEqual({ TACK_ATTACHED_SESSION: "ses_x" });
  });
});

describe("launcher background duties", () => {
  test("poll PRs and Jira for unarchived sessions and publish their warnings", async () => {
    reset();
    const prs = await import("../src/projects/prs"), jira = await import("../src/projects/jira");
    const active = createSession({}), archived = createSession({});
    setSessionStatus(archived.id, "archived");
    const prIds: string[][] = [], jiraIds: string[][] = [];
    const spies = [
      spyOn(prs, "refreshSessionPrs").mockImplementation(async (_c, ids) => { prIds.push([...ids!]); return { ghMissing: true } as never; }),
      spyOn(jira, "refreshSessionJiraTickets").mockImplementation(async (_c, ids) => { jiraIds.push([...ids!]); return { unavailable: true } as never; }),
    ];
    const config = { projects: [], prWatch: { intervalSeconds: 3600, enabled: false }, jira: {} } as unknown as TackConfig;
    const stop = startBackgroundDuties(config);
    try {
      await Bun.sleep(20);
      for (const ids of [...prIds, ...jiraIds]) {
        expect(ids).toContain(active.id);
        expect(ids).not.toContain(archived.id);
      }
      expect(readState()).toMatchObject({ ghMissing: true, jiraUnavailable: true });
    } finally {
      await stop();
      spies.forEach(s => s.mockRestore());
      deleteSession(active.id);
      deleteSession(archived.id);
    }
  });
});

test("muteConsole sends direct process.stderr writes to dashboard.log and restores them afterwards", () => {
  const log = join(LOGS_DIR, "dashboard.log");
  rmSync(log, { force: true });
  const before = process.stderr.write;
  const unmute = muteConsole();
  expect(process.stderr.write).not.toBe(before);
  process.stderr.write("bind: Address already in use\n");
  unmute();
  expect(process.stderr.write).toBe(before);
  expect(readFileSync(log, "utf8")).toContain("bind: Address already in use");
});
