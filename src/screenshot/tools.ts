import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { TackConfig } from "../config/schema";
import { agentScreenshotsDir } from "../artifacts/store";
import { MAX_SCREENSHOTS, attachScreenshot } from "./attach";
import { bootForAgent, type BootDeps } from "./boot";
import { BrowserSession, attachToPage, type PageTarget } from "./browser";
import { ChromePolicyBlockedError, DEFAULT_VIEWPORT, chromePolicyBlockedMessage, connectCdp, describeChromeExit, launchChrome, resolveChromePath } from "./chrome";

export const SCREENSHOT_TOOLS = [
  "boot_app", "browser_navigate", "browser_snapshot", "browser_click", "browser_type",
  "browser_wait_for", "browser_eval", "browser_set_viewport", "browser_screenshot", "attach_screenshot",
] as const;

export interface ScreenshotToolDeps {
  loadConfig: () => Promise<TackConfig>;
  /** Replaces launching Chrome (tests use a fake CDP transport). */
  connectPage?: (config: TackConfig, opts: { viewport: typeof DEFAULT_VIEWPORT; logPath: string }) => Promise<PageTarget>;
  boot?: BootDeps;
}

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/** Launches this agent's Chrome and attaches to its page. The returned `close` is
 * synchronous so the server's exit path can always reap the browser. */
async function launchPage(config: TackConfig, opts: { viewport: typeof DEFAULT_VIEWPORT; logPath: string }): Promise<PageTarget> {
  const chrome = await launchChrome(resolveChromePath(config), opts);
  try {
    const transport = await connectCdp(chrome.wsUrl);
    const sessionId = await attachToPage(transport);
    return {
      transport, sessionId,
      close: () => { transport.close(); chrome.kill(); },
      describeExit: () => describeChromeExit(chrome),
      policyBlocked: () => chrome.policyBlocked(),
    };
  } catch (error) {
    const blocked = chrome.policyBlocked();
    chrome.kill();
    throw blocked ? new ChromePolicyBlockedError(chromePolicyBlockedMessage(opts.logPath)) : error;
  }
}

/**
 * Registers the screenshot agent's privileged tools on its coordination server.
 * Booting and the browser run here, in Tack's process, so the agent's sandbox is
 * never widened. Returns the cleanup the server runs when its transport closes.
 */
export function registerScreenshotTools(server: McpServer, sessionId: string, agentId: string, deps: ScreenshotToolDeps): () => void {
  let pageClose: (() => void) | null = null;
  const screenshotsDir = agentScreenshotsDir(sessionId, agentId);
  const logPath = join(dirname(screenshotsDir), "chrome.log");
  const browser = new BrowserSession(async (viewport) => {
    const config = await deps.loadConfig();
    const page = await (deps.connectPage ?? launchPage)(config, { viewport, logPath });
    pageClose = page.close;
    return page;
  }, screenshotsDir, { logPath });

  server.registerTool("boot_app", {
    description:
      "Boot the PR's app (and optionally other session projects it needs) through Tack, then wait up to ~3 minutes " +
      "for each status probe. Tack takes over servers running in other sessions and restarts them there afterwards. Returns per project { status: ready | started | unhealthy | failed | locked | skipped, url, error?, logTail? }. " +
      "Open the returned url with browser_navigate. On failure, stop and report the error and logTail verbatim. " +
      "It does not restart the browser; Tack relaunches Chrome itself.",
    inputSchema: { projects: z.array(z.string()).optional().describe("Other session projects to boot from their existing session worktree, e.g. an API the frontend calls") },
  }, async ({ projects }) => json(await bootForAgent(await deps.loadConfig(), sessionId, agentId, projects ?? [], deps.boot)));

  server.registerTool("browser_navigate", {
    description:
      "Open a URL in Tack's headless Chrome. Only http(s) on localhost, 127.0.0.1 or [::1] is allowed. " +
      "If Chrome stopped, Tack relaunches it and retries once; the result then has browserRestarted: true and previousCrash. " +
      "boot_app never restarts the browser. If the browser keeps failing, stop and report the error verbatim, including the chrome.log path.",
    inputSchema: { url: z.string() },
  }, async ({ url }) => json(await browser.navigate(url)));

  server.registerTool("browser_snapshot", {
    description: "The current page's url, title, visible text (truncated) and interactive elements, each with a CSS selector for browser_click / browser_type.",
    inputSchema: {},
  }, async () => json(await browser.snapshot()));

  server.registerTool("browser_click", {
    description: "Click the element matching a CSS selector (from browser_snapshot).",
    inputSchema: { selector: z.string() },
  }, async ({ selector }) => json(await browser.click(selector)));

  server.registerTool("browser_type", {
    description: "Replace the value of the field matching a CSS selector with text; submit: true presses Enter afterwards. Never type credentials.",
    inputSchema: { selector: z.string(), text: z.string(), submit: z.boolean().optional() },
  }, async ({ selector, text, submit }) => json(await browser.type(selector, text, submit)));

  server.registerTool("browser_wait_for", {
    description: "Wait until an element matching selector exists and/or text appears on the page (default timeout 10s).",
    inputSchema: { selector: z.string().optional(), text: z.string().optional(), timeoutMs: z.number().int().positive().max(120_000).optional() },
  }, async (input) => json(await browser.waitFor(input)));

  server.registerTool("browser_eval", {
    description: "Evaluate a JavaScript expression in the page and return its JSON value. For setup only (e.g. dismissing a banner or setting local state), never to fake what the app shows.",
    inputSchema: { expression: z.string() },
  }, async ({ expression }) => json({ value: (await browser.evaluate(expression)) ?? null }));

  server.registerTool("browser_set_viewport", {
    description: "Resize the page viewport (default 1280x800).",
    inputSchema: { width: z.number().int().min(200).max(3840), height: z.number().int().min(200).max(4000) },
  }, async ({ width, height }) => json(await browser.setViewport(width, height)));

  server.registerTool("browser_screenshot", {
    description:
      "Capture the viewport (default), one element (selector) or the whole page (fullPage) as a PNG named after `name`. " +
      "Returns the file path and the image itself: look at it before attaching.",
    inputSchema: { name: z.string().min(1).describe("Short descriptive name, e.g. 'settings page'"), selector: z.string().optional(), fullPage: z.boolean().optional() },
  }, async (input) => {
    const shot = await browser.screenshot(input);
    return {
      content: [
        { type: "text" as const, text: JSON.stringify({ path: shot.path, width: shot.width, height: shot.height, ...(shot.truncated ? { note: "The page was taller than the capture limit; only its top part was captured." } : {}) }, null, 2) },
        { type: "image" as const, data: shot.data, mimeType: "image/png" },
      ],
    };
  });

  server.registerTool("attach_screenshot", {
    description:
      `Attach a browser_screenshot PNG (its returned path) with a one-sentence caption of what it shows. At most ${MAX_SCREENSHOTS} per run. ` +
      "Tack links it to the session and, after you finish, uploads it to the PR description.",
    inputSchema: { path: z.string(), caption: z.string().min(1) },
  }, async ({ path, caption }) => json(attachScreenshot({ sessionId, agentId, path, caption, config: await deps.loadConfig() })));

  return () => {
    browser.close();
    try { pageClose?.(); } catch { /* already gone */ }
    pageClose = null;
  };
}
