import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TackConfig } from "../src/config/schema";
import {
  createAgent, createSession, deleteBootLink, deleteSession, listBootLinks, putBootLink, setAgentWorktree, setSessionScreenshotsRequested,
} from "../src/db";
import { screenshotArtifactPath, writeBootPlan } from "../src/artifacts/store";
import { captureScreenshot, MAC_BROWSERS, resolveBrowser, type BrowserRun, type CaptureDeps } from "../src/screenshot/capture";
import { createSupervisorServer } from "../src/mcp/supervisor-server";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const sessions: string[] = [];
afterEach(() => {
  for (const id of sessions.splice(0)) {
    for (const row of listBootLinks(id)) deleteBootLink(row.lock);
    deleteSession(id);
  }
});

const config = {
  projects: [
    { name: "web", path: "/unused/web", description: "web", frontend: true },
    { name: "api", path: "/unused/api", description: "api" },
  ],
  personas: [],
  screenshotBrowser: "/fake/chrome",
} as unknown as TackConfig;

function fixture(project = "web", opts: { worktree?: boolean; kind?: "review" | "pr_fix" } = {}) {
  const session = createSession({});
  sessions.push(session.id);
  const agent = createAgent({ sessionId: session.id, projectName: project, kind: opts.kind ?? null });
  if (opts.worktree !== false) setAgentWorktree(agent.id, "/unused/worktree", "work");
  return { sessionId: session.id, agentId: agent.id };
}

function bootRow(sessionId: string, agentId: string, url = "http://localhost:4100") {
  putBootLink({
    lock: `test-${sessionId}`, session_id: sessionId, agent_id: agentId, project_name: "web", worktree_path: "/unused/worktree",
    pid: null, worker_pids: null, plan_path: writeBootPlan(sessionId, "web", JSON.stringify({ up: [], down: [], url })),
    log_path: "/logs/boot-web.log", status: "running", error: null, started_at: null, updated_at: null,
  });
}

const writesPng: BrowserRun = async (cmd) => {
  const out = cmd.find((arg) => arg.startsWith("--screenshot="))!.slice("--screenshot=".length);
  writeFileSync(out, PNG);
  return { code: 0, stderr: "", timedOut: false };
};

function deps(overrides: Partial<CaptureDeps> = {}): CaptureDeps {
  return {
    run: mock(writesPng),
    fetch: mock(async () => new Response("ok")),
    boot: mock(() => { throw new Error("boot should not be called"); }),
    unboot: mock(() => []),
    sleep: async () => {},
    ...overrides,
  };
}

describe("browser resolution", () => {
  test("configured screenshotBrowser wins over everything", () => {
    expect(resolveBrowser({ screenshotBrowser: "/opt/chrome" }, { existsSync: () => true, which: () => "/usr/bin/chromium" })).toBe("/opt/chrome");
  });

  test("macOS app bundles are tried in order before PATH binaries", () => {
    const present = new Set([MAC_BROWSERS[1]!, MAC_BROWSERS[3]!]);
    expect(resolveBrowser({}, { existsSync: (p) => present.has(p), which: () => "/usr/bin/chromium" })).toBe(MAC_BROWSERS[1]!);
  });

  test("falls back to google-chrome, chromium, chromium-browser on PATH in that order", () => {
    const which = (bin: string) => (bin === "chromium" || bin === "chromium-browser" ? `/usr/bin/${bin}` : null);
    expect(resolveBrowser({}, { existsSync: () => false, which })).toBe("/usr/bin/chromium");
  });

  test("no browser tells the human to set screenshotBrowser via config edit or ops", () => {
    expect(() => resolveBrowser({}, { existsSync: () => false, which: () => null })).toThrow("tack config edit");
  });
});

describe("capture_screenshot refusals", () => {
  test("an agent from another session", async () => {
    const { agentId } = fixture();
    const other = createSession({}); sessions.push(other.id);
    await expect(captureScreenshot(config, other.id, { agentId }, deps())).rejects.toThrow("isn't part of this session");
  });

  for (const kind of ["review", "pr_fix"] as const) {
    test(`a ${kind} agent`, async () => {
      const { sessionId, agentId } = fixture("web", { kind });
      await expect(captureScreenshot(config, sessionId, { agentId }, deps())).rejects.toThrow(`is a ${kind} agent`);
    });
  }

  test("a project that isn't frontend: true", async () => {
    const { sessionId, agentId } = fixture("api");
    await expect(captureScreenshot(config, sessionId, { agentId }, deps())).rejects.toThrow("isn't a frontend project");
  });

  test("an agent without a worktree", async () => {
    const { sessionId, agentId } = fixture("web", { worktree: false });
    await expect(captureScreenshot(config, sessionId, { agentId }, deps())).rejects.toThrow("no worktree");
  });

  test("a session where the human answered no on the plan form", async () => {
    const { sessionId, agentId } = fixture();
    setSessionScreenshotsRequested(sessionId, false);
    await expect(captureScreenshot(config, sessionId, { agentId }, deps())).rejects.toThrow("declined screenshots");
  });

  test("a name outside [a-z0-9-]", async () => {
    const { sessionId, agentId } = fixture();
    await expect(captureScreenshot(config, sessionId, { agentId, name: "../x" }, deps())).rejects.toThrow("Invalid screenshot name");
  });
});

describe("capture_screenshot booting", () => {
  test("an already-running boot for this agent is reused and left running", async () => {
    const { sessionId, agentId } = fixture();
    bootRow(sessionId, agentId);
    const d = deps();
    const result = await captureScreenshot(config, sessionId, { agentId, path: "/settings", name: "settings", width: 800, height: 600 }, d);
    expect(d.boot).not.toHaveBeenCalled();
    expect(d.unboot).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, name: "settings", url: "http://localhost:4100/settings", data: PNG.toString("base64") });
    expect(result.path).toBe(screenshotArtifactPath(sessionId, agentId, "settings"));
    expect(readFileSync(result.path)).toEqual(PNG);
    const cmd = (d.run as ReturnType<typeof mock>).mock.calls[0]![0] as string[];
    expect(cmd[0]).toBe("/fake/chrome");
    expect(cmd).toContain("--headless=new");
    expect(cmd).toContain("--window-size=800,600");
    expect(cmd).toContain("--virtual-time-budget=5000");
    expect(cmd.at(-1)).toBe("http://localhost:4100/settings");
    const profile = cmd.find((a) => a.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
    expect(existsSync(profile)).toBe(false);
  });

  test("boots the agent's worktree when nothing runs, then unboots only what it booted", async () => {
    const { sessionId, agentId } = fixture();
    const boot = mock((_c: TackConfig, sid: string, opts: { projects?: string[]; agents?: Record<string, string> }) => {
      expect(opts).toEqual({ projects: ["web"], agents: { web: agentId } });
      bootRow(sid, agentId);
      return [{ project: "web", status: "booted" as const }];
    });
    const d = deps({ boot: boot as unknown as CaptureDeps["boot"] });
    await captureScreenshot(config, sessionId, { agentId }, d);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(d.unboot).toHaveBeenCalledWith(config, sessionId, { projects: ["web"] });
  });

  test("still unboots when the browser fails after booting", async () => {
    const { sessionId, agentId } = fixture();
    const d = deps({
      boot: (() => { bootRow(sessionId, agentId); return [{ project: "web", status: "booted" }]; }) as unknown as CaptureDeps["boot"],
      run: async () => ({ code: 1, stderr: "crashed\n", timedOut: false }),
    });
    await expect(captureScreenshot(config, sessionId, { agentId }, d)).rejects.toThrow("wrote no screenshot (exit 1: crashed)");
    expect(d.unboot).toHaveBeenCalledTimes(1);
  });

  test("a locked boot names the holding session", async () => {
    const { sessionId, agentId } = fixture();
    const d = deps({ boot: (() => [{ project: "web", status: "locked", holder: "ses_other" }]) as unknown as CaptureDeps["boot"] });
    await expect(captureScreenshot(config, sessionId, { agentId }, d)).rejects.toThrow("held by session ses_other");
    expect(d.unboot).not.toHaveBeenCalled();
  });

  test("a failed boot surfaces its error", async () => {
    const { sessionId, agentId } = fixture();
    const d = deps({ boot: (() => [{ project: "web", status: "failed", error: "yarn exploded" }]) as unknown as CaptureDeps["boot"] });
    await expect(captureScreenshot(config, sessionId, { agentId }, d)).rejects.toThrow("yarn exploded");
  });

  test("polls until the app answers, and times out naming the url and boot log", async () => {
    const { sessionId, agentId } = fixture();
    bootRow(sessionId, agentId);
    let calls = 0;
    const flaky = mock(async () => { if (++calls < 3) throw new Error("ECONNREFUSED"); return new Response("ok"); });
    await captureScreenshot(config, sessionId, { agentId }, deps({ fetch: flaky }));
    expect(flaky).toHaveBeenCalledTimes(3);

    let clock = 0;
    const down = deps({ fetch: async () => { throw new Error("ECONNREFUSED"); }, now: () => clock, sleep: async (ms) => { clock += ms; } });
    await expect(captureScreenshot(config, sessionId, { agentId, waitSeconds: 3 }, down))
      .rejects.toThrow("http://localhost:4100 didn't respond within 3s. Boot log: /logs/boot-web.log");
    expect(down.run).not.toHaveBeenCalled();
  });
});

test("the capture_screenshot tool returns the PNG as image content plus a JSON summary", async () => {
  const { sessionId, agentId } = fixture();
  bootRow(sessionId, agentId);
  const register = spyOn(McpServer.prototype, "registerTool");
  try {
    createSupervisorServer(sessionId, config, "/nonexistent/config.ts", { capture: deps() });
    const handler = register.mock.calls.find(([name]) => name === "capture_screenshot")![2] as unknown as (input: unknown) => Promise<{ content: Array<Record<string, string>> }>;
    const result = await handler({ agentId, name: "home" });
    expect(result.content[0]).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
    expect(JSON.parse(result.content[1]!.text!)).toEqual({ ok: true, name: "home", path: screenshotArtifactPath(sessionId, agentId, "home"), url: "http://localhost:4100" });
  } finally {
    register.mockRestore();
  }
});
