import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reloadServe, serveStatus, shouldRunForeground, startDaemon, stopServe } from "../src/serve/daemon";
import { claimServePid, liveServe, readServePid, releaseServePid } from "../src/serve/pidfile";

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-serve-daemon-"));
  return { dir, pidPath: join(dir, "serve.pid"), logPath: join(dir, "logs", "serve.log") };
};
const record = (pid: number) => JSON.stringify({ pid, startedAt: "2026-01-01T00:00:00.000Z", log: "/tmp/serve.log" });
const noLock = () => null;
const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, deps: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), sleep: async () => {}, dutiesLock: noLock } };
};

describe("serve.pid", () => {
  test("claims a missing pid file and records pid, start time and log", () => {
    const { pidPath } = scratch();
    expect(claimServePid({ path: pidPath, pid: 10, now: () => new Date("2026-02-03T00:00:00.000Z"), log: "/x/serve.log" })).toEqual({ claimed: true });
    expect(readServePid(pidPath)).toEqual({ pid: 10, startedAt: "2026-02-03T00:00:00.000Z", log: "/x/serve.log" });
  });

  test("takes over a pid file whose process is dead", () => {
    const { pidPath } = scratch();
    writeFileSync(pidPath, record(55));
    expect(claimServePid({ path: pidPath, pid: 10, alive: () => false })).toEqual({ claimed: true });
    expect(readServePid(pidPath)?.pid).toBe(10);
  });

  test("takes over a garbage pid file", () => {
    const { pidPath } = scratch();
    writeFileSync(pidPath, "not json");
    expect(claimServePid({ path: pidPath, pid: 10, alive: () => true })).toEqual({ claimed: true });
  });

  test("takes over a pid file that records our own pid", () => {
    const { pidPath } = scratch();
    writeFileSync(pidPath, record(10));
    expect(claimServePid({ path: pidPath, pid: 10, alive: () => true })).toEqual({ claimed: true });
  });

  test("refuses while a live serve holds it and leaves it untouched", () => {
    const { pidPath } = scratch();
    writeFileSync(pidPath, record(55));
    const result = claimServePid({ path: pidPath, pid: 10, alive: () => true });
    expect(result).toMatchObject({ claimed: false, holder: { pid: 55 } });
    expect(readServePid(pidPath)?.pid).toBe(55);
  });

  test("releases only a pid file that still records our pid", () => {
    const { pidPath } = scratch();
    writeFileSync(pidPath, record(55));
    expect(releaseServePid({ path: pidPath, pid: 10 })).toBe(false);
    expect(existsSync(pidPath)).toBe(true);
    expect(releaseServePid({ path: pidPath, pid: 55 })).toBe(true);
    expect(existsSync(pidPath)).toBe(false);
  });

  test("liveServe ignores a record whose process is dead", () => {
    const { pidPath } = scratch();
    writeFileSync(pidPath, record(55));
    expect(liveServe({ path: pidPath, alive: () => false })).toBeNull();
    expect(liveServe({ path: pidPath, alive: () => true })?.pid).toBe(55);
  });
});

describe("tack host serve daemon start", () => {
  test("spawns the detached serve, confirms its pid file and exits 0", async () => {
    const s = scratch();
    const c = capture();
    const code = await startDaemon({
      ...c.deps, pidPath: s.pidPath, logPath: s.logPath, alive: () => true,
      spawnServe: (_fd, log) => { writeFileSync(s.pidPath, JSON.stringify({ pid: 321, startedAt: "x", log })); return 321; },
    });
    expect(code).toBe(0);
    expect(c.out[0]).toBe(`tack host serve running in the background (pid 321); log: ${s.logPath}`);
    expect(c.out[1]).toContain("tack host serve status | logs | stop | reload");
  });

  test("says it is already running with pid and log, spawns nothing and exits 1", async () => {
    const s = scratch();
    writeFileSync(s.pidPath, record(55));
    const c = capture();
    let spawned = false;
    const code = await startDaemon({ ...c.deps, pidPath: s.pidPath, logPath: s.logPath, alive: () => true, spawnServe: () => { spawned = true; return 1; } });
    expect(code).toBe(1);
    expect(spawned).toBe(false);
    expect(c.err.join("\n")).toContain("already running (pid 55); log: /tmp/serve.log");
  });

  test("prints the log tail and exits 1 when the child died", async () => {
    const s = scratch();
    const c = capture();
    const code = await startDaemon({
      ...c.deps, pidPath: s.pidPath, logPath: s.logPath, alive: () => false,
      spawnServe: (fd) => { writeFileSync(s.logPath, "boom: config invalid\n"); return 321; },
    });
    expect(code).toBe(1);
    expect(c.err.join("\n")).toContain("boom: config invalid");
    expect(c.out).toEqual([]);
  });

  test("rotates a log over the size limit to serve.log.1 before appending", async () => {
    const s = scratch();
    mkdirSync(join(s.dir, "logs"));
    writeFileSync(s.logPath, "x".repeat(50));
    const c = capture();
    await startDaemon({
      ...c.deps, pidPath: s.pidPath, logPath: s.logPath, alive: () => true, rotateBytes: 10,
      spawnServe: () => { writeFileSync(s.pidPath, JSON.stringify({ pid: 321, startedAt: "x", log: null })); return 321; },
    });
    expect(readFileSync(`${s.logPath}.1`, "utf8")).toBe("x".repeat(50));
    expect(readFileSync(s.logPath, "utf8")).toBe("");
  });

  test("keeps a log under the size limit in place", async () => {
    const s = scratch();
    mkdirSync(join(s.dir, "logs"));
    writeFileSync(s.logPath, "small");
    const c = capture();
    await startDaemon({
      ...c.deps, pidPath: s.pidPath, logPath: s.logPath, alive: () => true,
      spawnServe: () => { writeFileSync(s.pidPath, JSON.stringify({ pid: 321, startedAt: "x", log: null })); return 321; },
    });
    expect(existsSync(`${s.logPath}.1`)).toBe(false);
    expect(readFileSync(s.logPath, "utf8")).toBe("small");
  });
});

const lockOf = (pid: number, kind: "serve" | "dashboard") => () => ({ pid, kind, startedAt: "2026-01-01T00:00:00.000Z" });

describe("a serve that has no serve.pid but holds the duties lock", () => {
  test("daemon start reports it already running, spawns nothing and exits 1", async () => {
    const s = scratch();
    const c = capture();
    let spawned = false;
    const code = await startDaemon({ ...c.deps, pidPath: s.pidPath, logPath: s.logPath, alive: () => true, dutiesLock: lockOf(88, "serve"), spawnServe: () => { spawned = true; return 1; } });
    expect(code).toBe(1);
    expect(spawned).toBe(false);
    expect(c.err.join("\n")).toContain("tack host serve is already running (pid 88)");
    expect(c.err.join("\n")).toContain("tack host serve stop");
  });

  test("daemon start ignores a dashboard holding the duties lock", async () => {
    const s = scratch();
    const c = capture();
    const code = await startDaemon({
      ...c.deps, pidPath: s.pidPath, logPath: s.logPath, alive: () => true, dutiesLock: lockOf(88, "dashboard"),
      spawnServe: () => { writeFileSync(s.pidPath, JSON.stringify({ pid: 321, startedAt: "x", log: null })); return 321; },
    });
    expect(code).toBe(0);
  });

  test("daemon start ignores a serve lock whose process is dead", async () => {
    const s = scratch();
    const c = capture();
    const code = await startDaemon({
      ...c.deps, pidPath: s.pidPath, logPath: s.logPath, alive: (pid) => pid !== 88, dutiesLock: lockOf(88, "serve"),
      spawnServe: () => { writeFileSync(s.pidPath, JSON.stringify({ pid: 321, startedAt: "x", log: null })); return 321; },
    });
    expect(code).toBe(0);
  });

  test("stop sends SIGTERM to the lock holder", async () => {
    const s = scratch();
    const c = capture();
    let up = true;
    const signals: [number, string][] = [];
    const code = await stopServe({ ...c.deps, pidPath: s.pidPath, alive: () => up, dutiesLock: lockOf(88, "serve"), kill: (pid, sig) => { signals.push([pid, sig]); }, sleep: async () => { up = false; } });
    expect(code).toBe(0);
    expect(signals).toEqual([[88, "SIGTERM"]]);
  });

  test("stop does not signal a dashboard holding the duties lock", async () => {
    const s = scratch();
    const c = capture();
    const kills: number[] = [];
    expect(await stopServe({ ...c.deps, pidPath: s.pidPath, alive: () => true, dutiesLock: lockOf(88, "dashboard"), kill: (pid) => { kills.push(pid); } })).toBe(0);
    expect(kills).toEqual([]);
    expect(c.out[0]).toContain("not running");
  });

  test("reload sends SIGHUP to the lock holder", () => {
    const s = scratch();
    const signals: [number, string][] = [];
    expect(reloadServe({ ...capture().deps, pidPath: s.pidPath, alive: () => true, dutiesLock: lockOf(88, "serve"), kill: (pid, sig) => { signals.push([pid, sig]); } })).toBe(0);
    expect(signals).toEqual([[88, "SIGHUP"]]);
  });

  test("status reports it as running background duties", () => {
    const s = scratch();
    const c = capture();
    expect(serveStatus({ ...c.deps, pidPath: s.pidPath, alive: () => true, dutiesLock: lockOf(88, "serve") })).toBe(0);
    const text = c.out.join("\n");
    expect(text).toContain("pid 88");
    expect(text).toContain("running background duties");
    expect(text).toContain("no serve.pid");
  });
});

describe("foreground selection", () => {
  test("--foreground runs in the foreground", () => {
    expect(shouldRunForeground({ foreground: true }, {})).toBe(true);
  });
  test("INVOCATION_ID (systemd) forces the foreground", () => {
    expect(shouldRunForeground({}, { INVOCATION_ID: "abc" })).toBe(true);
  });
  test("neither flag nor systemd means daemonize", () => {
    expect(shouldRunForeground({}, {})).toBe(false);
  });
});

describe("tack host serve stop", () => {
  test("says not running and exits 0 when there is no pid file", async () => {
    const s = scratch();
    const c = capture();
    expect(await stopServe({ ...c.deps, pidPath: s.pidPath })).toBe(0);
    expect(c.out).toEqual(["tack host serve is not running"]);
  });

  test("says not running when the recorded process already exited", async () => {
    const s = scratch();
    writeFileSync(s.pidPath, record(55));
    const c = capture();
    const kills: number[] = [];
    expect(await stopServe({ ...c.deps, pidPath: s.pidPath, alive: () => false, kill: (pid) => { kills.push(pid); } })).toBe(0);
    expect(kills).toEqual([]);
    expect(c.out[0]).toContain("not running");
  });

  test("sends SIGTERM and waits for the process to exit", async () => {
    const s = scratch();
    writeFileSync(s.pidPath, record(55));
    const c = capture();
    let up = true;
    const signals: string[] = [];
    const code = await stopServe({ ...c.deps, pidPath: s.pidPath, alive: () => up, kill: (_pid, sig) => { signals.push(sig); }, sleep: async () => { up = false; } });
    expect(code).toBe(0);
    expect(signals).toEqual(["SIGTERM"]);
    expect(c.out[0]).toContain("stopped (pid 55)");
  });

  test("exits 1 when the process is still alive after the timeout", async () => {
    const s = scratch();
    writeFileSync(s.pidPath, record(55));
    const c = capture();
    let clock = 0;
    const code = await stopServe({ ...c.deps, pidPath: s.pidPath, alive: () => true, kill: () => {}, now: () => clock, sleep: async (ms) => { clock += ms; }, timeoutMs: 1000, pollMs: 100 });
    expect(code).toBe(1);
    expect(c.err.join("\n")).toContain("still running");
  });
});

describe("tack host serve reload", () => {
  test("sends SIGHUP to the recorded pid", () => {
    const s = scratch();
    writeFileSync(s.pidPath, record(55));
    const signals: [number, string][] = [];
    expect(reloadServe({ ...capture().deps, pidPath: s.pidPath, alive: () => true, kill: (pid, sig) => { signals.push([pid, sig]); } })).toBe(0);
    expect(signals).toEqual([[55, "SIGHUP"]]);
  });

  test("exits 1 when nothing is running", () => {
    const c = capture();
    expect(reloadServe({ ...c.deps, pidPath: scratch().pidPath })).toBe(1);
    expect(c.err[0]).toContain("not running");
  });
});

describe("tack host serve status", () => {
  const running = () => { const s = scratch(); writeFileSync(s.pidPath, record(55)); return s; };

  test("reports a serve that holds the duties lock", () => {
    const s = running();
    const c = capture();
    const code = serveStatus({ ...c.deps, pidPath: s.pidPath, alive: () => true, dutiesLock: () => ({ pid: 55, kind: "serve", startedAt: "x" }) });
    expect(code).toBe(0);
    const text = c.out.join("\n");
    expect(text).toContain("pid 55");
    expect(text).toContain("2026-01-01T00:00:00.000Z");
    expect(text).toContain("running background duties");
    expect(text).toContain("/tmp/serve.log");
  });

  test("reports a serve waiting on a dashboard's duties lock", () => {
    const s = running();
    const c = capture();
    serveStatus({ ...c.deps, pidPath: s.pidPath, alive: () => true, dutiesLock: () => ({ pid: 99, kind: "dashboard", startedAt: "x" }) });
    expect(c.out.join("\n")).toContain("waiting for the duties lock held by dashboard pid 99");
  });

  test("exits 1 when not running", () => {
    const c = capture();
    expect(serveStatus({ ...c.deps, pidPath: scratch().pidPath })).toBe(1);
    expect(c.out).toEqual(["tack host serve is not running"]);
  });
});
