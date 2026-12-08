import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChromePolicyBlockedError, DEFAULT_VIEWPORT, chromePolicyBlockedMessage, type CdpCloseInfo, type CdpTransport } from "./chrome";

/** Only the session's own booted apps: http(s) on a loopback host, any port. The
 * browser runs outside the agent's sandbox, so it must not become a way to reach
 * the wider network or the human's signed-in sites. */
export function isAllowedBrowserUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

export function screenshotSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "screenshot";
}

export interface PageTarget {
  transport: CdpTransport;
  sessionId: string;
  close(): void;
  describeExit?(): string | null;
  policyBlocked?(): boolean;
}

export const MAX_CHROME_CRASHES = 3;

class ChromeStoppedError extends Error {}

const isStopped = (error: unknown) => error instanceof ChromeStoppedError || error instanceof ChromePolicyBlockedError;

export function chromeRestartedMessage(reason: string): string {
  return `Tack's headless Chrome stopped (${reason}) and was restarted; page state was lost, so call browser_navigate again.`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_TEXT = 4000;
const MAX_ELEMENTS = 80;
/** Keep full-page captures within what models accept as one image. */
const MAX_CAPTURE_HEIGHT = 6000;

// Runs in the page. Selectors prefer stable hooks (id, data-testid, name, aria-label)
// and fall back to an nth-of-type path, each verified to match exactly one element.
const SNAPSHOT_SCRIPT = `(() => {
  const unique = (sel) => { try { return document.querySelectorAll(sel).length === 1; } catch { return false; } };
  const esc = (v) => CSS.escape(v);
  const attr = (v) => JSON.stringify(v);
  const selectorFor = (el) => {
    if (el.id && unique('#' + esc(el.id))) return '#' + esc(el.id);
    const tag = el.tagName.toLowerCase();
    for (const name of ['data-testid', 'data-test', 'name', 'aria-label']) {
      const v = el.getAttribute(name);
      if (v && unique(tag + '[' + name + '=' + attr(v) + ']')) return tag + '[' + name + '=' + attr(v) + ']';
    }
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.documentElement; node = node.parentElement) {
      let part = node.tagName.toLowerCase();
      if (node.id && unique('#' + esc(node.id))) { parts.unshift('#' + esc(node.id)); break; }
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.tagName === node.tagName) : [];
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      parts.unshift(part);
    }
    return parts.join(' > ');
  };
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const label = (el) => (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.value || el.getAttribute('title') || el.getAttribute('alt') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
  const els = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [contenteditable=true]')].filter(visible).slice(0, ${MAX_ELEMENTS});
  return {
    url: location.href,
    title: document.title,
    text: (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, ${MAX_TEXT}),
    elements: els.map((el) => ({ selector: selectorFor(el), tag: el.tagName.toLowerCase(), ...(el.getAttribute('type') ? { type: el.getAttribute('type') } : {}), label: label(el) })),
  };
})()`;

/**
 * The browser behind a screenshot agent's tools. `connect` is lazy and injectable:
 * the real one launches Chrome and attaches to its page; tests pass a fake
 * transport. Every main-frame location is re-checked after an action so a click or
 * redirect can't leave the page somewhere `browser_navigate` would have refused.
 */
export class BrowserSession {
  private page: Promise<PageTarget> | null = null;
  private live: PageTarget | null = null;
  private viewport = { ...DEFAULT_VIEWPORT };
  private readonly retired = new WeakSet<PageTarget>();
  private retiring: Promise<void> | null = null;
  private readonly crashes: string[] = [];
  private lostState: string | null = null;
  private blocked: string | null = null;

  constructor(
    private readonly connect: (viewport: { width: number; height: number }) => Promise<PageTarget>,
    private readonly screenshotsDir: string,
    private readonly opts: { logPath?: string; exitGraceMs?: number } = {},
  ) {}

  private async target(): Promise<PageTarget> {
    while (this.retiring) await this.retiring;
    if (this.blocked) throw new ChromePolicyBlockedError(this.blocked);
    if (!this.page) {
      if (this.crashes.length >= MAX_CHROME_CRASHES) throw new Error(this.crashCapMessage());
      const connecting = this.connect({ ...this.viewport }).catch((error) => {
        if (error instanceof ChromePolicyBlockedError) this.blocked = error.message;
        throw error;
      });
      const pending = connecting.then(async (page) => {
        this.live = page;
        page.transport.onClose?.((info) => { void this.retire(page, info); });
        try {
          await page.transport.send("Page.enable", {}, page.sessionId);
          await page.transport.send("Runtime.enable", {}, page.sessionId);
          await page.transport.send("Emulation.setDeviceMetricsOverride", { ...this.viewport, deviceScaleFactor: 1, mobile: false }, page.sessionId);
        } catch (error) {
          if (page.transport.closed) {
            await this.retire(page);
            throw this.stoppedError();
          }
          this.retired.add(page);
          if (this.live === page) this.live = null;
          page.close();
          throw error;
        }
        return page;
      });
      this.page = pending;
      pending.catch(() => { if (this.page === pending) this.page = null; });
    }
    return this.page;
  }

  private crashCapMessage(): string {
    const reasons = this.crashes.map((r, i) => `${i + 1}) ${r}`).join("; ");
    const log = this.opts.logPath ? ` Chrome's log is at ${this.opts.logPath}.` : "";
    return `Tack's headless Chrome stopped ${this.crashes.length} times in this run, so Tack will not relaunch it again: ${reasons}.${log} Stop and report this error verbatim.`;
  }

  private stoppedError(): Error {
    if (this.blocked) return new ChromePolicyBlockedError(this.blocked);
    return new ChromeStoppedError(chromeRestartedMessage(this.lostState ?? "DevTools connection closed"));
  }

  private async describeCrash(page: PageTarget, info?: CdpCloseInfo): Promise<{ blocked: true } | { reason: string }> {
    if (page.describeExit || page.policyBlocked) {
      const deadline = Date.now() + (this.opts.exitGraceMs ?? 500);
      for (;;) {
        if (page.policyBlocked?.()) return { blocked: true };
        const exit = page.describeExit?.();
        if (exit) return { reason: exit };
        if (Date.now() >= deadline) break;
        await sleep(50);
      }
    }
    if (!info) return { reason: "DevTools connection closed" };
    return { reason: `DevTools socket closed (code ${info.code}${info.reason ? `: ${info.reason}` : ""})` };
  }

  private retire(page: PageTarget, info?: CdpCloseInfo): Promise<void> {
    if (this.retired.has(page)) return this.retiring ?? Promise.resolve();
    this.retired.add(page);
    if (this.live === page) { this.live = null; this.page = null; }
    const done = (async () => {
      const outcome = await this.describeCrash(page, info);
      try { page.close(); } catch { /* already gone */ }
      if ("blocked" in outcome) {
        this.blocked = chromePolicyBlockedMessage(this.opts.logPath);
        return;
      }
      this.crashes.push(outcome.reason);
      this.lostState = outcome.reason;
    })();
    const tracked: Promise<void> = done.finally(() => { if (this.retiring === tracked) this.retiring = null; });
    this.retiring = tracked;
    return tracked;
  }

  private async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const page = await this.target();
    try {
      return await page.transport.send(method, params, page.sessionId);
    } catch (error) {
      if (!page.transport.closed && !this.retired.has(page)) throw error;
      await this.retire(page);
      if (this.blocked) throw this.stoppedError();
      await this.target();
      throw this.stoppedError();
    }
  }

  /** Every action but navigate refuses to run on a page that lost its state to a crash. */
  private async ensureIntact(): Promise<void> {
    while (this.retiring) await this.retiring;
    if (this.blocked) throw new ChromePolicyBlockedError(this.blocked);
    if (!this.lostState) return;
    await this.target();
    throw new ChromeStoppedError(chromeRestartedMessage(this.lostState));
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    await this.ensureIntact();
    return this.eval<T>(expression);
  }

  private async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      const detail = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluation failed";
      throw new Error(String(detail).split("\n")[0]);
    }
    return r.result?.value as T;
  }

  private async settle(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { if ((await this.eval<string>("document.readyState")) === "complete") return; }
      catch (error) { if (isStopped(error)) throw error; }
      await sleep(200);
    }
  }

  private async guardLocation(): Promise<string> {
    const href = await this.eval<string>("location.href").catch((error) => { if (isStopped(error)) throw error; return "about:blank"; });
    if (href === "about:blank" || isAllowedBrowserUrl(href)) return href;
    await this.send("Page.navigate", { url: "about:blank" });
    throw new Error(`The page left the local app for ${href}; only localhost, 127.0.0.1 and [::1] are allowed, so the browser was reset to about:blank.`);
  }

  async navigate(url: string): Promise<{ url: string; title: string; browserRestarted?: true; previousCrash?: string }> {
    if (!isAllowedBrowserUrl(url))
      throw new Error(`Refused ${url}: browser_navigate only opens http(s) URLs on localhost, 127.0.0.1 or [::1] (the booted app's url from boot_app).`);
    let result: { url: string; title: string };
    try {
      result = await this.open(url);
    } catch (error) {
      if (!(error instanceof ChromeStoppedError)) throw error;
      result = await this.open(url);
    }
    const previousCrash = this.lostState;
    this.lostState = null;
    return previousCrash ? { ...result, browserRestarted: true, previousCrash } : result;
  }

  private async open(url: string): Promise<{ url: string; title: string }> {
    const r = await this.send("Page.navigate", { url });
    if (r.errorText) throw new Error(`Navigation to ${url} failed: ${r.errorText}. Is the app running? Check boot_app's result and logTail.`);
    await this.settle();
    const href = await this.guardLocation();
    return { url: href, title: await this.eval<string>("document.title") };
  }

  async snapshot(): Promise<{ url: string; title: string; text: string; elements: { selector: string; tag: string; type?: string; label: string }[] }> {
    await this.ensureIntact();
    return this.eval(SNAPSHOT_SCRIPT);
  }

  private async locate(selector: string): Promise<{ x: number; y: number }> {
    const box = await this.eval<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!box) throw new Error(`No element matches ${selector}; call browser_snapshot for current selectors.`);
    return box;
  }

  async click(selector: string): Promise<{ url: string }> {
    await this.ensureIntact();
    const { x, y } = await this.locate(selector);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    await sleep(300);
    await this.settle();
    return { url: await this.guardLocation() };
  }

  /** Replaces the field's current value, like filling a form. */
  async type(selector: string, text: string, submit = false): Promise<{ url: string }> {
    await this.ensureIntact();
    const found = await this.eval<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if ('select' in el && typeof el.select === 'function') el.select();
      else if (el.isContentEditable) document.execCommand('selectAll');
      return true;
    })()`);
    if (!found) throw new Error(`No element matches ${selector}; call browser_snapshot for current selectors.`);
    await this.send("Input.insertText", { text });
    if (submit) {
      const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...key, text: "\r" });
      await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      await sleep(300);
      await this.settle();
    }
    return { url: await this.guardLocation() };
  }

  async waitFor(input: { selector?: string; text?: string; timeoutMs?: number }): Promise<{ found: true; waitedMs: number }> {
    if (!input.selector && !input.text) throw new Error("Give a selector or text to wait for.");
    await this.ensureIntact();
    const check = `(() => ${[
      input.selector ? `!!document.querySelector(${JSON.stringify(input.selector)})` : "",
      input.text ? `(document.body ? document.body.innerText : '').includes(${JSON.stringify(input.text)})` : "",
    ].filter(Boolean).join(" && ")})()`;
    const started = Date.now();
    const timeout = input.timeoutMs ?? 10_000;
    for (;;) {
      if (await this.eval<boolean>(check).catch((error) => { if (isStopped(error)) throw error; return false; })) return { found: true, waitedMs: Date.now() - started };
      if (Date.now() - started >= timeout)
        throw new Error(`Timed out after ${timeout}ms waiting for ${[input.selector && `selector ${input.selector}`, input.text && `text ${JSON.stringify(input.text)}`].filter(Boolean).join(" and ")}.`);
      await sleep(250);
    }
  }

  async setViewport(width: number, height: number): Promise<{ width: number; height: number }> {
    while (this.retiring) await this.retiring;
    if (this.blocked) throw new ChromePolicyBlockedError(this.blocked);
    this.viewport = { width, height };
    if (this.live) {
      try { await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }); }
      catch (error) { if (!(error instanceof ChromeStoppedError)) throw error; }
    }
    return this.viewport;
  }

  async screenshot(input: { name: string; selector?: string; fullPage?: boolean }): Promise<{ path: string; data: string; width: number; height: number; truncated: boolean }> {
    await this.ensureIntact();
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
    if (input.selector) {
      const box = await this.eval<{ x: number; y: number; width: number; height: number } | null>(`(() => {
        const el = document.querySelector(${JSON.stringify(input.selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'nearest' });
        const r = el.getBoundingClientRect();
        return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height };
      })()`);
      if (!box) throw new Error(`No element matches ${input.selector}; call browser_snapshot for current selectors.`);
      if (box.width < 1 || box.height < 1) throw new Error(`${input.selector} has no visible size.`);
      clip = { ...box, scale: 1 };
    } else if (input.fullPage) {
      const metrics = await this.send("Page.getLayoutMetrics");
      const size = metrics.cssContentSize ?? metrics.contentSize ?? this.viewport;
      clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
    }
    const truncated = !!clip && clip.height > MAX_CAPTURE_HEIGHT;
    if (clip && truncated) clip.height = MAX_CAPTURE_HEIGHT;
    const r = await this.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip, captureBeyondViewport: true } : {}) });
    if (typeof r.data !== "string" || !r.data) throw new Error("Chrome returned no screenshot data.");
    mkdirSync(this.screenshotsDir, { recursive: true });
    const path = join(this.screenshotsDir, `${screenshotSlug(input.name)}.png`);
    writeFileSync(path, Buffer.from(r.data, "base64"));
    return { path, data: r.data, width: clip?.width ?? this.viewport.width, height: clip?.height ?? this.viewport.height, truncated };
  }

  close(): void {
    const page = this.page;
    this.page = null;
    this.live = null;
    void page?.then((p) => { this.retired.add(p); p.close(); }, () => {});
  }
}

/** Attaches to Chrome's first page (or a new one) over the browser-level socket with
 * a flattened session, so one WebSocket carries every command. */
export async function attachToPage(transport: CdpTransport): Promise<string> {
  const { targetInfos } = await transport.send("Target.getTargets") as { targetInfos: { targetId: string; type: string }[] };
  const targetId = targetInfos.find((t) => t.type === "page")?.targetId
    ?? (await transport.send("Target.createTarget", { url: "about:blank" })).targetId;
  const { sessionId } = await transport.send("Target.attachToTarget", { targetId, flatten: true });
  return sessionId as string;
}
