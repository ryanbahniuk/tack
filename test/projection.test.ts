import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createSession, listSessionProjections, migrate, updateProjection } from "../src/db";
import { buildSessionDigest, createProjection, editProjection, linkProjection, listProjections, normalizeProjectionLink, publishProjection, refreshProjection, requireProjection, unlinkProjection } from "../src/projection";
import { planSessionReadme, readmeArgsConflict } from "../src/projection/legacy";
import { projectionRunArgs } from "../src/projection/runner";
import { extractProjectionHtml } from "../src/projection/spec";
import { claudeArtifactPublisher, parseArtifactUrl } from "../src/publish/claude-artifact";
import { connectionFor, withBuiltInConnections } from "../src/publish";
import type { Connection, TackConfig } from "../src/config/schema";
import * as configLoad from "../src/config/load";
import { runSupervisorServer } from "../src/mcp/supervisor-server";
import { ClaudeRuntime } from "../src/runtimes/claude";
import type { PagePublisher } from "../src/publish/types";
import type { AgentEvent } from "../src/runtimes/types";
import { parseDiffStat } from "../src/util/diffstat";

const model = { key: "a", provider: "test", name: "A", version: "1", runtime: "codex" as const, id: "a" };
const config = { models: [model], roles: { supervisor: ["a"], agent: ["a"], summary: ["a"], projection: ["a"] }, runtimes: {}, connections: withBuiltInConnections([]), projections: { defaultConnection: "local" } } as unknown as TackConfig;
const patch = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n-secret patch line\n+new secret patch line\n+another\n';

function fakePublisher(owns: (url: string) => boolean = (url) => url.startsWith("https://example.test/")) {
  const inputs: { file: string; title: string; existingUrl?: string | null }[] = [];
  const publisher: PagePublisher = { kind: "local", label: "Test", format: "html", owns, async publish(input) { inputs.push(input); return { url: input.existingUrl ?? `https://example.test/page-${inputs.length}` }; } };
  return { publisher, inputs };
}

function fakeAuthor(title = "Widget Work") {
  const calls: string[] = [];
  const runAuthor = async function* (opts: { prompt: string }): AsyncIterable<AgentEvent> { calls.push(opts.prompt); yield { type: "text", text: `<<<PROJECTION_HTML\n<html><title>${title}</title></html>\nPROJECTION_HTML>>>` }; };
  return { runAuthor, calls };
}

async function created(extra: { publish?: boolean } = {}) {
  const session = createSession({ title: "Widget" });
  const author = fakeAuthor();
  const pub = fakePublisher();
  const { projection } = await createProjection(config, session.id, { runAuthor: author.runAuthor, publisher: pub.publisher, ...extra });
  return { session, author, pub, projection };
}

describe("session digest and authoring", () => {
  test("diff stats never include patch lines", () => {
    expect(parseDiffStat(patch)).toBe("a.ts +2 -1");
  });
  test("digest includes bounded sources and no raw diff", () => {
    const session = createSession({ title: "Widget" });
    const agent = { id: "agent", project_name: "repo", workspace_type: null, status: "done", model: "a", runtime: "codex", error: null, prompt_ref: "prompt", output_ref: "output", diff_ref: "diff" };
    const digest = buildSessionDigest(session, { agents: (() => Array(40).fill(agent)) as never, contract: (() => ({ version: 3, body_ref: "contract" })) as never, prs: (() => []) as never, tickets: (() => []) as never, read: (path) => path === "diff" ? patch : "x".repeat(100000), date: () => "2026-01-02" });
    expect(digest).toContain("Shared contract (v3)"); expect(digest).toContain("a.ts +2 -1");
    expect(digest).not.toContain("secret patch line"); expect(digest.length).toBeLessThan(60000); expect(digest).toContain("As of: 2026-01-02");
  });
  test("extracts marked or fallback HTML", () => {
    expect(extractProjectionHtml("hello <<<PROJECTION_HTML\n<html></html>\nPROJECTION_HTML>>>")).toBe("<html></html>");
    expect(extractProjectionHtml("noise <!DOCTYPE html><html></HTML> end")).toBe("<!DOCTYPE html><html></HTML>");
    expect(() => extractProjectionHtml("none")).toThrow();
  });
  test("accepts only Claude artifact URLs", () => {
    expect(parseArtifactUrl("ARTIFACT_URL: https://claude.ai/public/artifacts/abc")).toBeUndefined();
    expect(parseArtifactUrl("https://claude.ai/artifact/abc")).toBe("https://claude.ai/artifact/abc");
    expect(parseArtifactUrl("https://evil.example/artifact/abc")).toBeUndefined();
  });
});

describe("create and refresh", () => {
  test("uses the connection model for authoring and publishing", async () => {
    const claude = { ...model, key: "publisher", runtime: "claude" as const };
    const connection: Connection = { name: "artifact", kind: "claude-artifact", model: claude.key };
    const configured = { ...config, models: [model, claude], connections: [connection] };
    const seen: string[] = [];
    const publisher = claudeArtifactPublisher(configured, async function* (opts) {
      seen.push(opts.model.key);
      yield { type: "text", text: "ARTIFACT_URL: https://claude.ai/artifact/abc" };
    }, connection);
    const session = createSession({});
    await createProjection(configured, session.id, {
      connection: connection.name, publisher,
      runAuthor: async function* (opts) {
        seen.push(opts.model.key);
        yield { type: "text", text: "<<<PROJECTION_HTML\n<html></html>\nPROJECTION_HTML>>>" };
      },
    });
    expect(seen).toEqual(["publisher", "publisher"]);
  });
  test("a session holds many projections, each with its own content file and digest", async () => {
    const { session, author, pub, projection } = await created();
    const second = (await createProjection(config, session.id, { runAuthor: author.runAuthor, publisher: pub.publisher, publish: false })).projection;
    expect(listProjections(session.id).map((p) => p.id)).toEqual([projection.id, second.id]);
    expect(projection.id).toStartWith("prj_");
    expect(projection.source_ref).toEndWith(join(session.id, "projections", projection.id, "content.html"));
    expect(second.source_ref).not.toBe(projection.source_ref);
    expect(readFileSync(join(projection.source_ref!, "..", "digest.md"), "utf8")).toContain("# Session digest");
    expect([projection.title, projection.url, second.url]).toEqual(["Widget Work", "https://example.test/page-1", null]);
    expect(pub.inputs).toHaveLength(1);
  });

  test("a failed publish keeps the authored content and records the error", async () => {
    const session = createSession({});
    const publisher: PagePublisher = { ...fakePublisher().publisher, async publish() { throw new Error("no connector"); } };
    await expect(createProjection(config, session.id, { runAuthor: fakeAuthor().runAuthor, publisher })).rejects.toThrow("no connector");
    const [row] = listProjections(session.id);
    expect([row!.url, row!.error]).toEqual([null, "no connector"]);
    expect((await publishProjection(config, row!.id, { publisher: fakePublisher().publisher })).projection.error).toBeNull();
  });

  test("refresh republishes in place only when the publisher owns the current URL", async () => {
    const { projection, author } = await created();
    const owning = fakePublisher();
    await refreshProjection(config, projection.id, { runAuthor: author.runAuthor, publisher: owning.publisher });
    expect(owning.inputs[0]!.existingUrl).toBe(projection.url);
    const foreign = fakePublisher(() => false);
    await refreshProjection(config, projection.id, { runAuthor: author.runAuthor, publisher: foreign.publisher });
    expect(foreign.inputs[0]!.existingUrl).toBeNull();
  });

  test("a publisher warning is returned while the URL is still saved", async () => {
    const session = createSession({});
    const publisher: PagePublisher = { ...fakePublisher().publisher, async publish() { return { url: "https://example.test/w", warning: "privacy unverified" }; } };
    const result = await createProjection(config, session.id, { runAuthor: fakeAuthor().runAuthor, publisher });
    expect([result.warning, result.projection.url]).toEqual(["privacy unverified", "https://example.test/w"]);
  });
});

describe("hand edits", () => {
  test("edit marks the projection hand edited and republishes the file as-is with no model call", async () => {
    const { projection, author, pub } = await created();
    const result = await editProjection(config, projection.id, { publisher: pub.publisher, editor: (path) => writeFileSync(path, "<html><title>By Hand</title></html>") });
    expect([result.changed, result.published]).toEqual([true, true]);
    expect([result.projection.hand_edited, result.projection.title]).toEqual([1, "By Hand"]);
    expect(result.projection.edited_at).toBeTruthy();
    expect(result.projection.content_hash).not.toBe(projection.content_hash);
    expect(pub.inputs.at(-1)!.existingUrl).toBe(projection.url);
    expect(readFileSync(pub.inputs.at(-1)!.file, "utf8")).toContain("By Hand");
    expect(author.calls).toHaveLength(1);
  });

  test("an unchanged edit does nothing", async () => {
    const { projection, pub } = await created();
    const result = await editProjection(config, projection.id, { publisher: pub.publisher, editor: () => {} });
    expect([result.changed, result.projection.hand_edited, pub.inputs.length]).toEqual([false, 0, 1]);
  });

  test("editing an unpublished draft saves it without creating a page", async () => {
    const { projection, pub } = await created({ publish: false });
    const result = await editProjection(config, projection.id, { publisher: pub.publisher, editor: (path) => writeFileSync(path, "new") });
    expect([result.published, result.projection.hand_edited, pub.inputs.length]).toEqual([false, 1, 0]);
  });

  test("refresh refuses hand edits unless forced, then clears the flag", async () => {
    const { projection, author, pub } = await created();
    await editProjection(config, projection.id, { publish: false, editor: (path) => writeFileSync(path, "mine") });
    await expect(refreshProjection(config, projection.id, { runAuthor: author.runAuthor, publisher: pub.publisher })).rejects.toThrow(`projection ${projection.id} has hand edits; use --force to overwrite`);
    expect(author.calls).toHaveLength(1);
    const result = await refreshProjection(config, projection.id, { force: true, runAuthor: author.runAuthor, publisher: pub.publisher });
    expect(result.projection.hand_edited).toBe(0);
    expect(readFileSync(result.projection.source_ref!, "utf8")).toContain("Widget Work");
  });

  test("an edit outside Tack is detected by hash and stays protected after republishing", async () => {
    const { projection, author, pub } = await created();
    writeFileSync(projection.source_ref!, "edited elsewhere");
    const refresh = () => refreshProjection(config, projection.id, { runAuthor: author.runAuthor, publisher: pub.publisher });
    await expect(refresh()).rejects.toThrow("has hand edits");
    const published = await publishProjection(config, projection.id, { publisher: pub.publisher });
    expect(published.projection.hand_edited).toBe(1);
    await expect(refresh()).rejects.toThrow("has hand edits");
    expect(author.calls).toHaveLength(1);
  });

  test("edits made while the author is running are not overwritten", async () => {
    const { projection, pub } = await created();
    const runAuthor = async function* (opts: { prompt: string }) { writeFileSync(projection.source_ref!, "mid-run edit"); yield* fakeAuthor().runAuthor(opts); };
    await expect(refreshProjection(config, projection.id, { runAuthor, publisher: pub.publisher })).rejects.toThrow("has hand edits");
    expect(readFileSync(projection.source_ref!, "utf8")).toBe("mid-run edit");
  });

  test("a linked-only projection can't be edited or republished until refreshed", async () => {
    const session = createSession({});
    const { projection } = linkProjection(config, session.id, "https://claude.ai/artifact/abc");
    await expect(editProjection(config, projection.id, { editor: () => {} })).rejects.toThrow("refresh");
    await expect(publishProjection(config, projection.id)).rejects.toThrow("refresh");
  });

  test("publish refuses content whose format the connection can't take", async () => {
    const { projection } = await created();
    updateProjection(projection.id, { connection: "confluence", kind: "confluence" });
    await expect(publishProjection(config, projection.id)).rejects.toThrow("publishes markdown");
  });
});

describe("link and unlink", () => {
  test("normalizes links", () => {
    for (const url of ["https://claude.ai/artifact/abc", "https://claude.ai/code/artifact/12345678-1234-1234-1234-123456789abc", "https://example.com/page"]) expect(normalizeProjectionLink(`  ${url}  `)).toBe(url);
    for (const url of ["https://claude.ai/chat/abc", "file:///tmp/x.html", "javascript:alert(1)", "", "https://claude.ai/artifact/abc!extra"]) expect(() => normalizeProjectionLink(url)).toThrow();
  });

  test("link picks the owning connection and linking the same URL again returns the existing row", () => {
    const session = createSession({});
    const first = linkProjection(config, session.id, "https://acme.atlassian.net/wiki/spaces/X/pages/1");
    expect([first.existing, first.projection.connection, first.projection.format, first.projection.source_ref]).toEqual([false, "confluence", "markdown", null]);
    const again = linkProjection(config, session.id, " https://acme.atlassian.net/wiki/spaces/X/pages/1 ", { connection: "local" });
    expect([again.existing, again.projection.id]).toEqual([true, first.projection.id]);
    expect(listProjections(session.id)).toHaveLength(1);
  });

  test("an unowned URL needs an explicit connection", () => {
    const session = createSession({});
    expect(() => linkProjection(config, session.id, "https://example.com/x")).toThrow("--connection");
    expect(linkProjection(config, session.id, "https://example.com/x", { connection: "local" }).projection.connection).toBe("local");
    expect(() => linkProjection(config, "missing-session", "https://example.com")).toThrow("Session missing-session not found");
  });

  test("unlink drops the row and keeps the local file", async () => {
    const { session, projection } = await created();
    unlinkProjection(projection.id);
    expect(listProjections(session.id)).toEqual([]);
    expect(readFileSync(projection.source_ref!, "utf8")).toContain("Widget Work");
    expect(() => unlinkProjection(projection.id)).toThrow("not found");
  });

  test("supervisor tools list, link and unlink only this session's projections", async () => {
    const session = createSession({});
    const other = linkProjection(config, createSession({}).id, "https://claude.ai/artifact/other").projection;
    const configSpy = spyOn(configLoad, "loadConfig").mockResolvedValue(config);
    const connect = spyOn(McpServer.prototype, "connect").mockResolvedValue();
    const register = spyOn(McpServer.prototype, "registerTool");
    try {
      await runSupervisorServer(session.id);
      const names = register.mock.calls.map((c) => c[0]);
      expect(names).not.toContain("link_readme");
      const handler = (name: string) => register.mock.calls.find((c) => c[0] === name)![2] as unknown as (args: unknown) => Promise<{ content: { text: string }[] }>;
      const call = async (name: string, args: unknown = {}) => JSON.parse((await handler(name)(args)).content[0]!.text);
      const linked = await call("link_projection", { url: "https://claude.ai/artifact/abc" });
      expect(linked.projection.connection).toBe("claude-artifact");
      expect((await call("list_projections")).projections.map((p: { id: string }) => p.id)).toEqual([linked.projection.id]);
      await expect(handler("unlink_projection")({ projectionId: other.id })).rejects.toThrow("another session");
      await call("unlink_projection", { projectionId: linked.projection.id });
      expect(listProjections(session.id)).toEqual([]);
    } finally { register.mockRestore(); connect.mockRestore(); configSpy.mockRestore(); }
  });
});

describe("connections at runtime", () => {
  const row = { id: "prj_x", connection: "gone", kind: "confluence" as const };
  test("a removed connection falls back to one of the same kind", () => {
    const connections: Connection[] = [{ name: "wiki", kind: "confluence" }];
    expect(connectionFor({ connections }, row).name).toBe("wiki");
  });
  test("a stored name reused by an MCP connection falls back to its publish kind", () => {
    const connections: Connection[] = [{ name: "gone", kind: "mcp" }, { name: "wiki", kind: "confluence" }];
    expect(connectionFor({ connections }, row).name).toBe("wiki");
  });
  test("with no connection of that kind the error names the projection and connection", () => {
    expect(() => connectionFor({ connections: [{ name: "l", kind: "local" }] }, row)).toThrow(/prj_x.*"gone".*confluence/);
  });
});

describe("deprecated tack session readme", () => {
  test("generate creates when there is nothing, else refreshes the most recent projection", () => {
    const session = createSession({});
    expect(planSessionReadme(config, session.id, {})).toEqual({ action: "create" });
    linkProjection(config, session.id, "https://claude.ai/artifact/one");
    const latest = linkProjection(config, session.id, "https://claude.ai/artifact/two").projection;
    expect(planSessionReadme(config, session.id, {})).toEqual({ action: "refresh", projectionId: latest.id });
  });
  test("--to refreshes the latest on that connection, else creates a new projection", () => {
    const session = createSession({});
    const { projection } = linkProjection(config, session.id, "https://claude.ai/artifact/one");
    expect(planSessionReadme(config, session.id, { to: "claude-artifact" })).toEqual({ action: "refresh", projectionId: projection.id });
    expect(planSessionReadme(config, session.id, { to: "google-doc" })).toEqual({ action: "create", connection: "google-doc" });
  });
  test("--link and --unlink map onto link and unlink of the latest", () => {
    const session = createSession({});
    expect(planSessionReadme(config, session.id, { unlink: true })).toEqual({ action: "unlink", projectionId: null });
    expect(planSessionReadme(config, session.id, { link: "https://example.com/x" })).toEqual({ action: "link", url: "https://example.com/x", connection: "local" });
    linkProjection(config, session.id, "https://claude.ai/artifact/one");
    const latest = linkProjection(config, session.id, "https://claude.ai/artifact/two").projection;
    expect(planSessionReadme(config, session.id, { unlink: true })).toEqual({ action: "unlink", projectionId: latest.id });
  });
  test("--to validates the kind and cannot be combined with --link, --unlink or --no-publish", () => {
    expect(readmeArgsConflict({ to: "confluence" })).toBeUndefined();
    expect(readmeArgsConflict({ to: "notion" })).toContain("--to must be one of");
    expect(readmeArgsConflict({ to: "local", link: "https://x" })).toContain("--to can't be combined");
    expect(readmeArgsConflict({ to: "local", unlink: true })).toContain("--to can't be combined");
    expect(readmeArgsConflict({ to: "local", publish: false })).toContain("--to can't be combined");
    expect(readmeArgsConflict({ link: "https://x", unlink: true })).toContain("mutually exclusive");
  });
});

test("detached runs carry the action, target and force flag", () => {
  expect(projectionRunArgs({ action: "create", sessionId: "s", connection: "wiki" })).toEqual(["create", "s", "wiki"]);
  expect(projectionRunArgs({ action: "refresh", sessionId: "s", projectionId: "p", force: true })).toEqual(["refresh", "p", "--force"]);
  expect(projectionRunArgs({ action: "publish", sessionId: "s", projectionId: "p" })).toEqual(["publish", "p"]);
});

describe("publishing runtime", () => {
  test("publisher asks to update the existing artifact", async () => {
    let prompt = "";
    const publisher = claudeArtifactPublisher(config, async function* (opts) {
      prompt = opts.prompt;
      expect(opts.allowTools).toEqual(["Read", "Artifact"]);
      yield { type: "text", text: "ARTIFACT_URL: https://claude.ai/artifact/abc" };
    });
    expect((await publisher.publish({ file: "/tmp/page.html", title: "Page", existingUrl: "https://claude.ai/artifact/abc" })).url).toBe("https://claude.ai/artifact/abc");
    expect(prompt).toContain('action: "read"'); expect(prompt).toContain("url: https://claude.ai/artifact/abc");
  });
  test("Claude allows publishing tools while denying edits", () => {
    const runtime = new ClaudeRuntime() as unknown as { buildCmd(o: unknown): string[] };
    const cmd = runtime.buildCmd({ model, bin: "claude", cwd: "/tmp", logPath: "/tmp/a", readOnly: true, disallowShell: true, allowTools: ["Read", "Artifact"] });
    expect(cmd).toContain("default"); expect(cmd).toContain("Artifact"); expect(cmd.join(" ")).toContain("Bash,Edit,Write");
  });
});

describe("migration from session READMEs", () => {
  test("upgrades the projection migration without copying existing projections again", () => {
    const db = new Database(":memory:");
    try {
      migrate(db);
      db.exec(`DROP TABLE primary_worktree_locks;
        DELETE FROM _migrations WHERE version >= 41;
        INSERT INTO sessions (id, title, status, created_at, updated_at, readme_url)
        VALUES ('s', 'Saved', 'active', 't', 't', 'https://example.com/page');
        INSERT INTO session_projections (id, session_id, connection, kind, format, url, created_at, updated_at)
        VALUES ('p', 's', 'local', 'local', 'html', 'https://example.com/page', 't', 't');`);
      migrate(db);
      expect(db.query("SELECT id FROM session_projections").all()).toEqual([{ id: "p" }]);
      expect(db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'primary_worktree_locks'").get())
        .toEqual({ name: "primary_worktree_locks" });
    } finally { db.close(); }
  });

  test("upgrades a database that applied review-only links as migration 41", () => {
    const db = new Database(":memory:");
    try {
      migrate(db);
      db.exec(`DROP TABLE primary_worktree_locks;
        DELETE FROM _migrations WHERE version >= 42;
        UPDATE _migrations SET name = 'session_pr_review_only' WHERE version = 41;`);
      migrate(db);
      expect(db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'primary_worktree_locks'").get())
        .toEqual({ name: "primary_worktree_locks" });
      expect(db.query("SELECT version, name FROM _migrations WHERE version >= 41 ORDER BY version").all()).toEqual([
        { version: 41, name: "primary_worktree_locks" }, { version: 42, name: "session_pr_review_only" },
        { version: 43, name: "session_pr_author" }, { version: 44, name: "session_supervisor_routed_model" }, { version: 45, name: "remote_mirror" }, { version: 46, name: "remote_request_ids" }, { version: 47, name: "agent_persona_records" }, { version: 48, name: "agent_fix_target" }, { version: 49, name: "run_flags" }, { version: 50, name: "drop_agent_kind" }, { version: 51, name: "session_events" }, { version: 52, name: "agent_placement" }, { version: 53, name: "remove_remote_mirrors" }, { version: 54, name: "fixer_persona" }, { version: 55, name: "remote_run_journal" },
      ]);
    } finally { db.close(); }
  });

  test("upgrades a database that applied the PR author migration as version 42", () => {
    const db = new Database(":memory:");
    try {
      migrate(db);
      db.exec(`ALTER TABLE session_prs DROP COLUMN review_only;
        DELETE FROM _migrations WHERE version >= 43;
        UPDATE _migrations SET name = 'session_pr_author' WHERE version = 42;`);
      migrate(db);
      expect(db.query("SELECT review_only, author_login FROM session_prs").all()).toEqual([]);
      expect(db.query("SELECT version, name FROM _migrations WHERE version >= 42 ORDER BY version").all()).toEqual([
        { version: 42, name: "session_pr_review_only" }, { version: 43, name: "session_pr_author" },
        { version: 44, name: "session_supervisor_routed_model" }, { version: 45, name: "remote_mirror" }, { version: 46, name: "remote_request_ids" }, { version: 47, name: "agent_persona_records" }, { version: 48, name: "agent_fix_target" }, { version: 49, name: "run_flags" }, { version: 50, name: "drop_agent_kind" }, { version: 51, name: "session_events" }, { version: 52, name: "agent_placement" }, { version: 53, name: "remove_remote_mirrors" }, { version: 54, name: "fixer_persona" }, { version: 55, name: "remote_run_journal" },
      ]);
    } finally { db.close(); }
  });

  test("upgrades a database that already applied the primary lock migration as version 40", () => {
    const db = new Database(":memory:");
    try {
      migrate(db);
      db.exec(`DROP TABLE session_projections;
        DELETE FROM _migrations WHERE version >= 41;
        UPDATE _migrations SET name = 'primary_worktree_locks' WHERE version = 40;
        INSERT INTO sessions (id, title, status, created_at, updated_at, readme_url)
        VALUES ('s', 'Saved', 'active', 't', 't', 'https://example.com/page');
        INSERT INTO primary_worktree_locks (session_id, project_name, holder_agent_id, pid, acquired_at, kind)
        VALUES ('s', 'app', 'agent', 123, 't', 'run');`);
      migrate(db);
      expect(db.query("SELECT session_id, url FROM session_projections").all()).toEqual([{ session_id: "s", url: "https://example.com/page" }]);
      expect(db.query("SELECT holder_agent_id FROM primary_worktree_locks").all()).toEqual([{ holder_agent_id: "agent" }]);
      expect(db.query("SELECT version, name FROM _migrations WHERE version >= 40 ORDER BY version").all()).toEqual([
        { version: 40, name: "session_projections" }, { version: 41, name: "primary_worktree_locks" },
        { version: 42, name: "session_pr_review_only" }, { version: 43, name: "session_pr_author" },
        { version: 44, name: "session_supervisor_routed_model" }, { version: 45, name: "remote_mirror" }, { version: 46, name: "remote_request_ids" }, { version: 47, name: "agent_persona_records" }, { version: 48, name: "agent_fix_target" }, { version: 49, name: "run_flags" }, { version: 50, name: "drop_agent_kind" }, { version: 51, name: "session_events" }, { version: 52, name: "agent_placement" }, { version: 53, name: "remove_remote_mirrors" }, { version: 54, name: "fixer_persona" }, { version: 55, name: "remote_run_journal" },
      ]);
      migrate(db);
      expect(db.query("SELECT COUNT(*) AS count FROM session_projections").get()).toEqual({ count: 1 });
    } finally { db.close(); }
  });

  test("upgrades a database that applied the PR author migration as version 40", () => {
    const db = new Database(":memory:");
    try {
      migrate(db);
      db.exec(`DROP TABLE session_projections; DROP TABLE primary_worktree_locks;
        DELETE FROM _migrations WHERE version >= 41;
        UPDATE _migrations SET name = 'session_pr_author' WHERE version = 40;
        INSERT INTO sessions (id, title, status, created_at, updated_at, readme_url)
        VALUES ('s', 'Saved', 'active', 't', 't', 'https://example.com/page');
        INSERT INTO session_prs (id, session_id, url, author_login, created_at, updated_at)
        VALUES ('p', 's', 'https://example.com/pr', 'alice', 't', 't');`);
      migrate(db);
      expect(db.query("SELECT author_login FROM session_prs WHERE id = 'p'").get()).toEqual({ author_login: "alice" });
      expect(db.query("SELECT session_id, url FROM session_projections").all()).toEqual([{ session_id: "s", url: "https://example.com/page" }]);
      expect(db.query("SELECT version, name FROM _migrations WHERE version >= 40 ORDER BY version").all()).toEqual([
        { version: 40, name: "session_projections" }, { version: 41, name: "primary_worktree_locks" },
        { version: 42, name: "session_pr_review_only" }, { version: 43, name: "session_pr_author" },
        { version: 44, name: "session_supervisor_routed_model" }, { version: 45, name: "remote_mirror" }, { version: 46, name: "remote_request_ids" }, { version: 47, name: "agent_persona_records" }, { version: 48, name: "agent_fix_target" }, { version: 49, name: "run_flags" }, { version: 50, name: "drop_agent_kind" }, { version: 51, name: "session_events" }, { version: 52, name: "agent_placement" }, { version: 53, name: "remove_remote_mirrors" }, { version: 54, name: "fixer_persona" }, { version: 55, name: "remote_run_journal" },
      ]);
    } finally { db.close(); }
  });

  test("copies each session's README into one projection and leaves the old columns", () => {
    const db = new Database(":memory:"); migrate(db);
    db.exec("DROP TABLE session_projections; DELETE FROM _migrations WHERE version >= 40");
    const dir = mkdtempSync(join(tmpdir(), "prj-mig-"));
    const md = join(dir, "readme.md"); writeFileSync(md, "# Old\n");
    const cases: [string, string | null, string | null][] = [
      ["art", null, "https://claude.ai/artifact/abc"],
      ["wiki", md, "https://acme.atlassian.net/wiki/spaces/X/pages/1"],
      ["doc", md, "https://docs.google.com/document/d/abc/edit"],
      ["file", join(dir, "gone.html"), "file:///tmp/readme.html"],
      ["other", null, "https://example.com/page"],
      ["draft", md, null],
      ["none", null, null],
    ];
    for (const [id, ref, url] of cases)
      db.prepare("INSERT INTO sessions (id, title, status, created_at, updated_at, readme_ref, readme_url, readme_at) VALUES (?, ?, 'active', 't', 't', ?, ?, ?)").run(id, id, ref, url, ref || url ? "then" : null);
    migrate(db);
    const rows = db.query("SELECT * FROM session_projections").all() as Record<string, unknown>[];
    const by = Object.fromEntries(rows.map((r) => [r.session_id as string, r]));
    expect(rows).toHaveLength(6);
    expect(Object.fromEntries(rows.map((r) => [r.session_id, [r.kind, r.connection, r.format]]))).toEqual({
      art: ["claude-artifact", "claude-artifact", "html"], wiki: ["confluence", "confluence", "markdown"], doc: ["google-doc", "google-doc", "markdown"],
      file: ["local", "local", "html"], other: ["local", "local", "html"], draft: ["local", "local", "markdown"],
    });
    expect([by.wiki!.source_ref, by.wiki!.hand_edited, by.art!.source_ref, by.draft!.url]).toEqual([md, 0, null, null]);
    expect([by.wiki!.content_hash, by.file!.content_hash]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), null]);
    const cols = (db.query("pragma table_info(sessions)").all() as { name: string }[]).map((x) => x.name);
    expect(cols).toEqual(expect.arrayContaining(["readme_ref", "readme_url", "readme_at"]));
    db.close();
  });
});

test("a session with no projections lists none", () => {
  const session = createSession({});
  expect(listSessionProjections(session.id)).toEqual([]);
  expect(() => requireProjection("prj_missing")).toThrow("not found");
});
