import { existsSync as fsExistsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TackConfig } from "../config/schema";
import { getAgent, getSession, listBootLinks } from "../db";
import { prepareScreenshotArtifact, readArtifact } from "../artifacts/store";
import { bootSession, unbootSession } from "../boot";
import { bootLogPath } from "../boot/exec";
import type { BootPlan } from "../boot/recipe";

export const MAC_BROWSERS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];
export const PATH_BROWSERS = ["google-chrome", "chromium", "chromium-browser"];
export const SCREENSHOT_NAME_RE = /^[a-z0-9-]+$/;
const BROWSER_TIMEOUT_MS = 60_000;

export type BrowserRun = (cmd: string[], opts: { timeoutMs: number }) => Promise<{ code: number | null; stderr: string; timedOut: boolean }>;

export interface CaptureDeps {
  run?: BrowserRun;
  fetch?: (url: string, init?: RequestInit) => Promise<unknown>;
  existsSync?: (path: string) => boolean;
  which?: (bin: string) => string | null;
  boot?: typeof bootSession;
  unboot?: typeof unbootSession;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface CaptureInput {
  agentId: string;
  path?: string;
  name?: string;
  width?: number;
  height?: number;
  waitSeconds?: number;
}

export interface CaptureResult { ok: true; name: string; path: string; url: string; data: string }

export function resolveBrowser(config: Pick<TackConfig, "screenshotBrowser">, deps: Pick<CaptureDeps, "existsSync" | "which"> = {}): string {
  if (config.screenshotBrowser) return config.screenshotBrowser;
  const exists = deps.existsSync ?? fsExistsSync;
  const which = deps.which ?? ((bin: string) => Bun.which(bin));
  const app = MAC_BROWSERS.find((p) => exists(p));
  if (app) return app;
  for (const bin of PATH_BROWSERS) {
    const found = which(bin);
    if (found) return found;
  }
  throw new Error(
    "No Chrome-compatible browser found for screenshots. Ask the Tack ops agent (`tack ops`) or run `tack config edit` " +
      "to set `screenshotBrowser` to the browser's executable path.",
  );
}

export function joinUrl(base: string, path: string): string {
  if (!path) return base;
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export const runBrowser: BrowserRun = async (cmd, { timeoutMs }) => {
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, timeoutMs);
  try {
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    return { code, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
};

function lastLine(s: string): string {
  return s.trim().split("\n").filter(Boolean).pop() ?? "";
}

async function waitForApp(url: string, waitSeconds: number, logPath: string, deps: CaptureDeps): Promise<void> {
  const doFetch = deps.fetch ?? ((u: string, init?: RequestInit) => fetch(u, init));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + waitSeconds * 1000;
  for (;;) {
    try {
      await doFetch(url, { signal: AbortSignal.timeout(5000), redirect: "manual" });
      return;
    } catch { /* not listening yet */ }
    if (now() >= deadline) throw new Error(`The app at ${url} didn't respond within ${waitSeconds}s. Boot log: ${logPath}`);
    await sleep(1000);
  }
}

export async function captureScreenshot(config: TackConfig, sessionId: string, input: CaptureInput, deps: CaptureDeps = {}): Promise<CaptureResult> {
  const name = input.name ?? "screenshot";
  if (!SCREENSHOT_NAME_RE.test(name)) throw new Error(`Invalid screenshot name "${name}": use lowercase letters, digits and dashes.`);
  const agent = getAgent(input.agentId);
  if (!agent || agent.session_id !== sessionId) throw new Error(`Agent ${input.agentId} isn't part of this session.`);
  if (agent.kind === "review" || agent.kind === "pr_fix") throw new Error(`Agent ${input.agentId} is a ${agent.kind} agent; screenshots are for the agent whose work becomes the PR.`);
  const project = config.projects.find((p) => p.name === agent.project_name);
  if (!project?.frontend) throw new Error(`Project "${agent.project_name}" isn't a frontend project.`);
  if (!agent.worktree_path) throw new Error(`Agent ${input.agentId} has no worktree yet — it hasn't run.`);
  if (getSession(sessionId)?.screenshots_requested === 0) throw new Error("The human declined screenshots for this session.");

  const running = () => listBootLinks(sessionId).find((r) => r.project_name === project.name && r.agent_id === agent.id && (r.status === "running" || r.status === "booted"));
  let row = running();
  let booted = false;
  if (!row) {
    const outcome = (deps.boot ?? bootSession)(config, sessionId, { projects: [project.name], agents: { [project.name]: agent.id } })
      .find((o) => o.project === project.name);
    if (outcome?.status === "locked") throw new Error(`Can't boot ${project.name}: its boot lock is held by session ${outcome.holder ?? "?"}.`);
    if (outcome?.status !== "booted") throw new Error(`Can't boot ${project.name}: ${outcome?.error ?? outcome?.status ?? "no boot outcome"}.`);
    booted = true;
    row = running();
  }
  try {
    if (!row?.plan_path) throw new Error(`No boot record for ${project.name}.`);
    let plan: BootPlan;
    try { plan = JSON.parse(readArtifact(row.plan_path)) as BootPlan; } catch { throw new Error(`The stored boot plan for ${project.name} is unreadable.`); }
    const base = plan.url?.trim();
    if (!base) throw new Error(`The boot recipe for ${project.name} has no url.`);
    const url = joinUrl(base, input.path ?? "");
    await waitForApp(url, input.waitSeconds ?? 90, row.log_path ?? bootLogPath(sessionId, project.name), deps);

    const browser = resolveBrowser(config, deps);
    const out = prepareScreenshotArtifact(sessionId, agent.id, name);
    const profile = mkdtempSync(join(tmpdir(), "tack-screenshot-profile-"));
    try {
      const result = await (deps.run ?? runBrowser)([
        browser, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
        `--user-data-dir=${profile}`, `--window-size=${input.width ?? 1440},${input.height ?? 900}`,
        "--virtual-time-budget=5000", `--screenshot=${out}`, url,
      ], { timeoutMs: BROWSER_TIMEOUT_MS });
      if (result.timedOut) throw new Error(`The browser didn't finish within ${BROWSER_TIMEOUT_MS / 1000}s.`);
      if (!fsExistsSync(out) || statSync(out).size === 0)
        throw new Error(`The browser wrote no screenshot (exit ${result.code ?? "?"}${lastLine(result.stderr) ? `: ${lastLine(result.stderr)}` : ""}).`);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
    return { ok: true, name, path: out, url, data: readFileSync(out).toString("base64") };
  } finally {
    if (booted) (deps.unboot ?? unbootSession)(config, sessionId, { projects: [project.name] });
  }
}
