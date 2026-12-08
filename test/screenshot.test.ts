import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { TackConfig } from "../src/config/schema";
import { ConfigSchema } from "../src/config/schema";
import {
  createAgent, createSession, deleteSession, getAgent, getDb, getSessionPr, listSessionDocuments, listSessionPrs,
  setAgentStatus, setAgentWorktree, upsertSessionPr, type AgentRow,
} from "../src/db";
import * as store from "../src/artifacts/store";
import { agentScreenshotsDir, readArtifact } from "../src/artifacts/store";
import { createCoordinationServer } from "../src/mcp/coordination-server";
import { SCREENSHOT_TOOLS } from "../src/screenshot/tools";
import { BrowserSession, MAX_CHROME_CRASHES, isAllowedBrowserUrl, screenshotSlug, type PageTarget } from "../src/screenshot/browser";
import {
  CHROME_POLICY_BLOCK_MARKER, ChromePolicyBlockedError, chromeArgs, chromePolicyBlocked, chromePolicyBlockedMessage, describeChromeExit,
  parseDevToolsActivePort, readLogTail, readPolicyBlocked, resolveChromePath, type CdpCloseInfo, type CdpTransport,
} from "../src/screenshot/chrome";
import { MAX_SCREENSHOTS, attachScreenshot, readScreenshotManifest, screenshotOutput } from "../src/screenshot/attach";
import { ensureScreenshotBranch, publishScreenshots, screenshotBranch, SCREENSHOTS_END, SCREENSHOTS_START, upsertScreenshotSection } from "../src/screenshot/publish";
import * as screenshotBoot from "../src/screenshot/boot";
import * as restoreRunner from "../src/screenshot/restore-runner";
import * as bootModule from "../src/boot";
import { stopAgent } from "../src/session/lifecycle";
import { resolveBootTarget } from "../src/boot/resolve";
import { startScreenshot } from "../src/session/screenshot";
import { prepareContinuation } from "../src/agent/continue";
import { selectAgentsToRevive } from "../src/session/restart";
import { buildAgentContext } from "../src/context/build";
import { agentLabel } from "../src/cli/dashboard";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const sessions: string[] = [];
afterEach(() => { for (const id of sessions.splice(0)) deleteSession(id); });

function fixture(opts: { state?: string; kind?: AgentRow["kind"] } = {}) {
  const session = createSession({ title: "shots" });
  sessions.push(session.id);
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/acme/web/pull/12", projectName: "web", number: 12, state: opts.state ?? "open", headBranch: "feature" });
  const pr = listSessionPrs(session.id)[0]!;
  const agent = createAgent({ sessionId: session.id, projectName: "web", kind: "kind" in opts ? opts.kind : "screenshot", sessionPrId: pr.id, model: "m" });
  return { session, pr, agent };
}

function config(boot = true): TackConfig {
  return {
    projects: [{ name: "web", path: "/repo/web", description: "", ...(boot ? { boot: { run: "bun dev", url: "http://localhost:3000" } } : {}) }],
    models: [{ key: "m", provider: "anthropic", name: "M", version: "1", runtime: "claude", id: "m" }],
    roles: { supervisor: ["m"], agent: ["m"], summary: ["m"], readme: ["m"] },
    personas: [], bootRecipes: {}, readAllowlist: [], supervisorMcpServers: [], supervisorConnectors: [],
  } as unknown as TackConfig;
}

describe("browser URL policy", () => {
  test("only http(s) on loopback hosts, any port", () => {
    for (const url of ["http://localhost:3000/settings", "https://localhost", "http://127.0.0.1:5173/#/a", "http://[::1]:8080/"])
      expect(isAllowedBrowserUrl(url)).toBe(true);
    for (const url of ["https://example.com", "http://localhost.evil.com", "http://localhost@evil.com", "http://user:pw@localhost:3000",
      "file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "ws://localhost:3000", "http://10.0.0.1", "http://0.0.0.0:3000", "not a url"])
      expect(isAllowedBrowserUrl(url)).toBe(false);
  });

  test("screenshot names become safe file slugs", () => {
    expect(screenshotSlug("Settings Page — dark mode!")).toBe("settings-page-dark-mode");
    expect(screenshotSlug("../../etc")).toBe("etc");
    expect(screenshotSlug("***")).toBe("screenshot");
  });
});

describe("Chrome path resolution", () => {
  const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  test("a configured path wins and must exist", () => {
    expect(resolveChromePath({ browser: { chromePath: "/opt/chrome" } }, { exists: (p) => p === "/opt/chrome" })).toBe("/opt/chrome");
    expect(() => resolveChromePath({ browser: { chromePath: "/missing" } }, { exists: () => false })).toThrow("browser.chromePath /missing does not exist");
  });
  test("macOS prefers Google Chrome, then Chromium", () => {
    expect(resolveChromePath({}, { platform: "darwin", exists: () => true })).toBe(mac);
    expect(resolveChromePath({}, { platform: "darwin", exists: (p) => p.includes("Chromium") })).toBe("/Applications/Chromium.app/Contents/MacOS/Chromium");
  });
  test("Linux searches PATH in order", () => {
    expect(resolveChromePath({}, { platform: "linux", which: (b) => (b === "chromium" || b === "chromium-browser" ? `/usr/bin/${b}` : null) })).toBe("/usr/bin/chromium");
  });
  test("no browser is a clear, actionable error", () => {
    expect(() => resolveChromePath({}, { platform: "linux", which: () => null })).toThrow(/No Chrome or Chromium found.*browser\.chromePath/);
    expect(() => resolveChromePath({}, { platform: "win32" })).toThrow("No Chrome or Chromium found");
  });
  test("launch flags keep Chrome off the keychain, updater and background services, with about:blank last", () => {
    const args = chromeArgs("/tmp/p");
    for (const flag of [
      "--use-mock-keychain", "--password-store=basic", "--disable-background-networking", "--disable-component-update",
      "--disable-default-apps", "--disable-extensions", "--disable-sync", "--disable-breakpad", "--disable-crash-reporter",
      "--disable-hang-monitor", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding", "--disable-dev-shm-usage", "--metrics-recording-only", "--no-service-autorun",
      "--disable-features=Translate,MediaRouter,OptimizationHints,DialMediaRouteProvider",
    ]) expect(args).toContain(flag);
    expect(args.at(-1)).toBe("about:blank");
  });
  test("a crash reason names Chrome's exit and its last log lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-chrome-log-"));
    try {
      const log = join(dir, "chrome.log");
      writeFileSync(log, "starting\n\nGPU process isn't usable\nFATAL: out of memory\n");
      expect(readLogTail(log, 2)).toBe("GPU process isn't usable\nFATAL: out of memory");
      expect(readLogTail(join(dir, "missing.log"))).toBe("");
      expect(describeChromeExit({ exitInfo: () => ({ code: null, signal: "SIGTRAP" }), logTail: (n) => readLogTail(log, n) }))
        .toBe("Chrome exited with signal SIGTRAP; last log lines: starting | GPU process isn't usable | FATAL: out of memory");
      expect(describeChromeExit({ exitInfo: () => ({ code: 21, signal: null }), logTail: () => "" })).toBe("Chrome exited with code 21");
      expect(describeChromeExit({ exitInfo: () => null, logTail: () => "x" })).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("launch flags and DevToolsActivePort parsing", () => {
    expect(chromeArgs("/tmp/p").slice(0, 6)).toEqual(["--headless=new", "--remote-debugging-port=0", "--user-data-dir=/tmp/p", "--no-first-run", "--no-default-browser-check", "--window-size=1280,800"]);
    expect(parseDevToolsActivePort("9222\n/devtools/browser/abc\n")).toBe("ws://127.0.0.1:9222/devtools/browser/abc");
    expect(parseDevToolsActivePort("")).toBeNull();
  });
});

/** A fake page: answers the handful of CDP methods the tools use and records calls. */
function fakePage(state: { href: string; title?: string }) {
  const calls: { method: string; params: any; sessionId?: string }[] = [];
  const listeners: ((info: CdpCloseInfo) => void)[] = [];
  const transport: CdpTransport & { closed: boolean } = {
    closed: false,
    onClose(cb) { listeners.push(cb); },
    async send(method, params = {}, sessionId) {
      if (transport.closed) throw new Error("Chrome DevTools connection is closed");
      calls.push({ method, params, sessionId });
      if (method === "Page.navigate") { state.href = params.url; return {}; }
      if (method === "Page.captureScreenshot") return { data: Buffer.from(PNG).toString("base64") };
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression);
        if (expr === "document.readyState") return { result: { value: "complete" } };
        if (expr === "location.href") return { result: { value: state.href } };
        if (expr === "document.title") return { result: { value: state.title ?? "App" } };
        if (expr.includes("querySelector")) return { result: { value: expr.includes("#missing") ? null : { x: 10, y: 20, width: 100, height: 50 } } };
        return { result: { value: 42 } };
      }
      return {};
    },
    close() {},
  };
  const drop = (info: CdpCloseInfo = { code: 1006, reason: "" }) => {
    transport.closed = true;
    for (const cb of listeners.splice(0)) cb(info);
  };
  let closedByTack = 0;
  const page: PageTarget = { transport, sessionId: "S1", close() { closedByTack++; } };
  return { calls, page, drop, transport, closedByTack: () => closedByTack };
}

/** A connect that hands out a fresh fake Chrome per launch, like the real relaunch. */
function fakeLaunches(describeExit?: () => string | null, policyBlocked?: () => boolean) {
  const launches: ReturnType<typeof fakePage>[] = [];
  const viewports: { width: number; height: number }[] = [];
  const connect = async (viewport: { width: number; height: number }) => {
    viewports.push(viewport);
    const launch = fakePage({ href: "about:blank" });
    if (describeExit) launch.page.describeExit = describeExit;
    if (policyBlocked) launch.page.policyBlocked = policyBlocked;
    launches.push(launch);
    return launch.page;
  };
  return { launches, viewports, connect };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("BrowserSession over a fake CDP transport", () => {
  test("refuses non-local URLs without touching the browser", async () => {
    let connected = false;
    const browser = new BrowserSession(async () => { connected = true; throw new Error("unreachable"); }, "/unused");
    await expect(browser.navigate("https://example.com")).rejects.toThrow("only opens http(s) URLs on localhost");
    expect(connected).toBe(false);
  });

  test("navigates on the attached page session and resets a redirect off localhost", async () => {
    const state = { href: "about:blank" };
    const { calls, page } = fakePage(state);
    const browser = new BrowserSession(async () => page, "/unused");
    expect(await browser.navigate("http://localhost:3000/")).toEqual({ url: "http://localhost:3000/", title: "App" });
    expect(calls.slice(0, 3).map((c) => c.method)).toEqual(["Page.enable", "Runtime.enable", "Emulation.setDeviceMetricsOverride"]);
    expect(calls.every((c) => c.sessionId === "S1")).toBe(true);
    state.href = "https://login.example.com";
    await expect(browser.click("#go")).rejects.toThrow("left the local app");
    expect(calls.at(-1)).toMatchObject({ method: "Page.navigate", params: { url: "about:blank" } });
  });

  test("writes screenshots under the agent's dir by slug and clips to an element", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-shots-"));
    try {
      const { calls, page } = fakePage({ href: "http://localhost:3000/" });
      const browser = new BrowserSession(async () => page, dir);
      const shot = await browser.screenshot({ name: "Settings Page", selector: ".card" });
      expect(shot.path).toBe(join(dir, "settings-page.png"));
      expect(readFileSync(shot.path)).toEqual(PNG);
      expect(calls.at(-1)).toMatchObject({ method: "Page.captureScreenshot", params: { format: "png", clip: { x: 10, y: 20, width: 100, height: 50, scale: 1 } } });
      await expect(browser.screenshot({ name: "x", selector: "#missing" })).rejects.toThrow("No element matches #missing");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("BrowserSession when Chrome stops", () => {
  test("navigate after the socket drops relaunches Chrome with the current viewport and reports the restart", async () => {
    const { launches, viewports, connect } = fakeLaunches();
    const browser = new BrowserSession(connect, "/unused", { logPath: "/arts/chrome.log" });
    await browser.setViewport(900, 700);
    expect(await browser.navigate("http://localhost:3000/")).toEqual({ url: "http://localhost:3000/", title: "App" });
    launches[0]!.drop();
    await tick();
    expect(launches[0]!.closedByTack()).toBe(1);
    expect(await browser.navigate("http://localhost:3000/a")).toEqual({
      url: "http://localhost:3000/a", title: "App", browserRestarted: true, previousCrash: "DevTools socket closed (code 1006)",
    });
    expect(launches).toHaveLength(2);
    expect(viewports[1]).toEqual({ width: 900, height: 700 });
    expect(launches[1]!.calls.find((c) => c.method === "Emulation.setDeviceMetricsOverride")?.params).toMatchObject({ width: 900, height: 700 });
    expect(await browser.navigate("http://localhost:3000/b")).toEqual({ url: "http://localhost:3000/b", title: "App" });
  });

  test("navigate retries once when its own send finds the connection closed", async () => {
    const { launches, connect } = fakeLaunches();
    const browser = new BrowserSession(connect, "/unused");
    await browser.navigate("http://localhost:3000/");
    launches[0]!.transport.closed = true;
    const result = await browser.navigate("http://localhost:3000/again");
    expect(result).toMatchObject({ url: "http://localhost:3000/again", browserRestarted: true });
    expect(launches).toHaveLength(2);
  });

  test("other actions after a crash fail with the restart error, never the bare closed-connection error", async () => {
    const { launches, connect } = fakeLaunches();
    const browser = new BrowserSession(connect, "/unused");
    await browser.navigate("http://localhost:3000/");
    launches[0]!.drop({ code: 1006, reason: "abnormal" });
    const restarted = "Tack's headless Chrome stopped (DevTools socket closed (code 1006: abnormal)) and was restarted; page state was lost, so call browser_navigate again.";
    await expect(browser.snapshot()).rejects.toThrow(restarted);
    await expect(browser.click("#go")).rejects.toThrow(restarted);
    await expect(browser.evaluate("1")).rejects.toThrow(restarted);
    await expect(browser.screenshot({ name: "x" })).rejects.toThrow(restarted);
    expect(launches).toHaveLength(2);
    await browser.navigate("http://localhost:3000/");
    await expect(browser.snapshot()).resolves.toBeTruthy();
  });

  test("an action whose send hits a closed connection reports the restart instead of the transport error", async () => {
    const { launches, connect } = fakeLaunches();
    const browser = new BrowserSession(connect, "/unused");
    await browser.navigate("http://localhost:3000/");
    launches[0]!.transport.closed = true;
    const error = await browser.click("#go").catch((e: Error) => e);
    expect(String(error)).toContain("and was restarted; page state was lost, so call browser_navigate again.");
    expect(String(error)).not.toContain("connection is closed");
  });

  test("the crash reason uses Chrome's exit and log tail when it exited", async () => {
    const { launches, connect } = fakeLaunches(() => "Chrome exited with signal SIGTRAP; last log lines: FATAL: boom");
    const browser = new BrowserSession(connect, "/unused");
    await browser.navigate("http://localhost:3000/");
    launches[0]!.drop();
    expect((await browser.navigate("http://localhost:3000/")).previousCrash).toBe("Chrome exited with signal SIGTRAP; last log lines: FATAL: boom");
  });

  test(`stops relaunching after ${MAX_CHROME_CRASHES} crashes and points at chrome.log`, async () => {
    const { launches, connect } = fakeLaunches();
    const browser = new BrowserSession(connect, "/unused", { logPath: "/arts/ses/agt/chrome.log" });
    for (let i = 0; i < MAX_CHROME_CRASHES; i++) {
      await browser.navigate("http://localhost:3000/");
      launches.at(-1)!.drop({ code: 1006, reason: `crash ${i + 1}` });
      await tick();
    }
    const error = await browser.navigate("http://localhost:3000/").catch((e: Error) => e.message);
    expect(launches).toHaveLength(MAX_CHROME_CRASHES);
    expect(error).toContain(`stopped ${MAX_CHROME_CRASHES} times`);
    expect(error).toContain("1) DevTools socket closed (code 1006: crash 1); 2) DevTools socket closed (code 1006: crash 2); 3) DevTools socket closed (code 1006: crash 3)");
    expect(error).toContain("/arts/ses/agt/chrome.log");
    expect(error).toContain("report this error verbatim");
    await expect(browser.snapshot()).rejects.toThrow("will not relaunch it again");
  });

  test("closing the session on shutdown is not counted as a crash", async () => {
    const { launches, connect } = fakeLaunches();
    const browser = new BrowserSession(connect, "/unused");
    await browser.navigate("http://localhost:3000/");
    browser.close();
    await tick();
    launches[0]!.drop();
    await tick();
    expect(await browser.navigate("http://localhost:3000/")).toEqual({ url: "http://localhost:3000/", title: "App" });
  });
});

describe("Chrome enterprise policy blocking remote debugging", () => {
  const policyLog = [
    "DevTools listening on ws://127.0.0.1:60037/devtools/browser/abc",
    `[1208/101010.123:ERROR:devtools_http_handler.cc(310)] ${CHROME_POLICY_BLOCK_MARKER}.`,
    "[1208/101010.456:ERROR:policy_conversions_client.cc(182)] CloudProfileReportingEnabled has an error",
  ].join("\n");

  test("the marker is found anywhere in chrome.log and nowhere else", () => {
    expect(chromePolicyBlocked(policyLog)).toBe(true);
    expect(chromePolicyBlocked("DevTools listening on ws://127.0.0.1:1/devtools/browser/x\nFATAL: boom")).toBe(false);
    expect(chromePolicyBlocked("")).toBe(false);
  });

  test("reading the policy block scans the whole log, not just its tail, and tolerates a missing log", () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-chrome-policy-"));
    try {
      const log = join(dir, "chrome.log");
      writeFileSync(log, `${policyLog}\n${Array.from({ length: 50 }, (_, i) => `noise ${i}`).join("\n")}\n`);
      expect(readLogTail(log, 10)).not.toContain(CHROME_POLICY_BLOCK_MARKER);
      expect(readPolicyBlocked(log)).toBe(true);
      expect(readPolicyBlocked(join(dir, "missing.log"))).toBe(false);
      expect(readPolicyBlocked(undefined)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the message names the policy and chrome.log and gives no bypass advice", () => {
    const message = chromePolicyBlockedMessage("/arts/ses/agt/chrome.log");
    expect(message).toBe(
      "Chrome's enterprise policy disallows DevTools remote debugging (RemoteDebuggingAllowed), so Tack can't drive it and won't relaunch it. " +
        "chrome.log says: \"DevTools remote debugging is disallowed by the system admin.\" " +
        "Screenshots can't be taken with this Chrome until whoever manages its policy allows remote debugging. Stop and report this error verbatim. " +
        "Chrome's log is at /arts/ses/agt/chrome.log.",
    );
    expect(chromePolicyBlockedMessage()).not.toContain("Chrome's log is at");
    for (const bypass of [/firefox|safari|chromium|edge|another browser|other browser/i, /--|flag/i, /profile/i, /registry|defaults write|plist/i])
      expect(message).not.toMatch(bypass);
  });

  test("a socket drop with the policy marker is terminal: no relaunch, no crash counted, every action fails with the policy error", async () => {
    let blocked = false;
    const { launches, connect } = fakeLaunches(() => null, () => blocked);
    const browser = new BrowserSession(connect, "/unused", { logPath: "/arts/ses/agt/chrome.log", exitGraceMs: 20 });
    await browser.navigate("http://localhost:3000/");
    blocked = true;
    launches[0]!.drop({ code: 1006, reason: "Connection ended" });
    await tick();
    const message = chromePolicyBlockedMessage("/arts/ses/agt/chrome.log");
    await expect(browser.navigate("http://localhost:3000/")).rejects.toThrow(message);
    await expect(browser.snapshot()).rejects.toThrow(message);
    await expect(browser.click("#go")).rejects.toThrow(message);
    await expect(browser.type("#q", "x")).rejects.toThrow(message);
    await expect(browser.waitFor({ selector: "#q" })).rejects.toThrow(message);
    await expect(browser.evaluate("1")).rejects.toThrow(message);
    await expect(browser.setViewport(800, 600)).rejects.toThrow(message);
    await expect(browser.screenshot({ name: "x" })).rejects.toThrow(message);
    expect(launches).toHaveLength(1);
    expect(launches[0]!.closedByTack()).toBe(1);
    for (let i = 0; i < MAX_CHROME_CRASHES + 1; i++) {
      const error = await browser.navigate("http://localhost:3000/").catch((e: Error) => e.message);
      expect(error).toBe(message);
      expect(error).not.toContain("will not relaunch it again");
      expect(error).not.toContain("was restarted");
    }
    expect(launches).toHaveLength(1);
  });

  test("navigate whose own send finds the connection closed by the policy does not retry", async () => {
    let blocked = false;
    const { launches, connect } = fakeLaunches(undefined, () => blocked);
    const browser = new BrowserSession(connect, "/unused", { exitGraceMs: 20 });
    await browser.navigate("http://localhost:3000/");
    blocked = true;
    launches[0]!.transport.closed = true;
    await expect(browser.navigate("http://localhost:3000/again")).rejects.toThrow(chromePolicyBlockedMessage());
    expect(launches).toHaveLength(1);
  });

  test("connect failing with ChromePolicyBlockedError makes the session terminal without connecting again", async () => {
    let connects = 0;
    const message = chromePolicyBlockedMessage("/arts/chrome.log");
    const browser = new BrowserSession(async () => { connects++; throw new ChromePolicyBlockedError(message); }, "/unused");
    await expect(browser.navigate("http://localhost:3000/")).rejects.toThrow(message);
    await expect(browser.navigate("http://localhost:3000/")).rejects.toThrow(message);
    await expect(browser.snapshot()).rejects.toThrow(message);
    await expect(browser.evaluate("1")).rejects.toThrow(message);
    await expect(browser.screenshot({ name: "x" })).rejects.toThrow(message);
    expect(connects).toBe(1);
  });

  test("an ordinary drop with no policy marker still relaunches", async () => {
    const { launches, connect } = fakeLaunches(() => null, () => false);
    const browser = new BrowserSession(connect, "/unused", { exitGraceMs: 20 });
    await browser.navigate("http://localhost:3000/");
    launches[0]!.drop();
    await tick();
    expect(await browser.navigate("http://localhost:3000/a")).toMatchObject({ browserRestarted: true, previousCrash: "DevTools socket closed (code 1006)" });
    expect(launches).toHaveLength(2);
  });
});

describe("attach_screenshot", () => {
  test("accepts only PNGs inside the agent's screenshots dir, at most five", () => {
    const { session, agent } = fixture();
    const dir = agentScreenshotsDir(session.id, agent.id);
    mkdirSync(dir, { recursive: true });
    const outside = join(mkdtempSync(join(tmpdir(), "tack-outside-")), "evil.png");
    writeFileSync(outside, PNG);
    writeFileSync(join(dir, "notes.txt"), "x");
    expect(() => attachScreenshot({ sessionId: session.id, agentId: agent.id, path: outside, caption: "x" })).toThrow("Only screenshots from browser_screenshot");
    expect(() => attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "..", "..", agent.id, "prompt.md"), caption: "x" })).toThrow();
    expect(() => attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "notes.txt"), caption: "x" })).toThrow("Only PNG");

    for (let i = 0; i < MAX_SCREENSHOTS; i++) {
      writeFileSync(join(dir, `s${i}.png`), PNG);
      expect(attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, `s${i}.png`), caption: `Shot ${i}` }).attached).toBe(i + 1);
    }
    writeFileSync(join(dir, "extra.png"), PNG);
    expect(() => attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "extra.png"), caption: "x" })).toThrow(`Already attached ${MAX_SCREENSHOTS}`);
    // Re-attaching the same file updates its caption instead of counting again.
    expect(attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "s0.png"), caption: "Renamed" }).attached).toBe(MAX_SCREENSHOTS);

    const docs = listSessionDocuments(session.id);
    expect(docs).toHaveLength(MAX_SCREENSHOTS);
    expect(docs.every((d) => d.added_by === "agent" && d.kind === "file")).toBe(true);
    expect(docs.find((d) => d.id === readScreenshotManifest(session.id, agent.id)[0]!.docId)?.title).toBe("Renamed");
    expect(screenshotOutput(session.id, agent.id).screenshots[0]).toMatchObject({ caption: "Renamed" });
    expect(screenshotOutput(session.id, agent.id)).not.toHaveProperty("screenshotPublish");
  });
});

describe("PR body screenshots section", () => {
  const entries = [{ caption: "Settings page [new]", url: "https://github.com/a/b/blob/c1/pr-1/x.png?raw=true" }];
  test("appends a marked block, keeping the description", () => {
    const body = upsertScreenshotSection("## Summary\nDoes things.\n\n", entries);
    expect(body).toBe([
      "## Summary", "Does things.", "", SCREENSHOTS_START, "## Screenshots", "",
      "![Settings page \\[new\\]](https://github.com/a/b/blob/c1/pr-1/x.png?raw=true)", "Settings page [new]", SCREENSHOTS_END, "",
    ].join("\n"));
    expect(upsertScreenshotSection("", entries).startsWith(SCREENSHOTS_START)).toBe(true);
  });
  test("replaces only between the markers and is idempotent", () => {
    const body = `Intro\n\n${SCREENSHOTS_START}\nold stuff\n${SCREENSHOTS_END}\n\nFooter <!-- other -->`;
    const once = upsertScreenshotSection(body, entries);
    expect(once.startsWith("Intro\n\n")).toBe(true);
    expect(once.endsWith(`${SCREENSHOTS_END}\n\nFooter <!-- other -->`)).toBe(true);
    expect(once).not.toContain("old stuff");
    expect(upsertScreenshotSection(once, entries)).toBe(once);
  });
  test("a stray start marker earlier in the body is left alone", () => {
    const body = `${SCREENSHOTS_START} quoted\nKeep me\n${SCREENSHOTS_START}\nold\n${SCREENSHOTS_END}`;
    expect(upsertScreenshotSection(body, entries)).toContain("Keep me");
  });
});

type Call = string[];
function fakeGh(responses: (args: Call) => string | Error) {
  const calls: Call[] = [];
  const inputs: any[] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    const i = args.indexOf("--input");
    if (i >= 0) inputs.push(JSON.parse(readFileSync(args[i + 1]!, "utf8")));
    const r = responses(args);
    if (r instanceof Error) throw r;
    return r;
  };
  return { gh, calls, inputs };
}

describe("publishing screenshots to the PR", () => {
  test("creates the screenshot branch from the base head when it is missing", async () => {
    const { gh, calls } = fakeGh((args) => {
      if (args[1] === "repos/a/b/git/ref/heads/tack/screenshots/ses_1") return new Error("gh: Not Found (HTTP 404)");
      if (args[1] === "repos/a/b/git/ref/heads/main") return JSON.stringify({ object: { sha: "base123" } });
      return "{}";
    });
    expect(await ensureScreenshotBranch(gh, "/repo", "repos/a/b", "tack/screenshots/ses_1", "main")).toBe("created");
    expect(calls).toEqual([
      ["api", "repos/a/b/git/ref/heads/tack/screenshots/ses_1"],
      ["api", "repos/a/b/git/ref/heads/main"],
      ["api", "-X", "POST", "repos/a/b/git/refs", "-f", "ref=refs/heads/tack/screenshots/ses_1", "-f", "sha=base123"],
    ]);
    const existing = fakeGh(() => "{}");
    expect(await ensureScreenshotBranch(existing.gh, "/repo", "repos/a/b", "x", "main")).toBe("existing");
    const broken = fakeGh(() => new Error("gh: Bad credentials (HTTP 401)"));
    await expect(ensureScreenshotBranch(broken.gh, "/repo", "repos/a/b", "x", "main")).rejects.toThrow("Bad credentials");
  });

  test("uploads each attached PNG, rewrites the PR body block and records URLs", async () => {
    const { session, pr, agent } = fixture();
    const dir = agentScreenshotsDir(session.id, agent.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "home.png"), PNG);
    const { docId } = attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "home.png"), caption: "Home page" });
    const branch = screenshotBranch(session.id);
    const path = `pr-12/${agent.id}-home.png`;
    const { gh, calls, inputs } = fakeGh((args) => {
      if (args[1] === "repos/acme/web/pulls/12" && args.length === 2) return JSON.stringify({ body: "Desc", base: { ref: "main" } });
      if (args[1] === `repos/acme/web/git/ref/heads/${branch}`) return new Error("gh: Not Found (HTTP 404)");
      if (args[1] === "repos/acme/web/git/ref/heads/main") return JSON.stringify({ object: { sha: "base1" } });
      if (args[1]?.startsWith(`repos/acme/web/contents/${path}?ref=`)) return new Error("gh: Not Found (HTTP 404)");
      if (args.includes("PUT")) return JSON.stringify({ commit: { sha: "c0ffee" } });
      return "{}";
    });
    const record = await publishScreenshots(config(), agent.id, { gh });
    const url = `https://github.com/acme/web/blob/c0ffee/${path}?raw=true`;
    expect(record).toMatchObject({ status: "published", urls: { [docId]: url } });
    const put = calls.find((c) => c.includes("PUT"))!;
    expect(put.slice(0, 5)).toEqual(["api", "-X", "PUT", `repos/acme/web/contents/${path}`, "--input"]);
    expect(inputs[0]).toEqual({ message: "Add screenshot for #12", content: PNG.toString("base64"), branch });
    const patch = calls.find((c) => c.includes("PATCH"))!;
    expect(patch.slice(0, 5)).toEqual(["api", "-X", "PATCH", "repos/acme/web/pulls/12", "-f"]);
    expect(patch[5]).toBe(`body=${upsertScreenshotSection("Desc", [{ caption: "Home page", url }])}`);
    expect(calls.some((c) => c.join(" ").includes("feature"))).toBe(false);
    expect(readArtifact(getSessionPr(pr.id)!.body_ref)).toBe(patch[5]!.slice("body=".length));
    expect(screenshotOutput(session.id, agent.id)).toEqual({
      screenshots: [{ docId, path: join(dir, "home.png"), caption: "Home page", url }],
      screenshotPublish: { status: "published" },
    });
  });

  test("a failed publish sets the agent error and keeps the documents", async () => {
    const { session, agent } = fixture();
    const dir = agentScreenshotsDir(session.id, agent.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.png"), PNG);
    attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "a.png"), caption: "A" });
    const { gh } = fakeGh(() => new Error("gh: Resource not accessible by integration (HTTP 403)"));
    const record = await publishScreenshots(config(), agent.id, { gh });
    expect(record.status).toBe("failed");
    expect(getAgent(agent.id)!.error).toContain("Screenshot publish failed: gh: Resource not accessible");
    expect(screenshotOutput(session.id, agent.id).screenshotPublish).toEqual({ status: "failed", error: "gh: Resource not accessible by integration (HTTP 403)" });
    expect(listSessionDocuments(session.id)).toHaveLength(1);
  });

  test("nothing attached records no_screenshots without calling gh", async () => {
    const { agent } = fixture();
    const { gh, calls } = fakeGh(() => "{}");
    expect((await publishScreenshots(config(), agent.id, { gh })).status).toBe("no_screenshots");
    expect(calls).toEqual([]);
  });
});

describe("exclusions", () => {
  test("resolveBootTarget ignores screenshot worktrees unless named", () => {
    const worker = { id: "w", project_name: "web", worktree_path: "/w", kind: null } as AgentRow;
    const shot = { ...worker, id: "s", worktree_path: "/s", kind: "screenshot" } as AgentRow;
    expect(resolveBootTarget([worker, shot], "web", undefined, () => true)).toMatchObject({ ok: true, agent: { id: "w" } });
    expect(resolveBootTarget([shot], "web", undefined, () => true)).toMatchObject({ ok: false, reason: "none" });
    expect(resolveBootTarget([worker, shot], "web", "s", () => true)).toMatchObject({ ok: true, path: "/s" });
  });

  test("screenshot agents can't be continued or revived and get their own label", () => {
    const { session, pr, agent } = fixture();
    getDb().prepare("UPDATE sessions SET plan_approved_at = ? WHERE id = ?").run(new Date().toISOString(), session.id);
    setAgentStatus(agent.id, "done");
    expect(() => prepareContinuation(session.id, agent.id, "again", config())).toThrow("run screenshot_pr again");
    setAgentStatus(agent.id, "running");
    expect(selectAgentsToRevive([getAgent(agent.id)!], { alive: () => false })).toEqual([]);
    expect(agentLabel(getAgent(agent.id)!, [pr])).toBe("screenshot #12");
  });
});

describe("startScreenshot refusals", () => {
  const ok = () => ({ ok: true as const });
  test("refuses closed PRs, projects without boot, and a busy PR", () => {
    const closed = fixture({ state: "closed" });
    expect(() => startScreenshot(config(), closed.session.id, { pr: 12, prompt: "x" }, { checkModel: ok, spawn: () => 1 })).toThrow("only open session PRs");
    const open = fixture();
    expect(() => startScreenshot(config(false), open.session.id, { pr: "#12", prompt: "x" }, { checkModel: ok, spawn: () => 1 })).toThrow("no boot configuration");
    expect(() => startScreenshot(config(), open.session.id, { pr: 99, prompt: "x" }, { checkModel: ok, spawn: () => 1 })).toThrow("isn't a PR in this session");
    // The fixture's own screenshot agent is pending.
    expect(() => startScreenshot(config(), open.session.id, { pr: "https://github.com/acme/web/pull/12", prompt: "x" }, { checkModel: ok, spawn: () => 1 })).toThrow("already pending");
  });

  test("refuses a model that isn't offered, otherwise starts with roles.agent", () => {
    const { session, agent } = fixture();
    setAgentStatus(agent.id, "done");
    expect(() => startScreenshot(config(), session.id, { pr: 12, prompt: "x" }, { checkModel: () => ({ ok: false, message: "m is not offered" }), spawn: () => 1 })).toThrow("Refusing to screenshot: m is not offered");
    const spawned: string[] = [];
    const result = startScreenshot(config(), session.id, { pr: 12, prompt: "the settings page" }, { checkModel: ok, spawn: (_s, id) => { spawned.push(id); return 1; } });
    expect(result).toMatchObject({ pr: 12, model: "m" });
    expect(spawned).toEqual([result.agentId]);
    const row = getAgent(result.agentId)!;
    expect(row).toMatchObject({ kind: "screenshot", session_pr_id: agent.session_pr_id });
    expect(readArtifact(row.prompt_ref)).toContain("the settings page");
  });
});

async function toolNames(sessionId: string, agentId: string): Promise<string[]> {
  const { server, cleanup } = createCoordinationServer(sessionId, agentId, { screenshot: { loadConfig: async () => config() } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try { return (await client.listTools()).tools.map((t) => t.name); }
  finally { await client.close(); cleanup(); }
}

describe("coordination server", () => {
  test("registers screenshot tools only for screenshot agents", async () => {
    const shot = fixture();
    const worker = fixture({ kind: null });
    const fix = fixture({ kind: "pr_fix" });
    expect(await toolNames(shot.session.id, shot.agent.id)).toEqual(expect.arrayContaining([...SCREENSHOT_TOOLS]));
    for (const other of [worker, fix]) {
      const names = await toolNames(other.session.id, other.agent.id);
      expect(names).toContain("read_shared_context");
      expect(names.filter((n) => (SCREENSHOT_TOOLS as readonly string[]).includes(n))).toEqual([]);
    }
  });

  test("boot_app refuses non-screenshot callers", async () => {
    const { bootForAgent } = await import("../src/screenshot/boot");
    const worker = fixture({ kind: null });
    await expect(bootForAgent(config(), worker.session.id, worker.agent.id)).rejects.toThrow("only available to screenshot agents");
  });

  test("boot_app boots the agent's own checkout pinned to it and takes over locks", async () => {
    const { bootForAgent } = await import("../src/screenshot/boot");
    const { session, agent } = fixture();
    setAgentWorktree(agent.id, "/wt", "tack/x");
    const seen: any[] = [];
    const results = await bootForAgent(config(), session.id, agent.id, ["api"], {
      boot: ((_c: TackConfig, _s: string, opts: any) => { seen.push(opts); return [{ project: "web", status: "locked", holder: "ses_other" }]; }) as any,
    });
    expect(seen).toEqual([{ projects: ["web"], agents: { web: agent.id }, steal: true }]);
    expect(results[0]).toMatchObject({ project: "web", status: "locked" });
    expect(results[0]!.error).toContain("ses_other");
    expect(results[0]!.error).not.toContain("ask the human");
    expect(results.find((r) => r.project === "api")).toMatchObject({ status: "failed", error: "Unknown project api." });
  });
  test("displaced servers are recorded, noted, restored once and pinned to their original agent", async () => {
    const { bootForAgent, restoreDisplaced } = await import("../src/screenshot/boot");
    const shot = fixture();
    const original = fixture({ kind: null });
    setAgentWorktree(original.agent.id, tmpdir(), "original");
    const boot = (() => [{ project: "web", status: "booted", displaced: { sessionId: original.session.id, agentId: original.agent.id } }]) as any;
    const result = await bootForAgent(config(), shot.session.id, shot.agent.id, [], { boot });
    expect(result[0]?.note).toContain(original.session.id);
    const calls: any[] = [];
    const restore = ((_c: TackConfig, session: string, opts: any) => { calls.push({ session, opts }); return []; }) as any;
    restoreDisplaced(config(), shot.session.id, shot.agent.id, restore);
    restoreDisplaced(config(), shot.session.id, shot.agent.id, restore);
    expect(calls).toEqual([{ session: original.session.id, opts: { projects: ["web"], agents: { web: original.agent.id } } }]);
  });

  test("restoration skips an original agent whose worktree is missing", async () => {
    const { bootForAgent, restoreDisplaced } = await import("../src/screenshot/boot");
    const shot = fixture();
    const original = fixture({ kind: null });
    setAgentWorktree(original.agent.id, join(tmpdir(), `missing-${original.agent.id}`), "original");
    await bootForAgent(config(), shot.session.id, shot.agent.id, [], { boot: (() => [{ project: "web", status: "booted", displaced: { sessionId: original.session.id, agentId: original.agent.id } }]) as any });
    const calls: any[] = [];
    restoreDisplaced(config(), shot.session.id, shot.agent.id, ((...args: any[]) => { calls.push(args); return []; }) as any);
    expect(calls).toEqual([]);
  });

  test("stopping a screenshot agent schedules restoration without booting inline", () => {
    const shot = fixture();
    const spawn = spyOn(restoreRunner, "spawnDisplacedRestore").mockImplementation(() => {});
    const boot = spyOn(bootModule, "bootSession");
    try {
      stopAgent(shot.agent.id);
      expect(spawn).toHaveBeenCalledWith(shot.session.id, shot.agent.id);
      expect(boot).not.toHaveBeenCalled();
    } finally { spawn.mockRestore(); boot.mockRestore(); }
  });

  test("coordination cleanup unboots synchronously without restoring", () => {
    const shot = fixture();
    const unboot = spyOn(screenshotBoot, "unbootForAgent").mockReturnValue([]);
    const restore = spyOn(screenshotBoot, "restoreDisplaced");
    const load = spyOn(restoreRunner, "spawnDisplacedRestore").mockImplementation(() => {});
    try {
      const { cleanup } = createCoordinationServer(shot.session.id, shot.agent.id);
      cleanup();
      expect(unboot).toHaveBeenCalledWith(shot.session.id, shot.agent.id);
      expect(restore).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
    } finally { unboot.mockRestore(); restore.mockRestore(); load.mockRestore(); }
  });

  test("restoration skips a deleted original session", async () => {
    const { bootForAgent, restoreDisplaced } = await import("../src/screenshot/boot");
    const shot = fixture();
    const original = fixture();
    await bootForAgent(config(), shot.session.id, shot.agent.id, [], { boot: (() => [{ project: "web", status: "failed", displaced: { sessionId: original.session.id, agentId: original.agent.id } }]) as any });
    deleteSession(original.session.id);
    const calls: any[] = [];
    restoreDisplaced(config(), shot.session.id, shot.agent.id, ((...args: any[]) => { calls.push(args); return []; }) as any);
    expect(calls).toEqual([]);
  });

});

test("screenshot agents get a capture-only context", () => {
  let body = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_s, _n, text) => { body = text; return "/dev/null"; });
  try {
    buildAgentContext({ sessionId: "ses_ctx", agentId: "agt_ctx", projectName: "web", kind: "screenshot", screenshotPr: { number: 12, url: "https://github.com/acme/web/pull/12", headBranch: "feature" } });
  } finally { writer.mockRestore(); }
  expect(body).toContain("You are a screenshot agent for PR #12");
  for (const tool of SCREENSHOT_TOOLS) expect(body).toContain(`\`${tool}\``);
  expect(body).toContain("Never enter credentials");
  expect(body).toContain("Never run `gh`");
  expect(body).not.toContain("commit ALL of your changes");
  expect(body).toContain("Chrome's enterprise policy disallows DevTools remote debugging, stop immediately");
});

test("browser.chromePath is accepted by the config schema", () => {
  const parsed = ConfigSchema.parse({ roles: { supervisor: "x", agent: "x", summary: "x" }, browser: { chromePath: "/opt/chrome" } });
  expect(parsed.browser?.chromePath).toBe("/opt/chrome");
});
