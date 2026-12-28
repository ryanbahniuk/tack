import { describe, expect, test } from "bun:test";
import { boardFooterHint, focusHint, navigationHint } from "../src/cli/dashboard-focus";
import { restoreLegacyPaneNav } from "../src/session/tmux";
import { readFileSync } from "node:fs";
import type { spawnSync } from "node:child_process";

const saved = ["bind-key -r -T prefix h select-pane -L", "bind-key -T prefix l select-pane -R"];

function restore(markers: string) {
  const oldTmux = process.env.TMUX, oldPane = process.env.TMUX_PANE;
  process.env.TMUX = "server"; process.env.TMUX_PANE = "%1";
  const calls: string[][] = [], sources: string[] = [];
  const spawn = ((_cmd: string, args: string[]) => {
    calls.push(args);
    if (args[0] === "show-options") return { status: 0, stdout: JSON.stringify(saved) };
    if (args[0] === "list-panes") return { status: 0, stdout: markers };
    if (args[0] === "source-file") sources.push(readFileSync(args[1]!, "utf8"));
    return { status: 0, stdout: "" };
  }) as unknown as typeof spawnSync;
  try {
    restoreLegacyPaneNav(spawn);
  } finally {
    if (oldTmux === undefined) delete process.env.TMUX; else process.env.TMUX = oldTmux;
    if (oldPane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = oldPane;
  }
  return { calls, sources };
}

describe("pane bindings saved by an older dashboard", () => {
  test("are restored and forgotten once no pane is still marked", () => {
    const { calls, sources } = restore("\n\n");
    expect(sources).toEqual([`${saved.join("\n")}\n`]);
    expect(calls.at(-1)).toEqual(["set-option", "-g", "-u", "@tack-dashboard-saved"]);
  });
  test("are left alone while an older dashboard is still running in another pane", () => {
    expect(restore("1\n").sources).toEqual([]);
  });
});

describe("dashboard footer hints", () => {
  test("name the prefix that moves between panes, doubled when the launcher is nested in tmux", () => {
    expect(focusHint()).toBe(" · tab or C-b ←↓↑→ focus");
    expect(focusHint("C-a", true)).toContain("C-a C-a ←↓↑→");
    expect(navigationHint("C-a")).toBe("tab or C-a ←↓↑→ focus");
  });
  test("show the auto-fix direction on the PRs view", () => {
    expect(boardFooterHint("prs", true)).toContain("f auto-fix: on→off · S squash & rebase · enter actions · g go to session");
    expect(boardFooterHint("prs", false)).toContain("f auto-fix: off→on");
  });
});
