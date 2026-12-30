import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { TackConfig } from "../src/config/schema";
import { ConfigSchema } from "../src/config/schema";
import { CHROME_PATH_DEPRECATION, loadConfig } from "../src/config/load";
import {
  createAgent, createSession, deleteSession, getAgent, getDb, getSessionPr, listSessionDocuments, listSessionPrs,
  setAgentActivity, setAgentStatus, setAgentWorktree, upsertSessionPr, acquirePrimaryLock, type AgentRow,
} from "../src/db";
import * as store from "../src/artifacts/store";
import { agentScreenshotsDir, readArtifact } from "../src/artifacts/store";
import { createCoordinationServer } from "../src/mcp/coordination-server";
import { SCREENSHOT_TOOLS } from "../src/screenshot/tools";
import { isAllowedBrowserUrl, screenshotSlug, screenshotUrlGuardDecision } from "../src/screenshot/url";
import { MAX_SCREENSHOTS, attachScreenshot, readScreenshotManifest, readScreenshotPublish, screenshotOutput, recordCheck, readChecks, writeFrontend } from "../src/screenshot/attach";
import { ensureScreenshotBranch, finishScreenshots, publishScreenshots, screenshotBranch, SCREENSHOTS_END, SCREENSHOTS_START, upsertScreenshotSection } from "../src/screenshot/publish";
import {
  SCREENSHOT_KICKOFF, bringClientsToScreenshot, returnClientsToSupervisor, runScreenshotSession, screenshotModel, screenshotRunOptions,
} from "../src/screenshot/session";
import * as screenshotBoot from "../src/screenshot/boot";
import * as restoreRunner from "../src/screenshot/restore-runner";
import * as bootModule from "../src/boot";
import * as detached from "../src/agent/detached";
import { stopAgent } from "../src/session/lifecycle";
import { resolveBootTarget } from "../src/boot/resolve";
import { startScreenshot, stopScreenshot } from "../src/session/screenshot";
import * as shotSession from "../src/screenshot/session";
import { screenshotLiveState } from "../src/screenshot/session";
import { createSupervisorServer } from "../src/mcp/supervisor-server";
import { approveSessionPlan } from "../src/db";
import { tmuxSessionClients, tmuxSwitchClient } from "../src/session/tmux";
import { prepareContinuation } from "../src/agent/continue";
import { runAgent } from "../src/agent/execute";
import { selectAgentsToRevive } from "../src/session/restart";
import { buildScreenshotSessionContext } from "../src/context/build";
import { agentLabel, dashboardLaunchCommand, screenshotAttachable } from "../src/cli/dashboard";
import { ClaudeRuntime, supportsChromeFlag } from "../src/runtimes/claude";
import type { Model } from "../src/config/schema";
import { createRoleAgent, roleFields, type TestRole } from "./agent-roles";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const JPEG = Buffer.from("ffd8ffe000104a464946000101", "hex");
const sessions: string[] = [];
afterEach(() => { for (const id of sessions.splice(0)) deleteSession(id); });

function fixture(opts: { state?: string; kind?: TestRole } = {}) {
  const session = createSession({ title: "shots" });
  sessions.push(session.id);
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/acme/web/pull/12", projectName: "web", number: 12, state: opts.state ?? "open", headBranch: "feature" });
  const pr = listSessionPrs(session.id)[0]!;
  const role = "kind" in opts ? opts.kind ?? null : "screenshot";
  const agent = createRoleAgent({ sessionId: session.id, projectName: "web", ...(role ? { sessionPrId: pr.id } : {}), model: "m" }, role);
  return { session, pr, agent };
}

const CLAUDE = { key: "m", provider: "anthropic", name: "M", version: "1", runtime: "claude", id: "m" };
const CODEX = { key: "gpt", provider: "openai", name: "G", version: "1", runtime: "codex", id: "gpt" };

test("screenshot refuses a primary held by another agent", () => {
  const { session } = fixture({ kind: null });
  expect(acquirePrimaryLock(session.id, "web", "holding-agent", process.pid).ok).toBe(true);
  expect(() => startScreenshot(config(), session.id, { pr: 12, prompt: "x" }, { checkModel: () => ({ ok: true }) }))
    .toThrow("holding-agent");
});

function config(boot = true, over: { models?: object[]; agent?: string[] } = {}): TackConfig {
  return {
    projects: [{ name: "web", path: "/repo/web", description: "", frontend: true, ...(boot ? { boot: { run: "bun dev", url: "http://localhost:3000" } } : {}) }],
    models: over.models ?? [CLAUDE],
    roles: { supervisor: ["m"], agent: over.agent ?? ["m"], summary: ["m"], readme: ["m"] },
    personas: ["builder", "monitor", "fixer"].map(name => ({ name, description: name, model: over.agent ?? ["m"], runtime: over.agent?.[0] === "gpt" ? "codex" : "claude", permissions: { access: "read", canOpenPr: false, network: "none" } })), bootRecipes: {}, readAllowlist: [], connections: [], runtimes: {},
  } as unknown as TackConfig;
}

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "tack-shot-src-"));
}

describe("localhost URL guard", () => {
  test("only http(s) on loopback hosts, any port", () => {
    for (const url of ["http://localhost:3000/settings", "https://localhost", "http://127.0.0.1:5173/#/a", "http://[::1]:8080/"])
      expect(isAllowedBrowserUrl(url)).toBe(true);
    for (const url of ["https://example.com", "http://localhost.evil.com", "http://localhost@evil.com", "http://user:pw@localhost:3000",
      "file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "ws://localhost:3000", "http://10.0.0.1", "http://0.0.0.0:3000", "not a url"])
      expect(isAllowedBrowserUrl(url)).toBe(false);
  });

  const hook = (tool_name: string, tool_input: unknown) => screenshotUrlGuardDecision(JSON.stringify({ tool_name, tool_input }));

  test("navigation to localhost is explicitly allowed", () => {
    for (const input of [{ url: "http://localhost:3000" }, { url: "back" }, {}])
      expect(hook("mcp__claude-in-chrome__navigate", input)?.permissionDecision).toBe("allow");
  });

  test("any other URL on a navigation tool is denied with a reason", () => {
    for (const [tool, input] of [
      ["mcp__claude-in-chrome__navigate", { url: "https://mail.google.com" }],
      ["mcp__claude-in-chrome__navigate", { url: "example.com" }],
      ["mcp__claude-in-chrome__navigate", { url: "javascript:alert(1)" }],
      ["mcp__claude-in-chrome__navigate", { url: "file:///etc/passwd" }],
      ["mcp__claude-in-chrome__tabs_create_mcp", { url: "https://evil.example" }],
      ["mcp__claude-in-chrome__tabs_create_mcp", { options: { initialUrl: "http://10.0.0.1" } }],
    ] as const) {
      const decision = hook(tool, input);
      expect(decision?.permissionDecision).toBe("deny");
      expect(decision?.permissionDecisionReason).toContain("localhost, 127.0.0.1 or [::1]");
    }
  });

  test("unreadable hook input is denied and other tools are not judged", () => {
    expect(screenshotUrlGuardDecision("not json")?.permissionDecision).toBe("deny");
    expect(hook("mcp__claude-in-chrome__read_page", { url: "https://example.com" })).toBeNull();
  });

  test("caption slugs are safe file names", () => {
    expect(screenshotSlug("Settings Page — dark mode!")).toBe("settings-page-dark-mode");
    expect(screenshotSlug("../../etc")).toBe("etc");
    expect(screenshotSlug("***")).toBe("screenshot");
  });
});

describe("attended screenshot spec", () => {
  const model = CLAUDE as unknown as Model;
  const opts = () => screenshotRunOptions({ sessionId: "ses_s", agentId: "agt_s", cwd: "/wt", model, bin: "claude", contextFile: "/ctx.md", sessionRef: "uuid-1" });
  const spec = () => new ClaudeRuntime().interactiveCommand(opts());
  const settings = () => { const { args } = spec(); return JSON.parse(args[args.indexOf("--settings") + 1]!); };
  type Hook = { matcher: string; hooks: { command: string }[] };

  test("connects Claude in Chrome, runs in the PR worktree context and seeds a kickoff turn", () => {
    const { args } = spec();
    expect(args).toContain("--chrome");
    expect(args).not.toContain("--no-chrome");
    expect(settings().permissions.deny).not.toContain("mcp__claude-in-chrome");
    expect(settings().permissions.deny).not.toContain("mcp__Claude_Browser");
    expect(args[args.indexOf("--disallowedTools") + 1]).not.toContain("mcp__claude-in-chrome");
    expect(args[args.indexOf("--disallowedTools") + 1]).not.toContain("mcp__Claude_Browser");
    expect(args.slice(args.indexOf("--append-system-prompt-file"), args.indexOf("--append-system-prompt-file") + 2)).toEqual(["--append-system-prompt-file", "/ctx.md"]);
    expect(args.at(-1)).toBe(SCREENSHOT_KICKOFF);
    expect(args.slice(args.indexOf("--session-id"), args.indexOf("--session-id") + 2)).toEqual(["--session-id", "uuid-1"]);
  });

  test("is read-only and shell-less", () => {
    const { args } = spec();
    const deny = settings().permissions.deny as string[];
    for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"]) expect(deny).toContain(tool);
    expect(args[args.indexOf("--disallowedTools") + 1]!.split(",")).toContain("Bash");
  });

  test("keeps Claude in Chrome reachable: no mcp__claude-in-chrome deny and still --chrome", () => {
    const { args } = spec();
    expect(settings().permissions.deny).not.toContain("mcp__claude-in-chrome");
    expect(args).toContain("--chrome");
  });

  test("mounts only Tack's tack server and auto-allows all its tools", () => {
    const { args } = spec();
    const mcp = JSON.parse(args[args.indexOf("--mcp-config") + 1]!).mcpServers;
    expect(Object.keys(mcp)).toEqual(["tack"]);
    expect(mcp.tack.args.slice(-3)).toEqual(["__mcp", "ses_s", "agt_s"]);
    const s = settings();
    expect(s.permissions.allow).toEqual(["mcp__tack"]);
    expect(s.permissions.ask).toEqual(["mcp__tack__finish_verification", "mcp__tack__finish_screenshots"]);
    const hooks = s.hooks.PreToolUse as Hook[];
    const allow = hooks.find((h) => h.hooks[0]!.command.includes('"permissionDecision":"allow"'))!;
    for (const tool of ["boot_app", "attach_screenshot", "record_check"])
      expect(new RegExp(allow.matcher).test(`mcp__tack__${tool}`)).toBe(true);
    expect(hooks.some((h) => h.hooks.some((x) => x.command.includes("__screenshot-approve")))).toBe(false);
  });

  test("never pre-allows Claude in Chrome tools and guards its navigation with the localhost hook", () => {
    const { args } = spec();
    const s = settings();
    expect(JSON.stringify(s.permissions)).not.toContain("claude-in-chrome");
    expect(args.filter((_, i) => args[i - 1] === "--allowedTools")).toEqual(["mcp__tack"]);
    const guard = (s.hooks.PreToolUse as Hook[]).find((h) => h.hooks[0]!.command.includes("__screenshot-url-guard"))!;
    const matcher = new RegExp(`^(?:${guard.matcher})$`);
    expect(matcher.test("mcp__claude-in-chrome__navigate")).toBe(true);
    expect(matcher.test("mcp__claude-in-chrome__tabs_create_mcp")).toBe(true);
    expect(matcher.test("mcp__claude-in-chrome__computer")).toBe(false);
  });

  test("the chrome flag probe reads claude --help", () => {
    const help = (stdout: string, status = 0) => (() => ({ status, stdout })) as any;
    expect(supportsChromeFlag("claude", help("  --chrome    Enable Claude in Chrome integration\n  --no-chrome  Disable"))).toBe(true);
    expect(supportsChromeFlag("claude", help("  --chrome-native-host\n  --no-chrome"))).toBe(false);
    expect(supportsChromeFlag("claude", help("", 1))).toBeNull();
  });
});

describe("screenshot model", () => {
  test("explicit model precedes verifier, then builder and configured claude models", () => {
    const c = config(true, { models: [CODEX, CLAUDE] });
    c.models.push({ ...CLAUDE, key: "other", id: "other" });
    c.personas.push({ ...c.personas[0]!, name: "verifier", model: ["other"] });
    expect(screenshotModel(c).key).toBe("other");
    expect(screenshotModel(c, "m").key).toBe("m");
    expect(screenshotModel(config()).key).toBe("m");
    expect(screenshotModel(config(true, { models: [CODEX, CLAUDE], agent: ["gpt"] })).key).toBe("m");
  });

  test("refuses codex and grok models, explicit or by default", () => {
    expect(() => screenshotModel(config(true, { models: [CLAUDE, CODEX] }), "gpt")).toThrow("only Claude Code offers; gpt runs on codex");
    expect(() => screenshotModel(config(true, { models: [CODEX], agent: ["gpt"] }))).toThrow("no claude model is configured");
    const { session, agent } = fixture();
    setAgentStatus(agent.id, "done");
    expect(() => startScreenshot(config(true, { models: [CLAUDE, CODEX] }), session.id, { pr: 12, prompt: "x", model: "gpt" }, { checkModel: () => ({ ok: true }), launch: () => true }))
      .toThrow("Pick a claude model");
  });
});

describe("attach_screenshot", () => {
  test("copies a PNG or JPEG from outside the agent dir under a caption slug", () => {
    const { session, agent } = fixture();
    const dir = scratch();
    writeFileSync(join(dir, "capture-1.png"), PNG);
    writeFileSync(join(dir, "capture-2"), JPEG);
    const png = attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "capture-1.png"), caption: "Settings page" });
    const jpg = attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "capture-2"), caption: "Dark mode" });
    const shots = agentScreenshotsDir(session.id, agent.id);
    expect(png.file).toBe(join(shots, "settings-page.png"));
    expect(jpg.file).toBe(join(shots, "dark-mode.jpg"));
    expect(readFileSync(jpg.file).equals(JPEG)).toBe(true);
    const docs = listSessionDocuments(session.id);
    expect(docs.map((d) => d.mime).sort()).toEqual(["image/jpeg", "image/png"]);
    expect(docs.every((d) => d.added_by === "agent" && d.kind === "file")).toBe(true);
  });

  test("refuses relative paths, non-images, symlinks and files over 10 MB", () => {
    const { session, agent } = fixture();
    const dir = scratch();
    const attach = (path: string) => attachScreenshot({ sessionId: session.id, agentId: agent.id, path, caption: "x" });
    writeFileSync(join(dir, "notes.png"), "not an image");
    writeFileSync(join(dir, "real.png"), PNG);
    symlinkSync(join(dir, "real.png"), join(dir, "link.png"));
    writeFileSync(join(dir, "huge.png"), Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]));
    expect(() => attach("real.png")).toThrow("absolute path");
    expect(() => attach(join(dir, "missing.png"))).toThrow("No such file");
    expect(() => attach(join(dir, "notes.png"))).toThrow("not a PNG or JPEG");
    expect(() => attach(join(dir, "link.png"))).toThrow("symlink");
    expect(() => attach(dir)).toThrow("isn't a regular file");
    expect(() => attach(join(dir, "huge.png"))).toThrow("at most 10 MB");
    expect(readScreenshotManifest(session.id, agent.id)).toEqual([]);
  });

  test("re-attaching the same path replaces its entry, and a sixth screenshot is refused", () => {
    const { session, agent } = fixture();
    const dir = scratch();
    for (let i = 0; i < MAX_SCREENSHOTS; i++) {
      writeFileSync(join(dir, `s${i}.png`), PNG);
      expect(attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, `s${i}.png`), caption: `Shot ${i}` }).attached).toBe(i + 1);
    }
    writeFileSync(join(dir, "extra.png"), PNG);
    expect(() => attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "extra.png"), caption: "x" })).toThrow(`Already attached ${MAX_SCREENSHOTS}`);
    writeFileSync(join(dir, "s0.png"), JPEG);
    const replaced = attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "s0.png"), caption: "Renamed" });
    expect(replaced.attached).toBe(MAX_SCREENSHOTS);
    const manifest = readScreenshotManifest(session.id, agent.id);
    expect(manifest[0]).toMatchObject({ path: join(dir, "s0.png"), caption: "Renamed", file: join(agentScreenshotsDir(session.id, agent.id), "renamed.jpg") });
    expect(existsSync(join(agentScreenshotsDir(session.id, agent.id), "shot-0.png"))).toBe(false);
    const docs = listSessionDocuments(session.id);
    expect(docs).toHaveLength(MAX_SCREENSHOTS);
    expect(docs.find((d) => d.id === manifest[0]!.docId)?.title).toBe("Renamed");
    expect(screenshotOutput(session.id, agent.id).screenshots[0]).toEqual({ docId: manifest[0]!.docId, path: join(dir, "s0.png"), caption: "Renamed" });
    expect(screenshotOutput(session.id, agent.id)).not.toHaveProperty("screenshotPublish");
  });

  test("re-attaching with the same caption refreshes the stored copy that gets uploaded", () => {
    const { session, agent } = fixture();
    const dir = scratch();
    writeFileSync(join(dir, "a.png"), PNG);
    attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "a.png"), caption: "Home" });
    writeFileSync(join(dir, "a.png"), Buffer.concat([PNG, Buffer.from("v2")]));
    const again = attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "a.png"), caption: "Home" });
    const doc = listSessionDocuments(session.id).find((d) => d.id === again.docId)!;
    expect(readFileSync(doc.local_ref!).toString()).toEndWith("v2");
    expect(listSessionDocuments(session.id)).toHaveLength(1);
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
    const path = `pr-12/${agent.id}-home-page.png`;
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
      frontend: undefined, checks: [], checkSummary: { pass: 0, fail: 0, blocked: 0 },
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
    const worker = { id: "w", project_name: "web", worktree_path: "/w", ...roleFields(null) } as AgentRow;
    const shot = { ...worker, id: "s", worktree_path: "/s", ...roleFields("screenshot") } as AgentRow;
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

describe("finish_screenshots", () => {
  function publishingGh() {
    return fakeGh((args) => {
      if (args[1] === "repos/acme/web/pulls/12" && args.length === 2) return JSON.stringify({ body: "Desc", base: { ref: "main" } });
      if (args[1]?.startsWith("repos/acme/web/contents/")) return new Error("gh: Not Found (HTTP 404)");
      if (args.includes("PUT")) return JSON.stringify({ commit: { sha: "c0ffee" } });
      return JSON.stringify({ object: { sha: "base1" } });
    });
  }

  test("publishes through gh once; calling it again returns the recorded outcome", async () => {
    const { session, agent } = fixture();
    const dir = scratch();
    writeFileSync(join(dir, "a.jpg"), JPEG);
    attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "a.jpg"), caption: "Home" });
    const { gh, calls } = publishingGh();
    const first = await finishScreenshots(config(), agent.id, { gh });
    expect(first.status).toBe("published");
    expect(calls.find((c) => c.includes("PUT"))![3]).toBe(`repos/acme/web/contents/pr-12/${agent.id}-home.jpg`);
    const count = calls.length;
    expect(await finishScreenshots(config(), agent.id, { gh })).toEqual(first);
    expect(calls).toHaveLength(count);
  });

  test("the MCP tool publishes and tells the model to let the human exit", async () => {
    const { session, agent } = fixture();
    const dir = scratch();
    writeFileSync(join(dir, "a.png"), PNG);
    const { gh } = publishingGh();
    const { server, cleanup } = createCoordinationServer(session.id, agent.id, { screenshot: { loadConfig: async () => config(), gh } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const unboot = spyOn(screenshotBoot, "unbootForAgent").mockReturnValue([]);
    try {
      await client.callTool({ name: "attach_screenshot", arguments: { path: join(dir, "a.png"), caption: "Home" } });
      const result = await client.callTool({ name: "finish_screenshots", arguments: {} });
      const body = JSON.parse((result.content as { text: string }[])[0]!.text);
      expect(body).toMatchObject({ status: "published" });
      expect(body.next).toContain("/exit");
    } finally { await client.close(); cleanup(); unboot.mockRestore(); }
  });
});

describe("screenshot client handoff", () => {
  test("tmux helpers use the private socket and handle failures", () => {
    const calls: unknown[][] = [];
    const spawn = ((...args: unknown[]) => { calls.push(args); return { status: 0, stdout: " /dev/ttys1 \n\n/dev/ttys2\n" }; }) as any;
    expect(tmuxSessionClients("tack-ses", spawn)).toEqual(["/dev/ttys1", "/dev/ttys2"]);
    expect(tmuxSwitchClient("/dev/ttys1", "tack-shot", spawn)).toBe(true);
    expect(calls[0]![1]).toEqual(["-L", "tack", "list-clients", "-t", "=tack-ses", "-F", "#{client_name}"]);
    expect(calls[1]![1]).toEqual(["-L", "tack", "switch-client", "-c", "/dev/ttys1", "-t", "=tack-shot"]);
    const failed = (() => ({ status: 1 })) as any;
    const throws = (() => { throw new Error("failed"); }) as any;
    for (const fn of [failed, throws]) {
      expect(tmuxSessionClients("x", fn)).toEqual([]);
      expect(tmuxSwitchClient("c", "x", fn)).toBe(false);
    }
  });

  test("switches clients and refreshes the screenshot hint; skips return when supervisor is gone", () => {
    const calls: string[] = [];
    const deps = { clients: (name: string) => { calls.push(name); return ["a", "b"]; }, switch: (client: string, target: string) => { calls.push(`${client}:${target}`); return client === "a"; }, statusHint: (id: string, command?: string) => { calls.push(`${id}:${command}`); }, hasSession: () => false };
    expect(bringClientsToScreenshot("ses", "agt", deps)).toBe(1);
    expect(calls).toEqual(["tack-ses", "a:tack-shot-agt", "b:tack-shot-agt", "shot-agt:tack session verify ses --attach agt"]);
    calls.length = 0;
    expect(returnClientsToSupervisor("ses", "agt", deps)).toBe(0);
    expect(calls).toEqual([]);
    expect(returnClientsToSupervisor("ses", "agt", { ...deps, hasSession: () => true })).toBe(1);
    expect(calls).toEqual(["tack-shot-agt", "a:tack-ses", "b:tack-ses"]);
  });
});

describe("attended screenshot session wrapper", () => {
  const noCleanup = { unboot: () => [], restore: () => {} } as any;
  function ready() {
    const f = fixture();
    setAgentWorktree(f.agent.id, scratch(), "tack/shot");
    return f;
  }

  test("exiting without finish publishes nothing, records not_published and keeps the attachments", async () => {
    const { session, agent } = ready();
    const dir = scratch();
    writeFileSync(join(dir, "a.png"), PNG);
    let spawned: { command: string; args: string[] } | null = null;
    const result = await runScreenshotSession(config(), agent.id, {
      bin: "claude", prepare: () => {}, chromeSupported: () => true, waitForAttach: async () => {}, cleanup: noCleanup,
      spawn: async (spec) => {
        spawned = spec;
        expect(getAgent(agent.id)!.status).toBe("running");
        attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "a.png"), caption: "Home" });
        return { code: 0 };
      },
    });
    expect(spawned!.args).toContain("--chrome");
    expect(result.status).toBe("done");
    expect(readScreenshotPublish(session.id, agent.id)?.status).toBe("not_published");
    expect(screenshotOutput(session.id, agent.id).screenshotPublish).toEqual({ status: "not_published" });
    expect(listSessionDocuments(session.id)).toHaveLength(1);
    expect(readArtifact(getAgent(agent.id)!.output_ref)).toContain("Publish: not_published");
  });

  test("a non-zero exit fails the row with the reason and still tears down boots", async () => {
    const { session, agent } = ready();
    const calls: string[] = [];
    await runScreenshotSession(config(), agent.id, {
      bin: "claude", prepare: () => {}, chromeSupported: () => true, waitForAttach: async () => {},
      cleanup: { unboot: (() => { calls.push("unboot"); return []; }) as any, restore: (() => { calls.push("restore"); }) as any },
      spawn: async () => ({ code: 3 }),
    });
    expect(getAgent(agent.id)).toMatchObject({ status: "failed", error: "claude exited with code 3" });
    expect(calls).toEqual(["unboot", "restore"]);
    expect(readScreenshotPublish(session.id, agent.id)?.status).toBe("not_published");
  });

  test("a claude without --chrome fails the row naming the required version, without spawning", async () => {
    const { agent } = ready();
    let spawned = false;
    await runScreenshotSession(config(), agent.id, { bin: "claude", prepare: () => {}, chromeSupported: () => false, cleanup: noCleanup, spawn: async () => { spawned = true; return { code: 0 }; } });
    expect(spawned).toBe(false);
    expect(getAgent(agent.id)!.status).toBe("failed");
    expect(getAgent(agent.id)!.error).toMatch(/no --chrome flag.*Claude Code \d+\.\d+\.\d+ or later/);
  });

  test("a row whose model is not claude fails instead of launching", async () => {
    const { agent } = ready();
    getDb().prepare("UPDATE agents SET model = 'gpt' WHERE id = ?").run(agent.id);
    let spawned = false;
    await runScreenshotSession(config(true, { models: [CLAUDE, CODEX] }), agent.id, { bin: "claude", prepare: () => {}, chromeSupported: () => true, cleanup: noCleanup, spawn: async () => { spawned = true; return { code: 0 }; } });
    expect(spawned).toBe(false);
    expect(getAgent(agent.id)!.error).toContain("only Claude Code offers");
  });

  test("a stop recorded while running is kept", async () => {
    const { agent } = ready();
    await runScreenshotSession(config(), agent.id, {
      bin: "claude", prepare: () => {}, chromeSupported: () => true, waitForAttach: async () => {}, cleanup: noCleanup,
      spawn: async () => { setAgentStatus(agent.id, "stopped"); return { code: 1 }; },
    });
    expect(getAgent(agent.id)!.status).toBe("stopped");
  });

  test("returns clients after successful, failed, and early exits even if the hook throws", async () => {
    for (const code of [0, 3, null]) {
      const { session, agent } = ready();
      const calls: string[] = [];
      await runScreenshotSession(config(), agent.id, {
        bin: "claude", prepare: () => {}, chromeSupported: () => code !== null, waitForAttach: async () => {}, cleanup: noCleanup,
        spawn: async () => ({ code }),
        returnClients: (sessionId, agentId) => { calls.push(`${sessionId}:${agentId}`); throw new Error("handoff failed"); },
      });
      expect(calls).toEqual([`${session.id}:${agent.id}`]);
      expect(getAgent(agent.id)!.status).toBe(code === 0 ? "done" : "failed");
    }
  });

  test("the session context covers the attended steps and what to show", () => {
    let body = "";
    const writer = spyOn(store, "writeContextFile").mockImplementation((_s, _n, text) => { body = text; return "/dev/null"; });
    try {
      buildScreenshotSessionContext({ sessionId: "ses_ctx", agentId: "agt_ctx", projectName: "web", pr: { number: 12, url: "https://github.com/acme/web/pull/12", headBranch: "feature" }, prompt: "the settings page", personaDescription: "Check the layout", carriedOver: ["Home"], changedFiles: ["src/page.tsx"], frontend: "web" });
    } finally { writer.mockRestore(); }
    expect(body).toContain("PR #12");
    expect(body).toContain("the settings page");
    expect(body).toContain("## Your persona\n\nCheck the layout");
    expect(body).toContain("src/page.tsx");
    for (const text of ["boot_app", "tabs_context_mcp", "tabs_create_mcp", "save_to_disk: true", "attach_screenshot", "finish_verification", "/chrome", "localhost, 127.0.0.1 or [::1]", "Never type credentials or real member data"])
      expect(body).toContain(text);
    expect(body).toContain("- Home");
    expect(body).not.toContain("headless");
  });
});

describe("startScreenshot", () => {
  const ok = () => ({ ok: true as const });
  const worktree = (() => ({ repo: "/repo/web", path: "/wt/shot", branch: "tack/shot", base: "abc" })) as any;
  test("resolves frontend dependencies and refuses invalid or ambiguous choices before creating a row", () => {
    const { session, agent } = fixture(); setAgentStatus(agent.id, "done");
    const cfg = config(); cfg.projects[0]!.frontend = false;
    const web = { ...cfg.projects[0]!, name: "ui", frontend: true, boot: { ...cfg.projects[0]!.boot!, dependsOn: ["web"] } };
    const deps = { checkModel: ok, worktree, launch: () => false };
    const fallback = startScreenshot(cfg, session.id, { pr: 12, prompt: "x" }, deps);
    expect(fallback.frontend).toBe("web");
    expect(fallback.note).toContain("No frontend: true project was found");
    setAgentStatus(fallback.agentId, "done");
    const boot = cfg.projects[0]!.boot!;
    cfg.projects[0]!.boot = { ...boot, url: undefined };
    expect(() => startScreenshot(cfg, session.id, { pr: 12, prompt: "x" }, deps)).toThrow("no boot URL");
    cfg.projects[0]!.boot = { ...boot, url: undefined, recipe: "with-url" };
    cfg.bootRecipes["with-url"] = { url: "http://localhost:3000" } as any;
    const recipeFallback = startScreenshot(cfg, session.id, { pr: 12, prompt: "x" }, deps);
    expect(recipeFallback.frontend).toBe("web");
    setAgentStatus(recipeFallback.agentId, "done");
    cfg.projects[0]!.boot = boot;
    expect(() => startScreenshot(cfg, session.id, { pr: 12, prompt: "x", frontend: "web" }, deps)).toThrow("frontend project with boot");
    cfg.projects.push(web, { ...web, name: "other" });
    expect(() => startScreenshot(cfg, session.id, { pr: 12, prompt: "x" }, deps)).toThrow("ui, other");
    cfg.projects.pop();
    const selected = startScreenshot(cfg, session.id, { pr: 12, prompt: "x" }, deps);
    expect(selected.frontend).toBe("ui");
    setAgentStatus(selected.agentId, "done");
    expect(startScreenshot(cfg, session.id, { pr: 12, prompt: "x", frontend: "ui" }, deps).frontend).toBe("ui");
  });
  test("refuses closed PRs, projects without boot, and a busy PR", () => {
    const closed = fixture({ state: "closed" });
    expect(() => startScreenshot(config(), closed.session.id, { pr: 12, prompt: "x" }, { checkModel: ok, worktree, launch: () => true })).toThrow("only open session PRs");
    const open = fixture();
    expect(() => startScreenshot(config(false), open.session.id, { pr: "#12", prompt: "x" }, { checkModel: ok, worktree, launch: () => true })).toThrow("no boot configuration");
    expect(() => startScreenshot(config(), open.session.id, { pr: 99, prompt: "x" }, { checkModel: ok, worktree, launch: () => true })).toThrow("isn't a PR in this session");
    expect(() => startScreenshot(config(), open.session.id, { pr: "https://github.com/acme/web/pull/12", prompt: "x" }, { checkModel: ok, worktree, launch: () => true })).toThrow("already pending");
  });

  test("creates the row and its PR-head worktree, parks it for the human and never spawns the headless runner", () => {
    const { session, agent } = fixture();
    setAgentStatus(agent.id, "done");
    expect(() => startScreenshot(config(), session.id, { pr: 12, prompt: "x" }, { checkModel: () => ({ ok: false, message: "m is not offered" }), worktree, launch: () => true })).toThrow("Refusing to screenshot: m is not offered");
    const runner = spyOn(detached, "spawnAgentRunner");
    const launched: string[] = [];
    try {
      const result = startScreenshot(config(), session.id, { pr: 12, prompt: "the settings page" }, { checkModel: ok, worktree, launch: (_s, a) => { launched.push(a.worktree_path!); return true; } });
      expect(result).toMatchObject({ pr: 12, model: "m", launched: true, attach: `tack session verify ${session.id} --attach ${result.agentId}` });
      expect(result.note).toContain("Chrome open and the Claude in Chrome extension connected");
      expect(launched).toEqual(["/wt/shot"]);
      expect(runner).not.toHaveBeenCalled();
      const row = getAgent(result.agentId)!;
      expect(row).toMatchObject({ workspace_type: "screenshot", status: "pending", session_pr_id: agent.session_pr_id, worktree_path: "/wt/shot", branch: "tack/shot" });
      expect(readArtifact(row.prompt_ref)).toContain("the settings page");
    } finally { runner.mockRestore(); }
  });

  test("without tmux the note says the attach command runs it in the foreground", () => {
    const { session, agent } = fixture();
    setAgentStatus(agent.id, "done");
    const result = startScreenshot(config(), session.id, { pr: 12, prompt: "x" }, { checkModel: ok, worktree, launch: () => false });
    expect(result.launched).toBe(false);
    expect(result.note).toContain("foreground");
  });

  test("switches only when requested and launched, reporting the handoff", () => {
    for (const [requested, launched, count] of [[false, true, 0], [true, false, 0], [true, true, 2], [true, true, 0]] as const) {
      const { session, agent } = fixture();
      setAgentStatus(agent.id, "done");
      let calls = 0;
      const result = startScreenshot(config(), session.id, { pr: 12, prompt: "x", switchClients: requested }, {
        checkModel: ok, worktree, launch: () => launched, bringClients: () => { calls++; return count; },
      });
      expect(calls).toBe(requested && launched ? 1 : 0);
      expect(result.switchedClients).toBe(count);
      expect(result.note).toContain(count ? "switched the human’s terminal" : "human must attach");
      if (count) expect(result.note).toContain("return them to this supervisor session");
    }
  });

  test("a rerun carries over the attachments of a run that never published", () => {
    const { session, agent } = fixture();
    const dir = scratch();
    writeFileSync(join(dir, "a.png"), PNG);
    attachScreenshot({ sessionId: session.id, agentId: agent.id, path: join(dir, "a.png"), caption: "Home" });
    recordCheck(session.id, agent.id, { title: "Home", expected: "visible", actual: "visible", status: "pass" });
    stopAgent(agent.id);
    expect(readScreenshotPublish(session.id, agent.id)?.status).toBe("not_published");
    const result = startScreenshot(config(), session.id, { pr: 12, prompt: "x" }, { checkModel: ok, worktree, launch: () => true });
    expect(result.carriedOver).toBe(1);
    expect(readChecks(session.id, result.agentId)[0]?.title).toBe("Home");
    expect(readScreenshotManifest(session.id, result.agentId).map((e) => e.caption)).toEqual(["Home"]);
  });

  test("the headless runner refuses screenshot rows", async () => {
    const { agent } = fixture();
    await expect(runAgent(agent.id, config()).next()).rejects.toThrow("attended screenshot session");
  });
});

describe("stopping screenshot sessions", () => {
  const ok = () => ({ ok: true as const });
  const worktree = (() => ({ repo: "/repo/web", path: "/wt/shot", branch: "tack/shot", base: "abc" })) as any;
  const attachOne = (sessionId: string, agentId: string) => {
    const dir = scratch();
    writeFileSync(join(dir, "a.png"), PNG);
    attachScreenshot({ sessionId, agentId, path: join(dir, "a.png"), caption: "Home" });
  };

  test("stopScreenshot refuses unknown, foreign-session and non-screenshot agents", () => {
    const { session } = fixture();
    const other = fixture();
    const worker = fixture({ kind: "review" });
    expect(() => stopScreenshot(session.id, "agt_nope")).toThrow("Unknown agent");
    expect(() => stopScreenshot(session.id, other.agent.id)).toThrow("different session");
    expect(() => stopScreenshot(worker.session.id, worker.agent.id)).toThrow("not a screenshot session");
  });

  test("stopScreenshot on a terminal row is a no-op that reports alreadyStopped", () => {
    const { session, agent } = fixture();
    setAgentStatus(agent.id, "done");
    const calls: string[] = [];
    const result = stopScreenshot(session.id, agent.id, { returnClients: () => { calls.push("return"); return 0; }, stop: () => { calls.push("stop"); } });
    expect(result).toEqual({ agentId: agent.id, status: "done", alreadyStopped: true });
    expect(calls).toEqual([]);
  });

  test("stopScreenshot returns clients before stopping and marks the row stopped as not_published", () => {
    const { session, agent } = fixture();
    attachOne(session.id, agent.id);
    const calls: string[] = [];
    const result = stopScreenshot(session.id, agent.id, { returnClients: () => { calls.push("return"); return 2; }, stop: (id) => { calls.push("stop"); stopAgent(id); } });
    expect(calls).toEqual(["return", "stop"]);
    expect(result).toMatchObject({ agentId: agent.id, pr: 12, status: "stopped", returnedClients: 2, attachedScreenshots: 1 });
    expect(result.note).toContain("carries them over");
    expect(getAgent(agent.id)!.status).toBe("stopped");
    expect(readScreenshotPublish(session.id, agent.id)?.status).toBe("not_published");
  });

  test("stopAgent returns clients to the supervisor before killing the screenshot tmux", () => {
    const { agent } = fixture();
    const calls: string[] = [];
    const ret = spyOn(shotSession, "returnClientsToSupervisor").mockImplementation(() => { calls.push("return"); return 1; });
    const kill = spyOn(shotSession, "killScreenshotTmux").mockImplementation(() => { calls.push("kill"); });
    try { stopAgent(agent.id); } finally { ret.mockRestore(); kill.mockRestore(); }
    expect(calls).toEqual(["return", "kill"]);
  });

  test("startScreenshot with replace stops the busy row and carries its attachments over", () => {
    const { session, agent } = fixture();
    attachOne(session.id, agent.id);
    const result = startScreenshot(config(), session.id, { pr: 12, prompt: "x", replace: true }, { checkModel: ok, worktree, launch: () => true, stop: (s, a) => stopScreenshot(s, a, { returnClients: () => 0 }) });
    expect(result.replaced).toBe(agent.id);
    expect(result.carriedOver).toBe(1);
    expect(getAgent(agent.id)!.status).toBe("stopped");
    expect(getAgent(result.agentId)!.status).toBe("pending");
  });

  test("a refused replace leaves the old row pending", () => {
    const { session, agent } = fixture();
    const stop = () => { throw new Error("must not stop"); };
    expect(() => startScreenshot(config(false), session.id, { pr: 12, prompt: "x", replace: true }, { checkModel: ok, worktree, launch: () => true, stop: stop as any })).toThrow("no boot configuration");
    expect(() => startScreenshot(config(true, { models: [CLAUDE, CODEX] }), session.id, { pr: 12, prompt: "x", replace: true, model: "gpt" }, { checkModel: ok, worktree, launch: () => true, stop: stop as any })).toThrow();
    expect(() => startScreenshot(config(), session.id, { pr: 12, prompt: "x", replace: true }, { checkModel: () => ({ ok: false, message: "nope" }), worktree, launch: () => true, stop: stop as any })).toThrow("Refusing to screenshot");
    expect(getAgent(agent.id)!.status).toBe("pending");
  });

  test("without replace the busy refusal names replace and stop_screenshot", () => {
    const { session } = fixture();
    expect(() => startScreenshot(config(), session.id, { pr: 12, prompt: "x" }, { checkModel: ok, worktree, launch: () => true })).toThrow(/replace: true.*stop_screenshot/);
  });

  test("screenshot rows expose prNumber, activity, and attached/attach only while live", () => {
    const { session, agent, pr } = fixture();
    setAgentActivity(agent.id, "waiting for the human to attach");
    const live = screenshotLiveState(session.id, getAgent(agent.id)!, { attached: () => true });
    expect(live).toEqual({ prNumber: 12, activity: "waiting for the human to attach", attached: true, attach: `tack session verify ${session.id} --attach ${agent.id}` });
    setAgentStatus(agent.id, "stopped");
    const ended = screenshotLiveState(session.id, getAgent(agent.id)!, { attached: () => true });
    expect(ended).toEqual({ prNumber: 12, activity: "waiting for the human to attach" });
    expect(pr.number).toBe(12);
  });

  async function callSupervisor(sessionId: string, tool: string, args: object) {
    const server = createSupervisorServer(sessionId, config(), join(tmpdir(), "tack-missing-config.ts"));
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(s), client.connect(c)]);
    try { return await client.callTool({ name: tool, arguments: args }) as { isError?: boolean; content: { text: string }[] }; }
    finally { await client.close(); }
  }

  test("legacy supervisor tool aliases share the primary handlers", async () => {
    const { session, agent } = fixture();
    approveSessionPlan(session.id);
    for (const [primary, alias, args] of [
      ["verify_pr", "screenshot_pr", { pr: 999, prompt: "check" }],
      ["focus_verification", "focus_screenshot", { agentId: "missing" }],
      ["stop_verification", "stop_screenshot", { agentId: "missing" }],
    ] as const) {
      const a = await callSupervisor(session.id, primary, args);
      const b = await callSupervisor(session.id, alias, args);
      expect(b).toEqual(a);
      expect(a.isError).toBe(true);
    }
    setAgentStatus(agent.id, "stopped");
    const primary = await callSupervisor(session.id, "stop_verification", { agentId: agent.id });
    const alias = await callSupervisor(session.id, "stop_screenshot", { agentId: agent.id });
    expect(alias).toEqual(primary);
    expect(alias.isError).not.toBe(true);
  });

  test("focus_screenshot refuses ended sessions naming screenshot_pr, and check_agents shows screenshot fields", async () => {
    const { session, agent } = fixture();
    approveSessionPlan(session.id);
    const live = await callSupervisor(session.id, "check_agents", {});
    expect(live.content[0]!.text).toMatch(/"prNumber":\s*12/);
    expect(live.content[0]!.text).toContain(`tack session verify ${session.id} --attach ${agent.id}`);
    setAgentStatus(agent.id, "stopped");
    const refused = await callSupervisor(session.id, "focus_screenshot", { agentId: agent.id });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("verify_pr");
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
  test("screenshot sessions get only the screenshot tools, and no other kind gets them", async () => {
    const shot = fixture();
    const worker = fixture({ kind: null });
    const fix = fixture({ kind: "fixer" });
    expect((await toolNames(shot.session.id, shot.agent.id)).sort()).toEqual([...SCREENSHOT_TOOLS].sort());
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
  test("boot_app adds the resolved frontend while pinning the PR project", async () => {
    const { session, agent } = fixture();
    const cfg = config(); cfg.projects.push({ ...cfg.projects[0]!, name: "ui", boot: { ...cfg.projects[0]!.boot!, dependsOn: ["web"] } });
    writeFrontend(session.id, agent.id, "ui");
    const seen: any[] = [];
    await screenshotBoot.bootForAgent(cfg, session.id, agent.id, [], { boot: ((_c: TackConfig, _s: string, opts: any) => { seen.push(opts); return []; }) as any });
    expect(seen[0].projects).toEqual(["web", "ui"]);
    expect(seen[0].agents.web).toBe(agent.id);
  });
  test("boot_app replaces a running server with the screenshot checkout", async () => {
    const { session, agent } = fixture();
    const worker = createAgent({ sessionId: session.id, projectName: "web" });
    const workerPath = scratch(); const shotPath = scratch();
    setAgentWorktree(worker.id, workerPath, "worker"); setAgentWorktree(agent.id, shotPath, "screenshot");
    const cfg = { ...config(), projects: [{ name: "web", path: workerPath, boot: { up: ["true"] } }] } as unknown as TackConfig;
    try {
      expect(bootModule.bootSession(cfg, session.id, { projects: ["web"], agents: { web: worker.id } })[0]?.status).toBe("booted");
      const result = await screenshotBoot.bootForAgent(cfg, session.id, agent.id);
      expect(result[0]).toMatchObject({ project: "web", status: "started" });
      expect(result[0]?.note).toContain("Replaced this session's web server");
      expect(bootModule.listSessionServers(cfg, session.id)[0]).toMatchObject({ agentId: agent.id, worktreePath: shotPath });
    } finally { bootModule.unbootSession(cfg, session.id); }
  });

  test("boot_app retries a real ambiguous dependency while the screenshot app stays running", async () => {
    const { session, agent } = fixture();
    const ownPath = scratch(); const firstPath = scratch(); const secondPath = scratch();
    setAgentWorktree(agent.id, ownPath, "screenshot");
    const first = createAgent({ sessionId: session.id, projectName: "api" });
    const second = createAgent({ sessionId: session.id, projectName: "api" });
    setAgentWorktree(first.id, firstPath, "first"); setAgentWorktree(second.id, secondPath, "second");
    const cfg = { ...config(), projects: [
      { name: "web", path: ownPath, boot: { up: ["true"], dependsOn: ["api"] } },
      { name: "api", path: firstPath, boot: { up: ["true"] } },
    ] } as unknown as TackConfig;
    try {
      const initial = await screenshotBoot.bootForAgent(cfg, session.id, agent.id);
      expect(initial.find(r => r.project === "api")).toMatchObject({ status: "failed", choices: [{ agentId: first.id }, { agentId: second.id }] });
      const original = bootModule.listSessionServers(cfg, session.id).find(s => s.project === "web");
      expect(original).toMatchObject({ state: "running", agentId: agent.id });
      const retry = await screenshotBoot.bootForAgent(cfg, session.id, agent.id, [], {}, { api: second.id });
      expect(retry.find(r => r.project === "api")?.status).toBe("started");
      const servers = bootModule.listSessionServers(cfg, session.id);
      expect(servers.find(s => s.project === "api")).toMatchObject({ agentId: second.id, worktreePath: secondPath });
      expect(servers.find(s => s.project === "web")?.startedAt).toBe(original?.startedAt);
    } finally { bootModule.unbootSession(cfg, session.id); }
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

  describe("boot dependencies", () => {
    const depConfig = (extra: object[] = []): TackConfig => {
      const base = config();
      return { ...base, projects: [
        { ...base.projects[0]!, boot: { ...base.projects[0]!.boot, dependsOn: ["api"] } },
        { name: "api", path: "/repo/api", description: "", boot: { run: "rails s", dependsOn: ["db"] } },
        { name: "db", path: "/repo/db", description: "", boot: { up: ["docker compose up -d"] } },
        ...extra,
      ] } as unknown as TackConfig;
    };
    function link(sessionId: string, project: string, opts: { lock?: string; agentId?: string | null; worktree?: string | null } = {}) {
      const dir = scratch();
      const plan = join(dir, `${project}.json`);
      writeFileSync(plan, JSON.stringify({ project, lock: opts.lock ?? project, cwd: dir, env: {}, up: [], down: [`touch ${join(dir, "down")}`], status: "true", url: `http://localhost/${project}` }));
      getDb().query("INSERT OR REPLACE INTO boot_links (lock, session_id, agent_id, project_name, worktree_path, plan_path, status) VALUES (?, ?, ?, ?, ?, ?, 'running')")
        .run(opts.lock ?? project, sessionId, opts.agentId ?? null, project, opts.worktree ?? dir, plan);
      return { plan, down: join(dir, "down") };
    }
    afterEach(() => { getDb().query("DELETE FROM boot_links").run(); });

    test("boot_app boots declared dependencies with the app and waits on their health", async () => {
      const { bootForAgent } = await import("../src/screenshot/boot");
      const { session, agent } = fixture();
      const seen: any[] = [];
      const boot = ((_c: TackConfig, s: string, opts: any) => {
        seen.push(opts);
        link(s, "db"); link(s, "api"); link(s, "web", { agentId: agent.id });
        return [{ project: "db", status: "booted", dependencyOf: "web", defaultBranch: "main" }, { project: "api", status: "booted", dependencyOf: "web" }, { project: "web", status: "booted" }];
      }) as any;
      const results = await bootForAgent(depConfig(), session.id, agent.id, [], { boot, probe: () => true });
      expect(seen).toEqual([{ projects: ["web"], agents: { web: agent.id }, steal: true }]);
      expect(results.map((r) => [r.project, r.status, r.dependencyOf])).toEqual([["web", "ready", undefined], ["api", "ready", "web"], ["db", "ready", "web"]]);
      expect(results.find((r) => r.project === "db")!.note).toBe("Booted as a dependency of web from the default branch (main).");
      expect(results.find((r) => r.project === "api")!.url).toBe("http://localhost/api");
    });

    test("boot_app returns choices and retries the selected dependency while its app is running", async () => {
      const { bootForAgent } = await import("../src/screenshot/boot");
      const { session, agent } = fixture();
      const choices = [{ agentId: "api-a", kind: null, branch: "feature-a", prNumber: 42 }, { agentId: "api-b", kind: "manual", branch: "feature-b", prNumber: null }];
      const seen: any[] = [];
      const boot = ((_c: TackConfig, s: string, opts: any) => {
        seen.push(opts);
        if (seen.length === 1) {
          link(s, "web", { agentId: agent.id }); link(s, "db");
          return [{ project: "api", status: "failed", dependencyOf: "web", error: "Several worktrees", choices }, { project: "web", status: "booted" }];
        }
        link(s, "api", { agentId: opts.agents.api });
        return [{ project: "api", status: "booted" }];
      }) as any;
      const first = await bootForAgent(depConfig(), session.id, agent.id, [], { boot, probe: () => true });
      expect(first.find(r => r.project === "api")).toMatchObject({ status: "failed", choices });
      const retry = await bootForAgent(depConfig(), session.id, agent.id, [], { boot, probe: () => true }, { api: "api-b", web: "other" });
      expect(seen[1]).toMatchObject({ projects: ["api"], agents: { api: "api-b", web: agent.id } });
      expect(retry.find(r => r.project === "api")?.status).toBe("ready");
    });

    test("boot_app waits on a dependency already running in the session instead of rebooting it", async () => {
      const { bootForAgent } = await import("../src/screenshot/boot");
      const { session, agent } = fixture();
      link(session.id, "api", { worktree: "/wt/api" }); link(session.id, "db");
      const boot = ((_c: TackConfig, s: string) => { link(s, "web", { agentId: agent.id }); return [{ project: "web", status: "booted" }]; }) as any;
      const results = await bootForAgent(depConfig(), session.id, agent.id, [], { boot, probe: () => true });
      expect(results.find((r) => r.project === "api")).toMatchObject({ status: "ready", dependencyOf: "web" });
      expect(results.find((r) => r.project === "api")!.note).toContain("Already running in this session as a dependency of web");
    });

    test("boot_app boots extra projects without a session worktree instead of skipping them", async () => {
      const { bootForAgent } = await import("../src/screenshot/boot");
      const { session, agent } = fixture();
      const seen: any[] = [];
      const boot = ((_c: TackConfig, _s: string, opts: any) => { seen.push(opts); return [{ project: "docs", status: "booted", defaultBranch: "main" }]; }) as any;
      const withDocs = { ...config(), projects: [...config().projects, { name: "docs", path: "/repo/docs", description: "", boot: { run: "serve" } }] } as unknown as TackConfig;
      const shot = await bootForAgent(withDocs, session.id, agent.id, ["docs"], { boot, probe: () => true });
      expect(seen.at(-1)).toEqual({ projects: ["web", "docs"], agents: { web: agent.id }, steal: true });
      expect(shot.find((r) => r.project === "docs")!.note).toContain("default branch (main)");
    });

    test("the run's end tears down only the dependencies it started", async () => {
      const { bootForAgent, restoreDisplaced } = await import("../src/screenshot/boot");
      const { session, agent } = fixture();
      const before = link(session.id, "db");
      let api: { down: string } | undefined;
      const boot = ((_c: TackConfig, s: string) => { api = link(s, "api"); link(s, "web", { agentId: agent.id }); return [{ project: "api", status: "booted", dependencyOf: "web" }, { project: "web", status: "booted" }]; }) as any;
      await bootForAgent(depConfig(), session.id, agent.id, [], { boot, probe: () => true });
      restoreDisplaced(depConfig(), session.id, agent.id, (() => []) as any);
      expect(existsSync(api!.down)).toBe(true);
      expect(existsSync(before.down)).toBe(false);
      const { listBootLinks } = await import("../src/db");
      expect(listBootLinks(session.id).map((r) => r.project_name).sort()).toEqual(["db", "web"]);
    });

    test("a dependency rebooted by someone else after the run started it is left up", async () => {
      const { bootForAgent, restoreDisplaced } = await import("../src/screenshot/boot");
      const { session, agent } = fixture();
      const boot = ((_c: TackConfig, s: string) => { link(s, "api"); link(s, "db"); link(s, "web", { agentId: agent.id }); return [{ project: "db", status: "booted", dependencyOf: "web" }, { project: "api", status: "booted", dependencyOf: "web" }, { project: "web", status: "booted" }]; }) as any;
      await bootForAgent(depConfig(), session.id, agent.id, [], { boot, probe: () => true });
      const rebooted = link(session.id, "api");
      restoreDisplaced(depConfig(), session.id, agent.id, (() => []) as any);
      expect(existsSync(rebooted.down)).toBe(false);
      const { listBootLinks } = await import("../src/db");
      expect(listBootLinks(session.id).map((r) => r.project_name).sort()).toEqual(["api", "web"]);
    });

    test("a displaced dependency checkout is restored into its original session without steal", async () => {
      const { bootForAgent, restoreDisplaced } = await import("../src/screenshot/boot");
      const shot = fixture();
      const original = fixture({ kind: null });
      const checkout = scratch();
      const boot = (() => [{ project: "api", status: "failed", dependencyOf: "web", displaced: { sessionId: original.session.id, agentId: null, worktreePath: checkout } }, { project: "web", status: "failed" }]) as any;
      const result = await bootForAgent(depConfig(), shot.session.id, shot.agent.id, [], { boot });
      expect(result.find((r) => r.project === "api")!.note).toContain(original.session.id);
      const calls: any[] = [];
      restoreDisplaced(depConfig(), shot.session.id, shot.agent.id, ((_c: TackConfig, session: string, opts: any) => { calls.push({ session, opts }); return []; }) as any);
      expect(calls).toEqual([{ session: original.session.id, opts: { projects: ["api"], restoreCheckouts: ["api"] } }]);
    });

    test("restoration skips a project already running in its original session", async () => {
      const { bootForAgent, restoreDisplaced } = await import("../src/screenshot/boot");
      const shot = fixture();
      const original = fixture({ kind: null });
      setAgentWorktree(original.agent.id, tmpdir(), "original");
      const boot = (() => [
        { project: "api", status: "failed", dependencyOf: "web", displaced: { sessionId: original.session.id, agentId: null, worktreePath: scratch() } },
        { project: "web", status: "failed", displaced: { sessionId: original.session.id, agentId: original.agent.id } },
      ]) as any;
      await bootForAgent(depConfig(), shot.session.id, shot.agent.id, [], { boot });
      const calls: any[] = [];
      restoreDisplaced(depConfig(), shot.session.id, shot.agent.id, ((_c: TackConfig, session: string, opts: any) => {
        calls.push(opts.projects[0]);
        if (opts.projects[0] === "web") link(session, "api", { lock: "api-restored" });
        return [];
      }) as any);
      expect(calls).toEqual(["web"]);
    });

    test("restoration skips a displaced dependency checkout that no longer exists", async () => {
      const { bootForAgent, restoreDisplaced } = await import("../src/screenshot/boot");
      const shot = fixture();
      const original = fixture({ kind: null });
      const boot = (() => [{ project: "api", status: "failed", displaced: { sessionId: original.session.id, agentId: null, worktreePath: join(tmpdir(), `gone-${original.agent.id}`) } }]) as any;
      await bootForAgent(depConfig(), shot.session.id, shot.agent.id, [], { boot });
      const calls: any[] = [];
      restoreDisplaced(depConfig(), shot.session.id, shot.agent.id, ((...args: any[]) => { calls.push(args); return []; }) as any);
      expect(calls).toEqual([]);
    });
  });

});

test("the dashboard attaches to pending or running screenshot sessions", () => {
  expect(screenshotAttachable({ workspace_type: "screenshot", status: "running" })).toBe(true);
  expect(screenshotAttachable({ workspace_type: "screenshot", status: "pending" })).toBe(true);
  expect(screenshotAttachable({ workspace_type: "screenshot", status: "done" })).toBe(false);
  expect(screenshotAttachable({ workspace_type: null, status: "running" })).toBe(false);
  expect(dashboardLaunchCommand({ kind: "screenshot", sessionId: "ses_1", agentId: "agt_1" }).args.slice(-4)).toEqual(["screenshot", "ses_1", "--attach", "agt_1"]);
});

describe("browser.chromePath", () => {
  test("is still accepted by the config schema", () => {
    const parsed = ConfigSchema.parse({ roles: { supervisor: "x", agent: "x", summary: "x" }, browser: { chromePath: "/opt/chrome" } });
    expect(parsed.browser?.chromePath).toBe("/opt/chrome");
  });

  test("loads, is ignored and warns once", async () => {
    const dir = scratch();
    const path = join(dir, "config.ts");
    writeFileSync(path, `export default ${JSON.stringify({
      models: [CLAUDE], roles: { supervisor: "m", summary: "m" }, personas: ["builder", "monitor", "fixer"].map(name => ({ name, description: name, model: "m", runtime: "claude", permissions: name === "fixer" ? { access: "write" } : {} })), browser: { chromePath: "/opt/chrome" },
    })};\n`);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const loaded = await loadConfig(path);
      await loadConfig(path);
      expect(loaded).not.toHaveProperty("browser");
      expect(warn.mock.calls.filter((c) => String(c[0]).includes(CHROME_PATH_DEPRECATION))).toHaveLength(1);
    } finally { warn.mockRestore(); }
  });
});

describe("verification checks", () => {
  test("validates, replaces and caps checks", () => {
    const { session, agent } = fixture();
    const check = { title: "Home", expected: "shown", actual: "shown", status: "pass" as const };
    expect(() => recordCheck(session.id, agent.id, { ...check, screenshotPath: "/missing" })).toThrow("attached screenshot");
    recordCheck(session.id, agent.id, check);
    recordCheck(session.id, agent.id, { ...check, actual: "missing", status: "fail" });
    expect(readChecks(session.id, agent.id)).toHaveLength(1);
    expect(readChecks(session.id, agent.id)[0]!.status).toBe("fail");
    for (let i = 1; i < 30; i++) recordCheck(session.id, agent.id, { ...check, title: `Check ${i}` });
    expect(() => recordCheck(session.id, agent.id, { ...check, title: "overflow" })).toThrow("30");
  });
  test("publishes failures first with counts", () => {
    const result = upsertScreenshotSection("", [], [
      { title: "Works", expected: "yes", actual: "yes", status: "pass" },
      { title: "Broken", expected: "yes", actual: "no", status: "fail" },
    ], "web");
    expect(result).toContain("## Frontend verification");
    expect(result).toContain("Frontend: web · 1 pass, 1 fail, 0 blocked");
    expect(result.indexOf("❌ Broken")).toBeLessThan(result.indexOf("✅ Works"));
  });
  test("Chrome allow hook excludes navigation and publishing is gated", () => {
    const opts = screenshotRunOptions({ sessionId: "s", agentId: "a", cwd: "/tmp", model: CLAUDE as Model, bin: "claude", contextFile: "/tmp/c", sessionRef: "r" });
    expect(opts.approvalTools).toContain("mcp__tack__finish_verification");
    expect(opts.extraAutoAllowServers?.[0]?.exclude).toContain("mcp__claude-in-chrome__navigate");
  });
});
