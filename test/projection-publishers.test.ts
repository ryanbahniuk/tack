import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ConfigSchema, type TackConfig } from "../src/config/schema";
import { connectionOfKind, connectionOwning, connectionsOf, defaultConnection, publisherFor, withBuiltInConnections } from "../src/publish";
import { createSession } from "../src/db";
import { createProjection } from "../src/projection";
import { claudeArtifactPublisher } from "../src/publish/claude-artifact";
import { CONFLUENCE_TOOLS, confluencePrompt, confluencePublisher } from "../src/publish/confluence";
import { parsePublishReport } from "../src/publish/connector";
import { googleDocPrompt, googleDocPublisher } from "../src/publish/google-doc";
import { localPublisher } from "../src/publish/local";
import type { PagePublisher } from "../src/publish/types";
import type { AgentEvent, RunOptions } from "../src/runtimes/types";
import { ClaudeRuntime, supervisorAllowRules } from "../src/runtimes/claude";
import { extractProjectionMarkdown, PROJECTION_DOC_SPEC, PROJECTION_PAGE_SPEC } from "../src/projection/spec";
import type { Connection } from "../src/config/schema";

const model = { key: "a", provider: "test", name: "A", version: "1", runtime: "codex" as const, id: "a" };
const base = { models: [model], roles: { supervisor: ["a"], agent: ["a"], summary: ["a"], projection: ["a"] }, runtimes: {} } as unknown as TackConfig;
const withConnections = (connections: Connection[], defaultName?: string) => ({ ...base, connections: withBuiltInConnections(connections), ...(defaultName ? { projections: { defaultConnection: defaultName } } : {}) }) as TackConfig;
const confluence: Connection = { name: "confluence", kind: "confluence" };
const gdoc: Connection = { name: "google-doc", kind: "google-doc" };

const ARTIFACT = "https://claude.ai/artifact/abc";
const CONFLUENCE = "https://acme.atlassian.net/wiki/spaces/~me/pages/123/Widget+Work";
const GDOC = "https://docs.google.com/document/d/1AbC_d-e/edit";
const FILE = "file:///tmp/readme.html";

function recordingRunner(reply: string) {
  const calls: RunOptions[] = [];
  const runner = async function* (opts: RunOptions): AsyncIterable<AgentEvent> { calls.push(opts); yield { type: "text", text: reply }; };
  return { calls, runner };
}

describe("publisher ownership", () => {
  const publishers = () => withBuiltInConnections([]).map((c) => publisherFor(base, c));
  test("each destination owns only its own URLs", () => {
    const owners = (url: string) => publishers().filter(p => p.owns(url)).map(p => p.kind);
    expect(owners(ARTIFACT)).toEqual(["claude-artifact"]);
    expect(owners(CONFLUENCE)).toEqual(["confluence"]);
    expect(owners(GDOC)).toEqual(["google-doc"]);
    expect(owners(FILE)).toEqual(["local"]);
    expect(owners("https://example.com/page")).toEqual([]);
    expect(owners("https://evil.example/acme.atlassian.net/wiki/x")).toEqual([]);
    expect(owners("https://docs.google.com/spreadsheets/d/abc")).toEqual([]);
  });
  test("destinations declare the format their author step must produce", () => {
    expect(publishers().map(p => p.format)).toEqual(["html", "markdown", "markdown", "html"]);
  });
});

describe("connection resolution", () => {
  test("every undeclared kind gets a built-in connection named after it", () => {
    expect(withBuiltInConnections([]).map(c => c.name)).toEqual(["claude-artifact", "confluence", "google-doc", "local"]);
    expect(withBuiltInConnections([{ name: "wiki", kind: "confluence" }]).map(c => c.name)).toEqual(["wiki", "claude-artifact", "google-doc", "local"]);
    expect(connectionOfKind(withConnections([{ name: "wiki", kind: "confluence" }]), "confluence")?.name).toBe("wiki");
  });
  test("projection choices exclude MCP-only connections", () => {
    const cfg = withConnections([{ name: "jira", kind: "mcp" }]);
    expect(connectionsOf(cfg).some(c => c.name === "jira")).toBe(false);
  });
  test("built-ins respect declared names across kinds", () => {
    const all = withBuiltInConnections([{ name: "local", kind: "confluence" }, { name: "confluence", kind: "mcp" }]);
    expect(all.filter(c => c.name === "local")).toHaveLength(1);
    expect(all.filter(c => c.name === "confluence")).toHaveLength(1);
    expect(defaultConnection({ connections: [{ name: "claude-artifact", kind: "mcp" }, { name: "wiki", kind: "confluence" }] }).name).toBe("wiki");
    expect(() => defaultConnection({ connections: [{ name: "only", kind: "mcp" }] })).toThrow("No publish connection");
  });
  test("the default is the configured name, else claude-artifact", () => {
    expect(defaultConnection(withConnections([], "google-doc")).name).toBe("google-doc");
    expect(defaultConnection(base).name).toBe("claude-artifact");
  });
  test("the owner of a URL is the first connection of the owning kind", () => {
    const cfg = withConnections([{ name: "one", kind: "confluence" }, { name: "two", kind: "confluence" }]);
    expect(connectionOwning(cfg, CONFLUENCE)?.name).toBe("one");
    expect(connectionOwning(cfg, "https://example.com/linked")).toBeUndefined();
  });
});

describe("createProjection destinations", () => {
  const htmlAuthor = async function* (): AsyncIterable<AgentEvent> { yield { type: "text", text: "<<<PROJECTION_HTML\n<html><title>Html Page</title></html>\nPROJECTION_HTML>>>" }; };

  test("markdown destinations get the doc spec, write content.md and take the title from the first heading", async () => {
    const session = createSession({ title: "Fallback" });
    let prompt = "";
    const runAuthor = async function* (opts: RunOptions): AsyncIterable<AgentEvent> { prompt = opts.prompt; yield { type: "text", text: "<<<PROJECTION_MD\n# Widget Work\n\nLede.\nPROJECTION_MD>>>" }; };
    let title = "";
    const publisher: PagePublisher = { kind: "confluence", label: "Fake", format: "markdown", owns: () => true, async publish(input) { title = input.title; return { url: CONFLUENCE }; } };
    const { projection } = await createProjection(base, session.id, { connection: "confluence", runAuthor, publisher });
    expect(prompt.startsWith(PROJECTION_DOC_SPEC)).toBe(true);
    expect(projection.source_ref).toEndWith("content.md");
    expect(readFileSync(projection.source_ref!, "utf8")).toBe("# Widget Work\n\nLede.\n");
    expect([title, projection.url, projection.connection, projection.format]).toEqual(["Widget Work", CONFLUENCE, "confluence", "markdown"]);
  });

  test("the named connection picks the format", async () => {
    const session = createSession({});
    let prompt = "";
    const runAuthor = async function* (opts: RunOptions): AsyncIterable<AgentEvent> { prompt = opts.prompt; yield* htmlAuthor(); };
    const { projection } = await createProjection(withConnections([], "confluence"), session.id, { connection: "local", runAuthor });
    expect(prompt.startsWith(PROJECTION_PAGE_SPEC)).toBe(true);
    expect(projection.source_ref).toEndWith("content.html");
    expect(projection.url).toStartWith("file://");
  });
});

describe("extractProjectionMarkdown", () => {
  test("returns the marked Markdown and rejects output without markers", () => {
    expect(extractProjectionMarkdown("chatter <<<PROJECTION_MD\n# Title\n| a | b |\nPROJECTION_MD>>> trailing")).toBe("# Title\n| a | b |\n");
    expect(() => extractProjectionMarkdown("# Title only, no markers")).toThrow("no Markdown");
    expect(() => extractProjectionMarkdown("<<<PROJECTION_MD\n \nPROJECTION_MD>>>")).toThrow();
  });
});

describe("publish report parsing", () => {
  const ownsConfluence = (u: string) => confluencePublisher(base, confluence).owns(u);
  test("takes the last owned URL and the PRIVATE flag", () => {
    const report = `Created ${CONFLUENCE.replace("123", "1")}.\nUpdated.\nPUBLISHED_URL: ${CONFLUENCE}\nPRIVATE: yes`;
    expect(parsePublishReport(report, ownsConfluence)).toEqual({ url: CONFLUENCE, privacy: "yes" });
  });
  test("ignores URLs the destination does not own and defaults privacy to unverified", () => {
    expect(parsePublishReport(`See https://example.com/x\nPUBLISHED_URL: https://example.com/y`, ownsConfluence)).toEqual({ url: undefined, privacy: "unverified" });
  });
});

describe("Confluence publisher", () => {
  test("passes inline and inherited servers and bounds inline tools", async () => {
    const { calls, runner } = recordingRunner(`PUBLISHED_URL: ${CONFLUENCE}\nPRIVATE: yes`);
    const connection: Connection = { ...confluence, mcpServers: [{ name: "inline", command: "echo", args: [] }, { name: "inherited" }], tools: [{ name: "mcp__inline__create", readOnly: false }] };
    await confluencePublisher(base, connection, runner).publish({ file: "/tmp/r/content.md", title: "Widget" });
    expect(calls[0]!.mcpServers).toEqual([{ name: "inline", command: "echo", args: [] }]);
    expect(calls[0]!.inheritUserMcp).toBe(true);
    expect(calls[0]!.allowTools).toEqual(["Read", "mcp__inline__create"]);
    expect(supervisorAllowRules(calls[0]!)).toEqual([]);
  });

  test("runs with the named Atlassian tools only and inherits the user's MCP servers", async () => {
    const { calls, runner } = recordingRunner(`PUBLISHED_URL: ${CONFLUENCE}\nPRIVATE: yes`);
    expect(await confluencePublisher(base, {...confluence, mcpServers: [{ name: "atl" }] }, runner).publish({ file: "/tmp/r/content.md", title: "Widget" })).toEqual({ url: CONFLUENCE });
    const opts = calls[0]!;
    expect(opts.allowTools).toEqual(["Read", ...CONFLUENCE_TOOLS.map(t => `mcp__atl__${t}`)]);
    expect(opts.allowTools).not.toContain("mcp__atl");
    expect([opts.inheritUserMcp, opts.readOnly, opts.disallowShell, opts.model.runtime]).toEqual([true, true, true, "claude"]);
  });
  test("defaults the server name to Atlassian", async () => {
    const { calls, runner } = recordingRunner(`PUBLISHED_URL: ${CONFLUENCE}\nPRIVATE: yes`);
    await confluencePublisher(base, confluence, runner).publish({ file: "/tmp/r/content.md", title: "Widget" });
    expect(calls[0]!.allowTools).toContain("mcp__Atlassian__createConfluencePage");
  });
  test("prompt creates a private markdown page in the personal space by default", () => {
    const prompt = confluencePrompt(confluence, { file: "/tmp/r/content.md", title: "Widget" });
    for (const s of ["isPrivate: true", 'contentFormat: "markdown"', 'status: "current"', "atlassianUserInfo", "personal space", "getAccessibleAtlassianResources", "PUBLISHED_URL:", "PRIVATE: yes|no|unverified"]) expect(prompt).toContain(s);
    expect(prompt).not.toContain("updateConfluencePage");
  });
  test("prompt honours site, spaceKey and parentId, and updates an existing page in place", () => {
    const cfg: Connection = { ...confluence, site: "acme.atlassian.net", spaceKey: "ENG", parentId: "42" };
    const prompt = confluencePrompt(cfg, { file: "/tmp/r/content.md", title: "Widget", existingUrl: CONFLUENCE });
    for (const s of ["acme.atlassian.net", "key ENG", 'parentId: "42"', `updateConfluencePage`, CONFLUENCE]) expect(prompt).toContain(s);
    expect(prompt).not.toContain("personal space");
  });
  test("a report without PRIVATE: yes keeps the URL with a warning", async () => {
    const { runner } = recordingRunner(`PUBLISHED_URL: ${CONFLUENCE}\nPRIVATE: unverified`);
    const result = await confluencePublisher(base, confluence, runner).publish({ file: "/tmp/r/content.md", title: "Widget" });
    expect(result.url).toBe(CONFLUENCE);
    expect(result.warning).toContain("unverified");
  });
  test("no Confluence URL is an error naming the local file and the mcpServers setting", async () => {
    const { runner } = recordingRunner("I could not find the Atlassian tools.");
    const err = await confluencePublisher(base, confluence, runner).publish({ file: "/tmp/r/content.md", title: "Widget" }).catch(e => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("/tmp/r/content.md");
    expect((err as Error).message).toContain('mcpServers on connection "confluence"');
  });
});

describe("Google Doc publisher", () => {
  test("allows the whole Drive server by default and inherits the user's MCP servers", async () => {
    const { calls, runner } = recordingRunner(`PUBLISHED_URL: ${GDOC}\nPRIVATE: yes`);
    expect(await googleDocPublisher(base, gdoc, runner).publish({ file: "/tmp/r/content.md", title: "Widget" })).toEqual({ url: GDOC });
    expect(calls[0]!.allowTools).toEqual(["Read", "mcp__claude_ai_Google_Drive"]);
    expect([calls[0]!.inheritUserMcp, calls[0]!.readOnly, calls[0]!.disallowShell]).toEqual([true, true, true]);
  });
  test("an explicit tools list replaces the server-wide allow", async () => {
    const { calls, runner } = recordingRunner(`PUBLISHED_URL: ${GDOC}\nPRIVATE: yes`);
    await googleDocPublisher(base, { ...gdoc, mcpServers: [{ name: "gd" }], tools: [{ name: "mcp__gd__create_doc", readOnly: false }] }, runner).publish({ file: "/tmp/r/content.md", title: "Widget" });
    expect(calls[0]!.allowTools).toEqual(["Read", "mcp__gd__create_doc"]);
  });
  test("prompt asks for an unshared native doc, verifies permissions and reports both lines", () => {
    const prompt = googleDocPrompt({ ...gdoc, folderId: "F1" }, { file: "/tmp/r/content.md", title: "Widget", existingUrl: GDOC });
    for (const s of ["native Google Doc", "not an uploaded .md file", "folder with id F1", "Never add", "owner is the only permission", GDOC, "PUBLISHED_URL:", "PRIVATE:"]) expect(prompt).toContain(s);
    expect(googleDocPrompt(gdoc, { file: "/tmp/r/content.md", title: "W" })).toContain("My Drive");
  });
  test("PRIVATE: no keeps the URL with a warning; no doc URL is an error naming the mcpServers setting", async () => {
    const shared = await googleDocPublisher(base, gdoc, recordingRunner(`PUBLISHED_URL: ${GDOC}\nPRIVATE: no`).runner).publish({ file: "/tmp/r/content.md", title: "W" });
    expect(shared.warning).toContain("not private");
    const err = await googleDocPublisher(base, gdoc, recordingRunner("PUBLISHED_URL: https://drive.google.com/file/d/x").runner).publish({ file: "/tmp/r/content.md", title: "W" }).catch(e => e as Error);
    expect((err as Error).message).toContain('mcpServers on connection "google-doc"');
    expect((err as Error).message).toContain("/tmp/r/content.md");
  });
});

describe("Claude runtime MCP isolation", () => {
  const build = (extra: Partial<RunOptions>) => (new ClaudeRuntime() as unknown as { buildCmd(o: unknown): string[] }).buildCmd({ model, bin: "claude", cwd: "/tmp", logPath: "/tmp/a", readOnly: true, disallowShell: true, allowTools: ["Read"], ...extra });
  test("runs stay strictly isolated to Tack's MCP servers by default", () => {
    const cmd = build({});
    expect(cmd).toContain("--mcp-config");
    expect(cmd).toContain("--strict-mcp-config");
  });
  test("inheritUserMcp drops --strict-mcp-config so user connectors load, keeping the edit denies", () => {
    const cmd = build({ inheritUserMcp: true });
    expect(cmd).not.toContain("--strict-mcp-config");
    expect(cmd).toContain("--mcp-config");
    expect(cmd.join(" ")).toContain("Bash,Edit,Write");
  });
});

describe("connection config", () => {
  const roles = { supervisor: "a", agent: "a", summary: "a" };
  test("schema accepts every kind with its settings, and the legacy readme block", () => {
    const parsed = ConfigSchema.parse({ roles, connections: [{ name: "a.b-c_d", kind: "google-doc", folderId: "F", mcpServers: [{ name: "gd" }], tools: ["mcp__gd__x"] }, { name: "w", kind: "confluence", spaceKey: "ENG" }], projections: { defaultConnection: "w" } });
    expect(parsed.connections.map(c => c.name)).toEqual(["a.b-c_d", "w"]);
  });
  test("schema rejects bad names and unknown kinds", () => {
    for (const connection of [{ name: "a b", kind: "local" }, { name: "n", kind: "notion" }])
      expect(ConfigSchema.safeParse({ roles, connections: [connection] }).success).toBe(false);
  });
});
