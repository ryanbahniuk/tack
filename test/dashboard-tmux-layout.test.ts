import { describe, expect, test } from "bun:test";
import type { spawnSync } from "node:child_process";
import { TACK_HOME } from "../src/paths";
import { effectiveLayout, layoutPanes, nextFocus } from "../src/dashboard/layout";
import {
  applyLayout, ensureDashboard, keyBarLines, keyBarStatus, openViewWindow, paneCommand, publishViewKeys, setZoom, syncKeyBar, teardownDashboard, viewCommand, viewVisible, type TmuxDeps,
} from "../src/dashboard/tmux-session";
import { createViewHost } from "../src/dashboard/host";
import { DASHBOARD_SESSION, VIEW_TITLES, VIEWS, viewSessionName } from "../src/dashboard/views";
import { KEY_HINT, boardFooterHint } from "../src/cli/dashboard-focus";
import { tmuxSessionName, tmuxSupportsDashboard } from "../src/session/tmux";

interface FakePane { id: string; view: string; window: string; active: boolean; options: Record<string, string> }

function fakeTmux(width = 200, height = 50) {
  const sessions = new Map<string, Record<string, string>>();
  const globals: Record<string, string> = {};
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
        if (name === DASHBOARD_SESSION) panes = [{ id: `%${next++}`, view: "", window: "main", active: true, options: {} }];
        return ok();
      }
      case "kill-session": {
        const name = named(target(args));
        sessions.delete(name);
        if (name === DASHBOARD_SESSION) panes = [];
        return ok();
      }
      case "set-option": {
        const unset = args.includes("-u");
        const rest = args.filter(a => !["-p", "-g", "-u", "-w"].includes(a));
        const t = rest[0] === "-t" ? rest[1]! : undefined;
        const [name, value = ""] = rest.slice(t ? 2 : 0);
        const store = args.includes("-p") ? (panes.find(p => p.id === t) ?? panes.find(p => p.active)!).options
          : args.includes("-g") ? globals : args.includes("-w") ? {} : sessions.get(named(t!))!;
        if (unset) delete store[name!]; else store[name!] = value;
        if (args.includes("-p") && name === "@tack-view") (panes.find(p => p.id === t) ?? panes.find(p => p.active)!).view = value;
        return ok();
      }
      case "show-options": return ok(`${sessions.get(named(target(args)))?.["@tack-version"] ?? ""}\n`);
      case "display-message": return sessions.has(DASHBOARD_SESSION) ? ok(`${width}\t${height}\t${zoomed ? 1 : 0}\n`) : { status: 1, stdout: "" };
      case "list-panes": {
        const shown = panes.filter(p => args.includes("-s") || p.window === "main");
        const value = (p: FakePane, key: string): string => ({
          pane_id: p.id, pane_tty: `tty${p.id}`, pane_active: p.active ? "1" : "0", window_active: p.window === "main" ? "1" : "0",
          window_zoomed_flag: zoomed ? "1" : "0", session_attached: "1", window_width: String(width),
          window_panes: String(panes.filter(q => q.window === p.window).length),
        } as Record<string, string>)[key] ?? p.options[key] ?? sessions.get(DASHBOARD_SESSION)?.[key] ?? globals[key] ?? "";
        return ok(shown.map(p => args.at(-1)!.replace(/#\{([^}]+)\}/g, (_, key: string) => value(p, key))).join("\n"));
      }
      case "list-clients": { const tty = clients.get(named(target(args))); return ok(tty ? `1\t10\t${tty}\t${tty}\n` : ""); }
      case "kill-pane": panes = panes.filter(p => p.id !== target(args)); return ok();
      case "split-window": { const id = `%${next++}`; panes.push({ id, view: "", window: "main", active: false, options: {} }); return ok(`${id}\n`); }
      case "new-window": { const id = `%${next++}`; panes.push({ id, view: "", window: args[args.indexOf("-n") + 1]!, active: false, options: {} }); return ok(`${id}\n`); }
      case "select-pane": panes.forEach(p => { p.active = p.id === target(args); }); return ok();
      case "resize-pane": zoomed = !zoomed; return ok();
      default: return ok();
    }
  }) as unknown as typeof spawnSync;
  let version = "one";
  const deps: TmuxDeps = { spawn, self: args => ({ command: "tack", args }), env: { PATH: "/bin", TACK_QUIET_RUNTIME_DRIFT: "1", SECRET_TOKEN: "hidden" }, version: () => version };
  return {
    deps, calls, envs, clients, sessions, commands, globals,
    pane: (view: string) => panes.find(p => p.view === view),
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
  test("board stacks sessions over hold on the left and inbox over PRs on the right, 80/20 each by default", () => {
    expect(layoutPanes("board", 200, 40)).toEqual([
      { view: "sessions" },
      { view: "inbox", from: 0, direction: "-h", size: 90 },
      { view: "hold", from: 0, direction: "-v", size: 8 },
      { view: "prs", from: 1, direction: "-v", size: 8 },
    ]);
  });
  test("board pane heights follow the configured percents", () => {
    expect(layoutPanes("board", 200, 40, { sessions: 60, hold: 40, inbox: 50, prs: 50 })).toEqual([
      { view: "sessions" },
      { view: "inbox", from: 0, direction: "-h", size: 90 },
      { view: "hold", from: 0, direction: "-v", size: 16 },
      { view: "prs", from: 1, direction: "-v", size: 20 },
    ]);
  });
  test("a narrow board stacks sessions, hold and PRs, with sessions and hold sharing what PRs leave", () => {
    expect(layoutPanes("board", 139, 40)).toEqual([
      { view: "sessions" },
      { view: "prs", from: 0, direction: "-v", size: 8 },
      { view: "hold", from: 0, direction: "-v", size: 6 },
    ]);
  });
  test("every board pane keeps at least one cell in a tiny window", () => {
    for (const spec of layoutPanes("board", 200, 3, { sessions: 99, hold: 1, inbox: 99, prs: 1 }).slice(1)) expect(spec.size).toBeGreaterThanOrEqual(1);
    for (const spec of layoutPanes("board", 100, 3).slice(1)) expect(spec.size).toBeGreaterThanOrEqual(1);
  });
  test("tab order runs down the left column then the right and wraps both ways", () => {
    const present = ["sessions", "inbox", "prs", "hold"] as const;
    expect(nextFocus(present, "sessions", 1)).toBe("hold");
    expect(nextFocus(present, "hold", 1)).toBe("inbox");
    expect(nextFocus(present, "inbox", 1)).toBe("prs");
    expect(nextFocus(present, "prs", 1)).toBe("sessions");
    expect(nextFocus(present, "sessions", -1)).toBe("prs");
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
  test("board splits use the pane sizes the launcher recorded", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, { ...tmux.deps, panes: () => ({ sessions: 70, hold: 30, inbox: 60, prs: 40 }) });
    expect(tmux.calls.filter(c => c[0] === "split-window").map(c => c[c.indexOf("-l") + 1])).toEqual(["90", "15", "20"]);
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

describe("pane titles", () => {
  test("the pane border shows each view's readable title and nothing else", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    expect(tmux.calls).toContainEqual(["set-option", "-w", "-t", `=${DASHBOARD_SESSION}:main`, "pane-border-format", "#{?pane_active,#[fg=cyan bold],} #{@tack-title} "]);
    for (const view of ["sessions", "prs", "hold", "inbox"]) expect(tmux.pane(view)?.options["@tack-title"]).toBe(VIEW_TITLES[view as keyof typeof VIEW_TITLES]);
    expect(tmux.pane("prs")?.options["@tack-title"]).toBe("Open PRs");
    expect(tmux.pane("hold")?.options["@tack-title"]).toBe("On hold");
  });
  test("panes added by a layout change and view windows are titled too", () => {
    const tmux = fakeTmux();
    ensureDashboard("list", { width: 200, height: 50 }, tmux.deps);
    applyLayout("split", tmux.deps);
    expect(tmux.pane("insights")?.options["@tack-title"]).toBe("Insights");
    openViewWindow("todos", tmux.deps);
    expect(tmux.pane("todos")?.options["@tack-title"]).toBe("To-dos");
  });
});

describe("bottom key bar", () => {
  const sessionOption = (tmux: ReturnType<typeof fakeTmux>, name: string) => tmux.sessions.get(DASHBOARD_SESSION)?.[name];
  const keys = (tmux: ReturnType<typeof fakeTmux>, view: string) => [0, 1, 2].map(i => tmux.pane(view)?.options[`@tack-keys-${i}`]).filter(Boolean);

  test("the dashboard session draws a dim bar at the bottom from the active pane's key lines", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    expect(sessionOption(tmux, "status")).toBe("on");
    expect(sessionOption(tmux, "status-position")).toBe("bottom");
    expect(sessionOption(tmux, "status-style")).toContain("dim");
    for (const i of [0, 1, 2]) expect(sessionOption(tmux, `status-format[${i}]`)).toBe(`#[align=left]#{@tack-keys-${i}}`);
  });
  test("each view's hint lands on its own pane, with the focus keys shown once at the end", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    publishViewKeys("prs", boardFooterHint("prs", true), tmux.deps);
    publishViewKeys("sessions", KEY_HINT, tmux.deps);
    const prs = keys(tmux, "prs").join(" ");
    expect(prs).toStartWith("j/k move");
    expect(prs).toContain("f auto-fix: on→off");
    expect(prs.match(/←↓↑→ focus/g)).toHaveLength(1);
    expect(keys(tmux, "sessions").join(" ")).toStartWith("s layout · [/] range");
    expect(keys(tmux, "sessions").every(line => Bun.stringWidth(line) <= 200)).toBe(true);
    expect(keys(tmux, "hold")).toEqual(["tab or C-b ←↓↑→ focus"]);
  });
  test("the bar grows to the lines the widest hint needs, up to three", () => {
    const tmux = fakeTmux(200);
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    publishViewKeys("sessions", KEY_HINT, tmux.deps);
    expect(sessionOption(tmux, "status")).toBe("2");
    const narrow = fakeTmux(60);
    ensureDashboard("list", { width: 60, height: 30 }, narrow.deps);
    publishViewKeys("sessions", KEY_HINT, narrow.deps);
    expect(sessionOption(narrow, "status")).toBe("3");
    expect(keys(narrow, "sessions")).toHaveLength(3);
    expect(keys(narrow, "sessions").at(-1)).toEndWith(" …");
  });
  test("status line counts and wrapping follow the width", () => {
    expect(keyBarLines("", 80)).toEqual([]);
    expect(keyBarLines("a · b", 80)).toEqual(["a · b"]);
    expect(keyBarLines(KEY_HINT, 400)).toHaveLength(1);
    expect(keyBarLines(KEY_HINT, 160)).toHaveLength(2);
    expect(keyBarLines(KEY_HINT, 40)).toHaveLength(3);
    expect(keyBarLines(KEY_HINT, 40).every(line => Bun.stringWidth(line) <= 40)).toBe(true);
    expect([0, 1, 2, 3, 7].map(keyBarStatus)).toEqual(["on", "on", "2", "3", "3"]);
  });
  test("a single-pane layout leaves out the focus keys", () => {
    const tmux = fakeTmux();
    ensureDashboard("list", { width: 200, height: 50 }, tmux.deps);
    publishViewKeys("sessions", KEY_HINT, tmux.deps);
    expect(keys(tmux, "sessions").join(" ")).not.toContain("focus");
  });
  test("a view window that publishes nothing shows an empty bar, not another pane's hint", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    publishViewKeys("sessions", KEY_HINT, tmux.deps);
    openViewWindow("tickets", tmux.deps);
    syncKeyBar(tmux.deps);
    expect(keys(tmux, "tickets")).toEqual([]);
  });
  test("panes recreated by a layout change get their view's hint back without the view republishing", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    publishViewKeys("prs", boardFooterHint("prs", false), tmux.deps);
    applyLayout("list", tmux.deps);
    applyLayout("board", tmux.deps);
    expect(keys(tmux, "prs").join(" ")).toContain("f auto-fix: off→on");
  });
  test("resyncing with nothing changed sets no options", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    publishViewKeys("sessions", KEY_HINT, tmux.deps);
    tmux.calls.length = 0;
    syncKeyBar(tmux.deps);
    expect(tmux.calls.map(c => c[0])).toEqual(["list-panes"]);
  });
  test("teardown forgets published hints", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    publishViewKeys("sessions", KEY_HINT, tmux.deps);
    teardownDashboard(tmux.deps);
    expect(Object.keys(tmux.globals).filter(k => k.startsWith("@tack-hint-"))).toEqual([]);
  });
});

describe("view hosts publishing keys", () => {
  test("a dashboard view publishes a hint once and again only when its text changes", () => {
    const tmux = fakeTmux();
    ensureDashboard("board", { width: 200, height: 50 }, tmux.deps);
    const host = createViewHost("prs", true, () => {}, tmux.deps);
    const published = () => tmux.calls.filter(c => c[0] === "set-option" && c.includes("@tack-hint-prs")).length;
    host.publishKeys(boardFooterHint("prs", true));
    host.publishKeys(boardFooterHint("prs", true));
    expect(published()).toBe(1);
    host.publishKeys(boardFooterHint("prs", false));
    expect(published()).toBe(2);
    expect(tmux.globals["@tack-hint-prs"]).toContain("f auto-fix: off→on");
  });
  test("a view outside the dashboard never touches tmux for its hint", () => {
    const tmux = fakeTmux();
    const host = createViewHost("prs", false, () => {}, tmux.deps);
    expect(host.inDashboard).toBe(false);
    host.publishKeys(KEY_HINT);
    expect(tmux.calls).toEqual([]);
  });
});
