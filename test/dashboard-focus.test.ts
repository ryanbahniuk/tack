import { describe, expect, test } from "bun:test";
import { dashboardFooterHint, boardFooterHint, KEY_HINT, paneNavInput, prefixToInk } from "../src/cli/dashboard-focus";
import { parsePaneNavBindings, tmuxPaneNavKeys, installDashboardPaneNav, setDashboardPaneMarker, uninstallDashboardPaneNav } from "../src/session/tmux";
import { readFileSync } from "node:fs";
import type { spawnSync } from "node:child_process";

const lines = "bind-key -r -T prefix h select-pane -L\nbind-key -T prefix l select-pane -R\nbind-key -T prefix k select-pane -U\nbind-key -T prefix j select-pane -D";
const nav = { prefix: "C-a", left: "h", right: "l", up: "k", down: "j", lines: parsePaneNavBindings(lines) };

describe("dashboard focus", () => {
  test("parses repeats and skips wrapped or missing bindings", () => {
    expect(nav.lines.left?.repeat).toBe(true);
    expect(nav.lines.right?.repeat).toBe(false);
    expect(nav.lines.up?.key).toBe("k");
    expect(nav.lines.down?.key).toBe("j");
    expect(parsePaneNavBindings("bind-key -T prefix h if-shell -F '#{@tack-dashboard}' x y\nbind-key -T prefix j if-shell -F '#{@tack-dashboard-vertical}' x y")).toEqual({});
  });
  test("falls back when tmux is unavailable", () => {
    const spawn = (() => ({ status: 1, stdout: "" })) as unknown as typeof spawnSync;
    expect(tmuxPaneNavKeys(spawn)).toEqual({ prefix: "C-b", left: "h", right: "l", up: "k", down: "j", lines: {} });
  });
  test("maps control prefixes and recognizes split and combined chords", () => {
    expect(prefixToInk("C-a")?.byte).toBe("\x01");
    expect(prefixToInk("C-Space")).toBeNull();
    const first = paneNavInput("a", { ctrl: true }, nav, 0, 100);
    expect(paneNavInput("h", {}, nav, first.pendingAt, 200).focus).toBe("left");
    expect(paneNavInput("\x01l", {}, nav, 0, 200).focus).toBe("right");
    expect(paneNavInput("h", {}, nav, first.pendingAt, 1200).consumed).toBe(false);
    expect(paneNavInput("j", {}, nav, first.pendingAt, 200).focus).toBe("down");
    expect(paneNavInput("k", {}, nav, first.pendingAt, 200).focus).toBe("up");
    expect(paneNavInput("\x01k", {}, nav, 0, 200).focus).toBe("up");
    expect(paneNavInput("\x01j", {}, nav, 0, 200).focus).toBe("down");
  });
  test("footer follows focus and hides focus keys in narrow mode", () => {
    expect(dashboardFooterHint("inbox", true, true, nav)).toContain("y/n plan");
    expect(dashboardFooterHint("inbox", true, false, nav)).toContain("hold/unhold");
    expect(dashboardFooterHint("inbox", true, false, nav)).toContain("C-a h/l focus");
    expect(dashboardFooterHint("inbox", false, false, nav)).toContain("y/n plan");
    expect(dashboardFooterHint("inbox", false, false, nav)).not.toContain("focus");
  });
  test("board footer follows focus and available directions", () => {
    expect(boardFooterHint("prs", true, nav, true)).toContain("j/k move · o open in browser · c copy link · p poll now · R review with persona · f auto-fix: on→off · S squash & rebase · enter actions · g go to session · s layout · q quit");
    expect(boardFooterHint("prs", true, nav, false)).toContain("f auto-fix: off→on");
    expect(boardFooterHint("inbox", true, nav, true)).toContain("y/n plan");
    expect(boardFooterHint("prs", true, nav, true)).toContain("C-a h/j/k/l focus");
    expect(boardFooterHint("hold", false, nav, false)).toContain("C-a j/k focus");
    expect(boardFooterHint("hold", true, { ...nav, prefix: "F12" }, false)).toEndWith("tab focus");
  });
  test("sessions focus in the split inbox shows the session key hint", () => {
    expect(dashboardFooterHint("inbox", true, false, nav)).toStartWith(KEY_HINT);
    expect(dashboardFooterHint("inbox", true, false, nav)).toContain("j/k move · space expand");
  });
  test("pane markers are controlled independently", () => {
    const oldTmux = process.env.TMUX, oldPane = process.env.TMUX_PANE;
    process.env.TMUX = "server"; process.env.TMUX_PANE = "%1";
    const calls: string[][] = [];
    const spawn = ((_cmd: string, args: string[]) => { calls.push(args); return { status: 0, stdout: "" }; }) as unknown as typeof spawnSync;
    try {
      setDashboardPaneMarker({ horizontal: false, vertical: true }, spawn);
      expect(calls[0]).toContain("-u");
      expect(calls[0]).toContain("@tack-dashboard");
      expect(calls[1]).toContain("@tack-dashboard-vertical");
      expect(calls[1]).toContain("1");
      setDashboardPaneMarker({ horizontal: true, vertical: false }, spawn);
      expect(calls[2]).toContain("1");
      expect(calls[3]).toContain("-u");
    } finally { if (oldTmux === undefined) delete process.env.TMUX; else process.env.TMUX = oldTmux; if (oldPane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = oldPane; }
  });
  test("upgrade saves newly wrapped bindings alongside existing originals", () => {
    const oldTmux = process.env.TMUX, oldPane = process.env.TMUX_PANE;
    process.env.TMUX = "server"; process.env.TMUX_PANE = "%1";
    let saved = JSON.stringify(lines.split("\n").slice(0, 2));
    const sources: string[] = [];
    const spawn = ((_cmd: string, args: string[]) => {
      if (args[0] === "-V") return { status: 0, stdout: "tmux 3.4" };
      if (args[0] === "list-keys") return { status: 0, stdout: lines.split("\n").slice(2).join("\n") };
      if (args[0] === "show-options") return { status: 0, stdout: saved };
      if (args[0] === "set-option" && args.includes("@tack-dashboard-saved")) saved = args.at(-1)!;
      if (args[0] === "list-panes") return { status: 0, stdout: "" };
      if (args[0] === "source-file") sources.push(readFileSync(args[1]!, "utf8"));
      return { status: 0, stdout: "" };
    }) as unknown as typeof spawnSync;
    try {
      expect(installDashboardPaneNav(nav, spawn)).toBe(true);
      expect(JSON.parse(saved)).toEqual(lines.split("\n"));
      uninstallDashboardPaneNav(spawn);
      expect(sources[1]?.trim()).toBe(lines);
    } finally { if (oldTmux === undefined) delete process.env.TMUX; else process.env.TMUX = oldTmux; if (oldPane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = oldPane; }
  });
  test("wraps and restores bindings only after the last marked pane exits", () => {
    const oldTmux = process.env.TMUX, oldPane = process.env.TMUX_PANE;
    process.env.TMUX = "server"; process.env.TMUX_PANE = "%1";
    let saved = "", marked = "1";
    const sources: string[] = [], calls: string[][] = [];
    const spawn = ((_cmd: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "-V") return { status: 0, stdout: "tmux 3.4" };
      if (args[0] === "list-keys") return { status: 0, stdout: lines };
      if (args[0] === "show-options") return { status: saved ? 0 : 1, stdout: saved };
      if (args[0] === "set-option" && args.includes("@tack-dashboard-saved")) { saved = args.includes("-u") ? "" : args.at(-1)!; }
      if (args[0] === "list-panes") return { status: 0, stdout: `${marked}\n` };
      if (args[0] === "source-file") sources.push(readFileSync(args[1]!, "utf8"));
      return { status: 0, stdout: "" };
    }) as unknown as typeof spawnSync;
    try {
      expect(installDashboardPaneNav(nav, spawn)).toBe(true);
      expect(sources[0]).toContain("bind-key -r -T prefix");
      const wrapped = sources[0]!.trim().split("\n");
      expect(wrapped).toHaveLength(4);
      expect(wrapped.slice(0, 2).every(line => line.includes("#{@tack-dashboard}"))).toBe(true);
      expect(wrapped.slice(2).every(line => line.includes("#{@tack-dashboard-vertical}"))).toBe(true);
      expect(JSON.parse(saved)).toEqual(lines.split("\n"));
      uninstallDashboardPaneNav(spawn);
      expect(sources).toHaveLength(1);
      marked = "vertical";
      uninstallDashboardPaneNav(spawn);
      expect(sources).toHaveLength(1);
      marked = "";
      uninstallDashboardPaneNav(spawn);
      expect(sources[1]?.trim()).toBe(lines);
      expect(saved).toBe("");
      expect(calls.every(args => !args.includes("-L"))).toBe(true);
      expect(calls.some(args => args.includes("#{@tack-dashboard}#{@tack-dashboard-vertical}"))).toBe(true);
      expect(calls.some(args => args.includes("-u") && args.includes("@tack-dashboard-vertical"))).toBe(true);
    } finally { if (oldTmux === undefined) delete process.env.TMUX; else process.env.TMUX = oldTmux; if (oldPane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = oldPane; }
  });
});
