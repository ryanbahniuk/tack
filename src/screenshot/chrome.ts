import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TackConfig } from "../config/schema";

/**
 * A Tack-managed headless Chrome for screenshot agents. It runs inside the agent's
 * coordination MCP server — Tack's process, outside the agent's OS sandbox — so the
 * agent never launches a browser itself (an unattended run can't answer the
 * permission prompt that needs). One browser per agent, a throwaway profile, and the
 * DevTools protocol over Bun's built-in WebSocket; no browser automation dependency.
 */

const MAC_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];
const LINUX_CANDIDATES = ["google-chrome", "chromium", "chromium-browser"];

export function resolveChromePath(
  config: Pick<TackConfig, "browser">,
  deps: { platform?: NodeJS.Platform; exists?: (path: string) => boolean; which?: (bin: string) => string | null } = {},
): string {
  const exists = deps.exists ?? existsSync;
  const which = deps.which ?? ((bin: string) => Bun.which(bin));
  const configured = config.browser?.chromePath;
  if (configured) {
    if (!exists(configured)) throw new Error(`browser.chromePath ${configured} does not exist; fix it with \`tack config edit\`.`);
    return configured;
  }
  const platform = deps.platform ?? process.platform;
  if (platform === "darwin") {
    const found = MAC_CANDIDATES.find((path) => exists(path));
    if (found) return found;
  } else if (platform === "linux") {
    for (const bin of LINUX_CANDIDATES) {
      const found = which(bin);
      if (found) return found;
    }
  }
  const looked = platform === "darwin" ? MAC_CANDIDATES : platform === "linux" ? LINUX_CANDIDATES : [];
  throw new Error(
    `No Chrome or Chromium found${looked.length ? ` (looked for ${looked.join(", ")})` : ` for platform ${platform}`}. ` +
      "Install Google Chrome, or set browser.chromePath with `tack config edit`.",
  );
}

/** The slice of the DevTools protocol the browser tools need, so tests can fake it. */
export interface CdpTransport {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
  close(): void;
  readonly closed?: boolean;
  onClose?(cb: (info: CdpCloseInfo) => void): void;
}

export interface CdpCloseInfo { code: number; reason: string }

/** A minimal CDP client: request/response correlation by id over one WebSocket.
 * Events are ignored; the tools poll page state instead of subscribing. */
export async function connectCdp(wsUrl: string, timeoutMs = 10_000): Promise<CdpTransport> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out connecting to Chrome DevTools at ${wsUrl}`)), timeoutMs);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error(`Could not connect to Chrome DevTools at ${wsUrl}`)); }, { once: true });
  });
  let next = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  ws.addEventListener("message", (event) => {
    let msg: { id?: number; result?: unknown; error?: { message?: string } };
    try { msg = JSON.parse(String(event.data)); } catch { return; }
    if (msg.id === undefined) return;
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(msg.error.message ?? "DevTools error"));
    else waiter.resolve(msg.result ?? {});
  });
  let closed = false;
  const listeners: ((info: CdpCloseInfo) => void)[] = [];
  ws.addEventListener("close", (event) => {
    closed = true;
    for (const waiter of pending.values()) waiter.reject(new Error("Chrome DevTools connection closed"));
    pending.clear();
    const info = { code: event.code, reason: event.reason };
    for (const cb of listeners.splice(0)) { try { cb(info); } catch { /* listener bug must not break close */ } }
  });
  return {
    get closed() { return closed || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING; },
    onClose(cb) { listeners.push(cb); },
    send(method, params = {}, sessionId) {
      if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Chrome DevTools connection is closed"));
      const id = next++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
    close() { try { ws.close(); } catch { /* already closed */ } },
  };
}

export const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

export interface ChromeExitInfo { code: number | null; signal: string | null }

export const CHROME_POLICY_BLOCK_MARKER = "DevTools remote debugging is disallowed by the system admin";

export function chromePolicyBlocked(log: string): boolean {
  return log.includes(CHROME_POLICY_BLOCK_MARKER);
}

export function chromePolicyBlockedMessage(logPath?: string): string {
  const message =
    "Chrome's enterprise policy disallows DevTools remote debugging (RemoteDebuggingAllowed), so Tack can't drive it and won't relaunch it. " +
    `chrome.log says: "${CHROME_POLICY_BLOCK_MARKER}." ` +
    "Screenshots can't be taken with this Chrome until whoever manages its policy allows remote debugging. Stop and report this error verbatim.";
  return logPath ? `${message} Chrome's log is at ${logPath}.` : message;
}

export class ChromePolicyBlockedError extends Error {
  constructor(message = chromePolicyBlockedMessage()) {
    super(message);
    this.name = "ChromePolicyBlockedError";
  }
}

export function readPolicyBlocked(path: string | undefined): boolean {
  if (!path) return false;
  try { return chromePolicyBlocked(readFileSync(path, "utf8")); } catch { return false; }
}

export interface LaunchedChrome {
  wsUrl: string;
  /** Synchronous so it can run from a process `exit` handler. */
  kill(): void;
  /** How Chrome exited on its own; null while running or after Tack killed it. */
  exitInfo(): ChromeExitInfo | null;
  logTail(lines?: number): string;
  /** Whether chrome.log anywhere says the enterprise policy disallows remote debugging. */
  policyBlocked(): boolean;
}

export function readLogTail(path: string | undefined, lines = 10): string {
  if (!path) return "";
  try {
    return readFileSync(path, "utf8").split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-lines).join("\n");
  } catch { return ""; }
}

/** One line for a crash report: how Chrome exited plus its last log lines, or null
 * when it is still running (the socket dropped on its own). */
export function describeChromeExit(chrome: Pick<LaunchedChrome, "exitInfo" | "logTail">, lines = 5): string | null {
  const exit = chrome.exitInfo();
  if (!exit) return null;
  const head = exit.signal ? `Chrome exited with signal ${exit.signal}` : `Chrome exited with code ${exit.code}`;
  const tail = chrome.logTail(lines).split("\n").map((l) => l.trim()).filter(Boolean).join(" | ");
  return tail ? `${head}; last log lines: ${tail}` : head;
}

export function chromeArgs(userDataDir: string, viewport = DEFAULT_VIEWPORT): string[] {
  return [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    `--window-size=${viewport.width},${viewport.height}`,
    "--use-mock-keychain",
    "--password-store=basic",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--disable-breakpad",
    "--disable-crash-reporter",
    "--disable-hang-monitor",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-dev-shm-usage",
    "--metrics-recording-only",
    "--no-service-autorun",
    "--disable-features=Translate,MediaRouter,OptimizationHints,DialMediaRouteProvider",
    "about:blank",
  ];
}

/** Chrome writes `<port>\n<browser ws path>` to `DevToolsActivePort` once it listens. */
export function parseDevToolsActivePort(body: string): string | null {
  const [port, path] = body.trim().split("\n").map((l) => l.trim());
  return port && /^\d+$/.test(port) && path?.startsWith("/") ? `ws://127.0.0.1:${port}${path}` : null;
}

export async function launchChrome(
  chromePath: string,
  opts: { viewport?: typeof DEFAULT_VIEWPORT; timeoutMs?: number; logPath?: string } = {},
): Promise<LaunchedChrome> {
  // A fresh profile per launch: no cookies, extensions or sign-ins of the human's.
  const userDataDir = mkdtempSync(join(tmpdir(), "tack-chrome-"));
  let child: ChildProcess | null = null;
  let exit: ChromeExitInfo | null = null;
  let killed = false;
  const kill = () => {
    killed = true;
    if (child?.pid && child.exitCode === null && child.signalCode === null) { try { process.kill(child.pid, "SIGKILL"); } catch { /* gone */ } }
    child = null;
    rmSync(userDataDir, { recursive: true, force: true });
  };
  const logTail = (lines = 10) => readLogTail(opts.logPath, lines);
  const policyBlocked = () => readPolicyBlocked(opts.logPath);
  try {
    let logFd: number | null = null;
    if (opts.logPath) {
      mkdirSync(dirname(opts.logPath), { recursive: true });
      logFd = openSync(opts.logPath, "w");
    }
    try {
      child = spawn(chromePath, chromeArgs(userDataDir, opts.viewport), { stdio: logFd === null ? "ignore" : ["ignore", logFd, logFd] });
    } finally {
      if (logFd !== null) closeSync(logFd);
    }
    child.once("exit", (code, signal) => { if (!killed) exit = { code, signal }; });
    let spawnError: Error | null = null;
    child.once("error", (error) => { spawnError = error; });
    const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
    const portFile = join(userDataDir, "DevToolsActivePort");
    const withLog = (message: string) => { const tail = logTail(5); return tail ? `${message} Last log lines:\n${tail}` : message; };
    while (Date.now() < deadline) {
      if (policyBlocked()) throw new ChromePolicyBlockedError(chromePolicyBlockedMessage(opts.logPath));
      if (spawnError) throw new Error(`Could not start Chrome at ${chromePath}: ${(spawnError as Error).message}`);
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(withLog(`Chrome at ${chromePath} exited with ${child.signalCode ? `signal ${child.signalCode}` : `code ${child.exitCode}`} before DevTools started.`));
      const wsUrl = existsSync(portFile) ? parseDevToolsActivePort(readFileSync(portFile, "utf8")) : null;
      if (wsUrl) {
        if (policyBlocked()) throw new ChromePolicyBlockedError(chromePolicyBlockedMessage(opts.logPath));
        return { wsUrl, kill, exitInfo: () => exit, logTail, policyBlocked };
      }
      await Bun.sleep(100);
    }
    throw new Error(withLog(`Chrome at ${chromePath} did not open DevTools within ${Math.round((opts.timeoutMs ?? 20_000) / 1000)}s.`));
  } catch (error) {
    kill();
    throw error;
  }
}
