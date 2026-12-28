import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TackConfig } from "../src/config/schema";
import { acquireDutiesLock, readDutiesLock, releaseDutiesLock, startExclusiveDuties, type DutiesLockRecord } from "../src/duties/lock";

const scratch = () => join(mkdtempSync(join(tmpdir(), "tack-duties-lock-")), "duties.lock");
const holder = (path: string, record: Partial<DutiesLockRecord>) =>
  writeFileSync(path, JSON.stringify({ pid: 4242, kind: "dashboard", startedAt: "2026-01-01T00:00:00.000Z", ...record }));
const config = { projects: [] } as unknown as TackConfig;

function fakeDuties() {
  const events: string[] = [];
  const start = (c: TackConfig) => { events.push(`start ${(c as { tag?: string }).tag ?? ""}`.trim()); return async () => { events.push("stop"); }; };
  return { events, start };
}

describe("duties lock", () => {
  test("is created with our pid, kind and start time when free", () => {
    const path = scratch();
    expect(acquireDutiesLock("serve", { path, pid: 77, now: () => new Date("2026-02-03T00:00:00.000Z") })).toEqual({ acquired: true });
    expect(readDutiesLock(path)).toEqual({ pid: 77, kind: "serve", startedAt: "2026-02-03T00:00:00.000Z" });
  });

  test("a live holder keeps it", () => {
    const path = scratch();
    holder(path, { pid: 4242 });
    expect(acquireDutiesLock("serve", { path, pid: 77, alive: () => true })).toMatchObject({ acquired: false, holder: { pid: 4242, kind: "dashboard" } });
  });

  test("is taken over from a dead pid", () => {
    const path = scratch();
    holder(path, { pid: 4242, kind: "serve" });
    expect(acquireDutiesLock("dashboard", { path, pid: 77, alive: () => false })).toEqual({ acquired: true });
    expect(readDutiesLock(path)).toMatchObject({ pid: 77, kind: "dashboard" });
  });

  test("is taken over when the file is corrupt", () => {
    const path = scratch();
    writeFileSync(path, "{not json");
    expect(acquireDutiesLock("serve", { path, pid: 77, alive: () => true })).toEqual({ acquired: true });
    expect(readDutiesLock(path)?.pid).toBe(77);
  });

  test("release removes only a lock we own", () => {
    const path = scratch();
    holder(path, { pid: 4242 });
    expect(releaseDutiesLock({ path, pid: 77 })).toBe(false);
    expect(existsSync(path)).toBe(true);
    expect(releaseDutiesLock({ path, pid: 4242 })).toBe(true);
    expect(existsSync(path)).toBe(false);
  });
});

describe("exclusive duties", () => {
  test("run once the lock is ours, and stop releases it", async () => {
    const path = scratch();
    const duties = fakeDuties();
    const handle = startExclusiveDuties(config, "serve", { path, pid: 77, start: duties.start });
    expect(handle.holding()).toBe(true);
    await handle.stop();
    expect(duties.events).toEqual(["start", "stop"]);
    expect(existsSync(path)).toBe(false);
  });

  test("a second serve is refused while a live serve holds the lock", async () => {
    const path = scratch();
    holder(path, { pid: 4242, kind: "serve" });
    const duties = fakeDuties();
    const refused: number[] = [];
    const handle = startExclusiveDuties(config, "serve", { path, pid: 77, alive: () => true, retryMs: 5, start: duties.start, onRefused: h => refused.push(h.pid) });
    await Bun.sleep(20);
    expect(refused).toEqual([4242]);
    expect(duties.events).toEqual([]);
    await handle.stop();
    expect(readDutiesLock(path)?.pid).toBe(4242);
  });

  test("serve waits for a dashboard holder and takes over once it releases", async () => {
    const path = scratch();
    holder(path, { pid: 4242, kind: "dashboard" });
    const duties = fakeDuties();
    const waits: string[] = [];
    const handle = startExclusiveDuties(config, "serve", { path, pid: 77, alive: () => true, retryMs: 5, start: duties.start, onWait: h => waits.push(`${h.kind} ${h.pid}`) });
    await Bun.sleep(20);
    expect(handle.holding()).toBe(false);
    expect(waits).toEqual(["dashboard 4242"]);
    releaseDutiesLock({ path, pid: 4242 });
    await Bun.sleep(30);
    expect(handle.holding()).toBe(true);
    expect(duties.events).toEqual(["start"]);
    expect(readDutiesLock(path)).toMatchObject({ pid: 77, kind: "serve" });
    await handle.stop();
  });

  test("a dashboard skips duties while serve holds the lock and picks them up when it goes stale", async () => {
    const path = scratch();
    holder(path, { pid: 4242, kind: "serve" });
    let serveAlive = true;
    const duties = fakeDuties();
    const refused: number[] = [];
    const handle = startExclusiveDuties(config, "dashboard", { path, pid: 77, alive: () => serveAlive, retryMs: 5, start: duties.start, onRefused: h => refused.push(h.pid) });
    await Bun.sleep(20);
    expect(duties.events).toEqual([]);
    expect(refused).toEqual([]);
    serveAlive = false;
    await Bun.sleep(30);
    expect(duties.events).toEqual(["start"]);
    await handle.stop();
    expect(existsSync(path)).toBe(false);
  });

  test("reload restarts running duties with the new config and keeps the lock", async () => {
    const path = scratch();
    const duties = fakeDuties();
    const handle = startExclusiveDuties({ tag: "old" } as unknown as TackConfig, "serve", { path, pid: 77, start: duties.start });
    await handle.reload({ tag: "new" } as unknown as TackConfig);
    expect(duties.events).toEqual(["start old", "stop", "start new"]);
    expect(JSON.parse(readFileSync(path, "utf8")).pid).toBe(77);
    await handle.stop();
  });
});
