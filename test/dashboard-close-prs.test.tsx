import { afterEach, expect, spyOn, test } from "bun:test";
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { Dashboard } from "../src/cli/dashboard";
import { createSession, deleteSession, getSession, listSessionPrs, markSessionPrLinked, upsertSessionPr } from "../src/db";
import * as repositories from "../src/db/repositories";
import * as lifecycle from "../src/session/lifecycle";
import * as prs from "../src/projects/prs";
import * as tmux from "../src/session/tmux";
import type { TackConfig } from "../src/config/schema";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function mount(sessionId: string, config: TackConfig | null) {
  const list = spyOn(repositories, "listSessions").mockImplementation(all => [getSession(sessionId)!].filter(s => s && (all || s.status !== "archived")));
  const kill = spyOn(tmux, "tmuxKillSession").mockImplementation(() => {});
  const refreshPrs = spyOn(prs, "refreshSessionPrs").mockResolvedValue({ ghMissing: true } as never);
  const output = new PassThrough();
  Object.assign(output, { columns: 200, rows: 60, isTTY: false });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  let frame = "";
  output.on("data", chunk => { frame = stripVTControlCharacters(chunk.toString()); });
  const app = render(<Dashboard config={config} onLaunch={() => {}} />, {
    stdout: output as unknown as NodeJS.WriteStream, stdin: input as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const layoutReady = app.waitUntilRenderFlush().then(async () => { input.write("s"); await Bun.sleep(30); await app.waitUntilRenderFlush(); });
  cleanup.push(() => { app.unmount(); list.mockRestore(); kill.mockRestore(); refreshPrs.mockRestore(); });
  const press = async (key: string) => {
    await layoutReady;
    frame = ""; input.write(key);
    await new Promise(resolve => setTimeout(resolve, 30));
    await app.waitUntilRenderFlush();
    return frame;
  };
  return { press, ready: () => layoutReady };
}

function session(prStates: Array<"open" | "merged" | "linked">) {
  const s = createSession({});
  cleanup.push(() => deleteSession(s.id));
  prStates.forEach((state, i) => {
    upsertSessionPr({ sessionId: s.id, url: `https://github.com/acme/app/pull/${i}-${s.id}`, number: i + 1, state: state === "linked" ? "open" : state, projectName: "app" });
    if (state === "linked") markSessionPrLinked(listSessionPrs(s.id).at(-1)!.id);
  });
  return s;
}

const config = { projects: [{ name: "app", path: "/repos/app" }], personas: [], prWatch: { intervalSeconds: 3600, enabled: false } } as unknown as TackConfig;

test("archive with no closable PRs (only merged or linked) archives immediately without a confirm", async () => {
  const s = session(["merged", "linked"]);
  const close = spyOn(lifecycle, "closeSessionPrs");
  cleanup.push(() => close.mockRestore());
  const { press, ready } = mount(s.id, null);
  await ready();
  const frame = await press("a");
  expect(getSession(s.id)?.status).toBe("archived");
  expect(frame).not.toContain("(y/N)");
  expect(close).not.toHaveBeenCalled();
});

test("archive with an open Tack PR asks to confirm, then closes the PRs before archiving", async () => {
  const s = session(["open", "open", "linked"]);
  const close = spyOn(lifecycle, "closeSessionPrs").mockImplementation(async (id, _config, reason) => {
    expect(reason).toBe("archived");
    expect(getSession(id)?.status).toBe("active");
    const [a, b] = lifecycle.closableSessionPrs(id);
    return { closed: [a!], failed: [{ pr: b!, error: "boom" }] };
  });
  cleanup.push(() => close.mockRestore());
  const { press, ready } = mount(s.id, config);
  await ready();
  expect(await press("a")).toContain(`Archive ${s.id} and close 2 open PR(s)? (y/N)`);
  expect(getSession(s.id)?.status).toBe("active");
  const frame = await press("y");
  expect(close).toHaveBeenCalledTimes(1);
  expect(getSession(s.id)?.status).toBe("archived");
  expect(frame).toContain("closed 1 PR(s) · 1 failed");
  expect(frame).toContain("(boom)");
});

test("enter does not confirm the archive prompt; only y does", async () => {
  const s = session(["open"]);
  const close = spyOn(lifecycle, "closeSessionPrs");
  cleanup.push(() => close.mockRestore());
  const { press, ready } = mount(s.id, config);
  await ready();
  await press("a");
  expect(await press("\r")).toContain("cancelled");
  expect(getSession(s.id)?.status).toBe("active");
  expect(close).not.toHaveBeenCalled();
});

test("archive confirmed without a config archives but leaves the PRs open and says so", async () => {
  const s = session(["open"]);
  const close = spyOn(lifecycle, "closeSessionPrs");
  cleanup.push(() => close.mockRestore());
  const { press, ready } = mount(s.id, null);
  await ready();
  await press("a");
  expect(await press("y")).toContain("config unavailable, PRs left open");
  expect(getSession(s.id)?.status).toBe("archived");
  expect(close).not.toHaveBeenCalled();
});

test("the delete confirm names how many open PRs it will close", async () => {
  const s = session(["open", "open", "merged"]);
  const { press, ready } = mount(s.id, null);
  await ready();
  expect(await press("d")).toContain(`Delete ${s.id} and its worktrees + artifacts, and close 2 open PR(s)? This can't be undone. (y/N)`);
  await press("n");
});

test("the delete confirm keeps its original text when there are no open PRs", async () => {
  const s = session([]);
  const { press, ready } = mount(s.id, null);
  await ready();
  expect(await press("d")).toContain(`Delete ${s.id} and its worktrees + artifacts? This can't be undone. (y/N)`);
  await press("n");
});

test("confirming delete closes the PRs while the rows still exist, then deletes the session", async () => {
  const s = session(["open"]);
  const close = spyOn(lifecycle, "closeSessionPrs").mockImplementation(async (id, _config, reason) => {
    expect(reason).toBe("deleted");
    return { closed: lifecycle.closableSessionPrs(id), failed: [] };
  });
  cleanup.push(() => close.mockRestore());
  const { press, ready } = mount(s.id, config);
  await ready();
  await press("d");
  expect(await press("y")).toContain(`deleted ${s.id} · closed 1 PR(s)`);
  expect(getSession(s.id)).toBeNull();
});
