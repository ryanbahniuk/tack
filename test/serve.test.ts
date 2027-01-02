import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TackConfig } from "../src/config/schema";
import { startExclusiveDuties } from "../src/duties/lock";
import { preflightHost } from "../src/remote/preflight";
import { formatReadiness, homeState, runServe, serveReadiness, type HomeState, type ReadinessProbes, type ServeSignal, type SignalSource } from "../src/serve";
import { fakeHello, host } from "./remote-fake";

interface Box { claude?: boolean; codex?: boolean; git?: boolean; gh?: boolean; ghAuth?: boolean; signing?: boolean; home?: HomeState }

const probes = (b: Box): ReadinessProbes => ({
  hostname: () => "devbox",
  home: "/home/dev/.tack",
  homeState: () => b.home ?? "writable",
  run: (command, args) => {
    if (command === "git" && args[0] === "config") return { ok: b.signing ?? true, out: (b.signing ?? true) ? "ABCD1234" : "" };
    if (command === "git") return { ok: b.git ?? true, out: "git version 2.43.0" };
    if (args[0] === "auth") return { ok: b.ghAuth ?? true, out: "" };
    return { ok: b.gh ?? true, out: "gh version 2.40" };
  },
  runtime: (_c, kind) => ((kind === "claude" ? b.claude : b.codex) ? `/usr/bin/${kind} 1.0` : null),
});

async function preflightSays(b: Box): Promise<boolean> {
  const values: Record<string, string> = { tack: "0.0.0", tack_found: "yes", home: "/home/dev/.tack", home_state: b.home ?? "writable", done: "yes" };
  if (b.claude) values.claude = "yes";
  if (b.codex) values.codex = "yes";
  if (b.git ?? true) values.git = "git version 2.43.0";
  if (b.gh ?? true) values.gh = "yes";
  if ((b.gh ?? true) && (b.ghAuth ?? true)) values.gh_auth = "yes";
  if (b.signing ?? true) values.git_signing = "yes";
  const stdout = Object.entries(values).map(([k, v]) => `tack-preflight:${k}=${v}`).join("\n");
  const report = await preflightHost(host("devbox"), { ssh: async () => ({ code: 0, stdout, stderr: "" }), transport: fakeHello({ claude: b.claude, codex: b.codex }) });
  return report.ok;
}

const config = { projects: [{ name: "app" }, { name: "web" }] } as unknown as TackConfig;

describe("serve readiness", () => {
  const cases: [string, Box, boolean][] = [
    ["ready with one runtime", { claude: true }, true],
    ["missing both runtimes", {}, false],
    ["gh not logged in", { codex: true, ghAuth: false }, false],
    ["gh not installed", { codex: true, gh: false }, false],
    ["no git signing key", { claude: true, signing: false }, false],
    ["no git", { claude: true, git: false }, false],
    ["unwritable TACK_HOME", { claude: true, codex: true, home: "readonly" }, false],
    ["TACK_HOME not created yet", { claude: true, home: "creatable" }, true],
  ];
  for (const [name, b, ready] of cases) {
    test(`${name}: agrees with tack host check`, async () => {
      expect(serveReadiness(config, probes(b)).ok).toBe(ready);
      expect(await preflightSays(b)).toBe(ready);
    });
  }

  test("reports projects and the laptop-side next steps", () => {
    const report = serveReadiness(config, probes({ claude: true }));
    expect(report).toMatchObject({ hostname: "devbox", projects: ["app", "web"] });
    const text = formatReadiness(report).join("\n");
    expect(text).toContain("app, web");
    expect(text).toContain("tack host add <name> --ssh <alias>");
    expect(text).toContain("tack host check <name>");
  });

  test("TACK_HOME state is read from the filesystem", () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-serve-home-"));
    expect(homeState(dir)).toBe("writable");
    expect(homeState(join(dir, "a", "b"))).toBe("creatable");
    writeFileSync(join(dir, "file"), "");
    expect(homeState(join(dir, "file"))).toBe("readonly");
  });
});

function fakeSignals() {
  const handlers = new Map<ServeSignal, Set<() => void>>();
  const on: SignalSource = (signal, handler) => {
    if (!handlers.has(signal)) handlers.set(signal, new Set());
    handlers.get(signal)!.add(handler);
    return () => { handlers.get(signal)!.delete(handler); };
  };
  return { on, emit: (signal: ServeSignal) => handlers.get(signal)?.forEach(h => h()), count: () => [...handlers.values()].reduce((n, s) => n + s.size, 0) };
}

function harness(opts: { lockHolder?: object; servePid?: object; loadConfig?: () => Promise<TackConfig> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tack-serve-lock-"));
  const path = join(dir, "duties.lock");
  const pidPath = join(dir, "serve.pid");
  if (opts.servePid) writeFileSync(pidPath, JSON.stringify({ startedAt: "2026-01-01T00:00:00.000Z", log: null, ...opts.servePid }));
  if (opts.lockHolder) writeFileSync(path, JSON.stringify({ startedAt: "2026-01-01T00:00:00.000Z", ...opts.lockHolder }));
  const events: string[] = [];
  const lines: string[] = [];
  const signals = fakeSignals();
  const start: typeof startExclusiveDuties = (c, kind, deps) => startExclusiveDuties(c, kind, {
    ...deps, path, alive: () => true, retryMs: 5,
    start: (cfg) => { events.push(`start ${(cfg as { tag?: string }).tag ?? "initial"}`); return async () => { events.push("stop"); }; },
  });
  const done = runServe(config, {
    loadConfig: opts.loadConfig ?? (async () => ({ tag: "reloaded" }) as unknown as TackConfig),
    signals: signals.on,
    start,
    log: l => lines.push(l),
    error: l => lines.push(`ERR ${l}`),
    now: () => new Date("2026-03-04T05:06:07.000Z"),
    pidFile: { path: pidPath, pid: 777, alive: () => true },
  });
  return { path, pidPath, events, lines, signals, done };
}

describe("tack host serve", () => {
  test("SIGTERM stops duties, releases the lock and exits 0", async () => {
    const h = harness();
    expect(existsSync(h.path)).toBe(true);
    expect(h.events).toEqual(["start initial"]);
    h.signals.emit("SIGTERM");
    expect(await h.done).toBe(0);
    expect(h.events).toEqual(["start initial", "stop"]);
    expect(existsSync(h.path)).toBe(false);
    expect(h.signals.count()).toBe(0);
    expect(h.lines[0]).toStartWith("2026-03-04T05:06:07.000Z starting tack host serve");
    expect(h.lines.some(l => l.includes("SIGTERM: stopping"))).toBe(true);
  });

  test("SIGHUP reloads the config and restarts duties", async () => {
    const h = harness();
    h.signals.emit("SIGHUP");
    await Bun.sleep(10);
    expect(h.events).toEqual(["start initial", "stop", "start reloaded"]);
    h.signals.emit("SIGINT");
    expect(await h.done).toBe(0);
  });

  test("a config that fails to load on SIGHUP keeps the running duties", async () => {
    const h = harness({ loadConfig: async () => { throw new Error("bad config"); } });
    h.signals.emit("SIGHUP");
    await Bun.sleep(10);
    expect(h.events).toEqual(["start initial"]);
    expect(h.lines.some(l => l.startsWith("ERR") && l.includes("bad config"))).toBe(true);
    h.signals.emit("SIGTERM");
    expect(await h.done).toBe(0);
  });

  test("refuses with exit 1 while another serve holds the lock", async () => {
    const h = harness({ lockHolder: { pid: 4242, kind: "serve" } });
    expect(await h.done).toBe(1);
    expect(h.events).toEqual([]);
    expect(h.lines.some(l => l.startsWith("ERR") && l.includes("another tack host serve (pid 4242)"))).toBe(true);
    expect(existsSync(h.path)).toBe(true);
  });

  test("claims serve.pid while running and removes it on exit", async () => {
    const h = harness();
    expect(JSON.parse(readFileSync(h.pidPath, "utf8"))).toMatchObject({ pid: 777 });
    h.signals.emit("SIGTERM");
    await h.done;
    expect(existsSync(h.pidPath)).toBe(false);
  });

  test("refuses with exit 1 and starts no duties while another live serve holds serve.pid", async () => {
    const h = harness({ servePid: { pid: 4242 } });
    expect(await h.done).toBe(1);
    expect(h.events).toEqual([]);
    expect(h.lines.some(l => l.startsWith("ERR") && l.includes("another tack host serve (pid 4242)"))).toBe(true);
    expect(JSON.parse(readFileSync(h.pidPath, "utf8")).pid).toBe(4242);
    expect(existsSync(h.path)).toBe(false);
  });

  test("a serve refused by the duties lock never publishes serve.pid", async () => {
    const h = harness({ lockHolder: { pid: 4242, kind: "serve" } });
    expect(await h.done).toBe(1);
    expect(existsSync(h.pidPath)).toBe(false);
  });

  test("a second serve refuses even while the first one waits on a dashboard's duties lock", async () => {
    const h = harness({ lockHolder: { pid: 99, kind: "dashboard" }, servePid: { pid: 4242 } });
    expect(await h.done).toBe(1);
    expect(h.events).toEqual([]);
  });

  test("waits for a dashboard holder and says so", async () => {
    const h = harness({ lockHolder: { pid: 4242, kind: "dashboard" } });
    await Bun.sleep(10);
    expect(h.events).toEqual([]);
    expect(h.lines.some(l => l.includes("waiting for the duties lock held by dashboard pid 4242"))).toBe(true);
    h.signals.emit("SIGTERM");
    expect(await h.done).toBe(0);
    expect(existsSync(h.path)).toBe(true);
  });
});
