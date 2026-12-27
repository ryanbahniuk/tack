import { describe, expect, test } from "bun:test";
import type { spawnSync } from "node:child_process";
import { TACK_HOME } from "../src/paths";
import { effectiveLayout, layoutPanes, nextFocus } from "../src/dashboard/layout";
import { applyLayout, ensureDashboard, openViewWindow, paneCommand, setZoom, teardownDashboard, viewCommand, viewVisible, type TmuxDeps } from "../src/dashboard/tmux-session";
import { DASHBOARD_SESSION, VIEWS, viewSessionName } from "../src/dashboard/views";
import { tmuxSessionName, tmuxSupportsDashboard } from "../src/session/tmux";

interface FakePane { id: string; view: string; window: string; active: boolean }

function fakeTmux(width = 200, height = 50) {
  const sessions = new Map<string, Record<string, string>>();
  const commands = new Map<string, string[]>();
  let panes: FakePane[] = [];
  let zoomed = false;
  let next = 0;
  const calls: string[][] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const clients = new Map<string, string>();
  const target = (args: string[]) => args[args.indexOf("-t") + 1]!;
  const named = (value: string) => value.replace(/^=/, "").split(":")[0]!;
  const spawn = ((_cmd: string, argv: string[], options: { env?: NodeJS.ProcessEnv }) => {
    const [, , command, ...args] = argv;
    calls.push([command!, ...args]);
    if (options?.env) envs.push(options.env);
    const ok = (stdout = "") => ({ status: 0, stdout });
    switch (command) {
      case "has-session": return { status: sessions.has(named(target(args))) ? 0 : 1, stdout: "" };
      case "new-session": {
        const name = args[args.indexOf("-s") + 1]!;
        sessions.set(name, {});
        commands.set(name, args.slice(args.indexOf("-y") + 2));
        if (name === DASHBOARD_SESSION) panes = [{ id: `%${next++}`, view: "", window: "main", active: true }];
        return ok();
      }
      case "kill-session": {
        const name = named(target(args));
        sessions.delete(name);
        if (name === DASHBOARD_SESSION) panes = [];
        return ok();
      }
      case "set-option": {
        if (args[0] === "-p") {
          const pane = panes.find(p => p.id === target(args)) ?? panes.find(p => p.active)!;
          pane.view = args.at(-1)!;
        } else if (args.at(-2) === "@tack-version") sessions.get(named(target(args)))!["@tack-version"] = args.at(-1)!;
        return ok();
      }
      case "show-options": return ok(`${sessions.get(named(target(args)))?.["@tack-version"] ?? ""}\n`);
      case "display-message": return sessions.has(DASHBOARD_SESSION) ? ok(`${width}\t${height}\t${zoomed ? 1 : 0}\n`) : { status: 1, stdout: "" };
      case "list-panes": return ok(panes.filter(p => args.includes("-s") || p.window === "main").map(p => args.at(-1)!.startsWith("#{pane_tty}") ? `tty${p.id}\t${p.window === "main" ? 1 : 0}\t${zoomed ? 1 : 0}\t${p.active ? 1 : 0}\t1` : `${p.id}\t${p.view}\ttty${p.id}\t${p.active ? 1 : 0}`).join("\n"));
      case "list-clients": { const tty = clients.get(named(target(args))); return ok(tty ? `1\t10\t${tty}\t${tty}\n` : ""); }
      case "kill-pane": panes = panes.filter(p => p.id !== target(args)); return ok();
      case "split-window": { const id = `%${next++}`; panes.push({ id, view: "", window: "main", active: false }); return ok(`${id}\n`); }
      case "new-window": { const id = `%${next++}`; panes.push({ id, view: "", window: args[args.indexOf("-n") + 1]!, active: false }); return ok(`${id}\n`); }
      case "select-pane": panes.forEach(p => { p.active = p.id === target(args); }); return ok();
      case "resize-pane": zoomed = !zoomed; return ok();
      default: return ok();
    }
  }) as unknown as typeof spawnSync;
  let version = "one";
  const deps: TmuxDeps = { spawn, self: args => ({ command: "tack", args }), env: { PATH: "/bin", TACK_QUIET_RUNTIME_DRIFT: "1", SECRET_TOKEN: "hidden" }, version: () => version };
  return {
    deps, calls, envs, clients, sessions, commands,
    upgrade: () => { version = "two"; },
    shown: () => panes.filter(p => p.window === "main").map(p => p.view),
    isZoomed: () => zoomed,
  };
}

describe("layout to pane mapping", () => {
  const views = (layout: Parameters<typeof layoutPanes>[0], width: number) => layoutPanes(layout, width, 40).map(p => p.view).sort();
  test("wide terminals place each layout's views", () => {
    expect(views("board", 200)).toEqual(["hold", "inbox", "prs", "sessions"]);
    expect(views("split", 200)).toEqual(["insights", "sessions"]);
    expect(views("inbox", 200)).toEqual(["inbox", "sessions"]);
    expect(views("list", 200)).toEqual(["sessions"]);
    expect(views("insights", 200)).toEqual(["insights"]);
  });
  test("terminals under 140 columns collapse as the single-process dashboard did", () => {
    expect(views("board", 139)).toEqual(["hold", "prs", "sessions"]);
    expect(views("split", 139)).toEqual(["sessions"]);
    expect(views("inbox", 139)).toEqual(["inbox"]);
    expect(effectiveLayout("split", false)).toBe("list");
  });
  test("board splits sessions, prs and hold down the left and gives the inbox the right column", () => {
    expect(layoutPanes("board", 200, 40)).toEqual([
      { view: "sessions" },
      { view: "inbox", from: 0, direction: "-h", size: 90 },
      { view: "prs", from: 0, direction: "-v", size: 22 },
      { view: "hold", from: 2, direction: "-v", size: 10 },
    ]);
  });
  test("tab order is sessions, prs, hold, inbox and wraps both ways", () => {
    const present = ["sessions", "inbox", "prs", "hold"] as const;
    expect(nextFocus(present, "sessions", 1)).toBe("prs");
    expect(nextFocus(present, "inbox", 1)).toBe("sessions");
    expect(nextFocus(present, "sessions", -1)).toBe("inbox");
  });
});

describe("dashboard tmux sessions", () => {
  test("creates one status-less session per view plus the composed dashboard", () => {
    const tmux = fakeTmux();
    expect(ensureDashboard("board", { width: 200, height: 50 }, tmux.deps)).toBe(true);
    expect([...tmux.sessions.keys()].sort()).toEqual([DASHBOARD_SESSION, ...VIEWS.map(viewSessionName)].sort());
    for (const view of VIEWS) expect(tmux.calls).toContainEqual(["set-option", "-t", `=${viewSessionName(view)}:`, "status", "off"]);
    expect(tmux.shown().sort()).toEqual(["hold", "inbox", "prs", "sessions"]);
  });
  test("view sessions follow whichever client used them last", () => {
    const tmux = fakeTmux();
    ensureDashboard("list", { width: 100, height: 30 }, tmux.deps);
    expect(tmux.calls).toContainEqual(["set-option", "-w", "-t", "=tack-view-prs:", "window-size", "latest"]);
  });
  test("reattaching leaves current sessions running", () => {
    const tmux = fakeTmux();
    ensureDashboard("list", { width: 200, height: 50 }, tmux.deps);
    tmux.calls.length = 0;
    ensureDashboard("list", { width: 200, height: 50 }, tmux.deps);
    expect(tmux.calls.filter(c => ["new-session", "kill-session", "kill-pane", "split-window"].includes(c[0]!))).toEqual([]);
  });
  test("recreates every session after new code or config", () => {
    const tmux = fakeTmux();
    ensureDashboard("list", { width: 200, height: 50 }, tmux.deps);
    tmux.upgrade();
    tmux.calls.length = 0;
    ensureDashboard("list", { width: 200, height: 50 }, tmux.deps);
    expect(tmux.calls.filter(c => c[0] === "kill-session")).toHaveLength(VIEWS.length + 1);
    expect(tmux.calls.filter(c => c[0] === "new-session")).toHaveLength(VIEWS.length + 1);
  });
  test("switching layout rearranges panes without restarting view sessions", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    tmux.upgrade();
    tmux.calls.length = 0;
    applyLayout("split", tmux.deps);
    expect(tmux.shown().sort()).toEqual(["insights", "sessions"]);
    expect(tmux.calls.some(c => c[0] === "kill-session")).toBe(false);
  });
  test("teardown kills the dashboard first and the calling view's session last", () => {
    const tmux = fakeTmux();
    ensureDashboard("list", { width: 200, height: 50 }, tmux.deps);
    tmux.calls.length = 0;
    teardownDashboard(tmux.deps, "prs");
    expect(tmux.calls[0]).toEqual(["kill-session", "-t", `=${DASHBOARD_SESSION}`]);
    expect(tmux.calls.at(-1)).toEqual(["kill-session", "-t", "=tack-view-prs"]);
    expect(tmux.sessions.size).toBe(0);
  });
  test("view processes get this TACK_HOME even from an older server, and only listed variables", () => {
    const command = viewCommand("sessions", fakeTmux().deps);
    expect(command).toContain(`TACK_HOME=${TACK_HOME}`);
    expect(command).toContain("TACK_DASHBOARD_VIEW=sessions");
    expect(command.join(" ")).not.toContain("hidden");
    expect(command.slice(-4)).toEqual(["tack", "dashboard", "view", "sessions"]);
  });
  test("quiet runtime drift reaches view panes without entering the tmux server environment", () => {
    const tmux = fakeTmux();
    ensureDashboard("list", { width: 200, height: 50 }, tmux.deps);
    expect(tmux.commands.get("tack-view-prs")).toContain("TACK_QUIET_RUNTIME_DRIFT=1");
    expect(tmux.envs.length).toBeGreaterThan(0);
    expect(tmux.envs.every(env => !env.TACK_QUIET_RUNTIME_DRIFT)).toBe(true);
  });
  test("a failed view stays on screen with its error until restarted", () => {
    expect(viewCommand("prs", fakeTmux().deps).join(" ")).toContain("failed (exit %s) · press enter to restart");
  });
  test("dashboard panes attach to view sessions nested and by exact name", () => {
    const script = paneCommand("prs", fakeTmux().deps)[2]!;
    expect(script).toStartWith("unset TMUX TMUX_PANE\n");
    expect(script).toContain("tmux -L tack attach-session -t =tack-view-prs");
  });
  test("zoom toggles only when the wanted state differs", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    setZoom("prs", true, tmux.deps);
    setZoom("prs", true, tmux.deps);
    expect(tmux.isZoomed()).toBe(true);
    setZoom("prs", false, tmux.deps);
    expect(tmux.isZoomed()).toBe(false);
  });
  test("tickets open in their own window of the dashboard session", () => {
    const tmux = fakeTmux();
    ensureDashboard("list", { width: 200, height: 50 }, tmux.deps);
    expect(openViewWindow("tickets", tmux.deps)).toBe(true);
    expect(tmux.calls.find(c => c[0] === "new-window")).toContain("tickets");
    expect(tmux.shown()).toEqual(["sessions"]);
  });
  test("a view is visible only while some client can see it", () => {
    const tmux = fakeTmux();
    ensureDashboard("list", { width: 200, height: 50 }, tmux.deps);
    expect(viewVisible("sessions", tmux.deps)).toBe(false);
    tmux.clients.set("tack-view-sessions", "/dev/ttys9");
    expect(viewVisible("sessions", tmux.deps)).toBe(true);
  });
  test("view and dashboard names never match a supervisor session's name", () => {
    const supervisor = tmuxSessionName("ses_0123abcd");
    for (const name of [DASHBOARD_SESSION, ...VIEWS.map(viewSessionName)]) {
      expect(name).not.toBe(supervisor);
      expect(name).not.toContain("ses_");
      expect(name).not.toBe(tmuxSessionName("ops"));
    }
  });
  test("requires tmux 3.0", () => {
    const version = (stdout: string) => (() => ({ status: 0, stdout })) as unknown as typeof spawnSync;
    expect(tmuxSupportsDashboard(version("tmux 2.9a\n"))).toBe(false);
    expect(tmuxSupportsDashboard(version("tmux 3.0\n"))).toBe(true);
    expect(tmuxSupportsDashboard(version("tmux next-3.6\n"))).toBe(true);
  });
});
