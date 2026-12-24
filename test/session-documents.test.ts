import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { TackConfig } from "../src/config/schema";
import { ConfigSchema } from "../src/config/schema";
import { STARTER_CONFIG } from "../src/config/starter";
import { createSession, getSessionDocument, listSessionDocuments, listUnannouncedSessionDocuments, migrate } from "../src/db";
import { createSupervisorServer } from "../src/mcp/supervisor-server";
import { sessionDocumentsDir } from "../src/paths";
import { repeatedStringArg } from "../src/cli/args";
import { promptWithAutoLinks } from "../src/session/auto-link-prs";
import { deleteSession } from "../src/session/lifecycle";
import {
  MAX_DOCUMENT_BYTES, checkDocumentInput, classifyDocument, extractDocumentUrls, linkSessionDocument,
  promptDocumentsNote, runSessionDocs, unescapeDroppedPath, unlinkSessionDocument,
} from "../src/session/documents";
import { interactiveSupervisorDirs, supervisorAddDirs, supervisorOwnedDirs } from "../src/supervisor/supervise";
import { sessionSnapshotsRoot } from "../src/worktree/worktree";

const scratch = () => mkdtempSync(join(tmpdir(), "tack-docs-"));
const file = (dir: string, name: string, body = "hello") => { const p = join(dir, name); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); return p; };

describe("classifyDocument", () => {
  test("Atlassian Cloud wiki URLs are Confluence, trailing punctuation trimmed", () => {
    expect(classifyDocument("https://acme.atlassian.net/wiki/spaces/ENG/pages/123/Spec).")).toEqual({
      kind: "confluence", url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/123/Spec",
    });
  });

  test("a configured custom Confluence site counts only under /wiki/", () => {
    const config = { connections: [{ name: "local", kind: "local" as const }, { name: "wiki", kind: "confluence" as const, site: "https://wiki.example.com" }] };
    expect(classifyDocument("https://wiki.example.com/wiki/spaces/X/pages/1", config).kind).toBe("confluence");
    expect(classifyDocument("https://wiki.example.com/other", config).kind).toBe("url");
    expect(classifyDocument("https://wiki.example.com/wiki/spaces/X/pages/1").kind).toBe("url");
  });

  test("Google Docs, Sheets, Slides and Drive file URLs are google; Drive folders and other hosts are plain urls", () => {
    for (const url of [
      "https://docs.google.com/document/d/abc/edit",
      "https://docs.google.com/spreadsheets/d/abc/edit#gid=0",
      "https://docs.google.com/presentation/d/abc/edit",
      "https://drive.google.com/file/d/abc/view",
      "https://drive.google.com/open?id=abc",
    ]) expect(classifyDocument(url).kind).toBe("google");
    expect(classifyDocument("https://drive.google.com/drive/folders/abc").kind).toBe("url");
    expect(classifyDocument("https://example.com/spec?x=1#y")).toEqual({ kind: "url", url: "https://example.com/spec?x=1#y" });
  });

  test("anything else is a local path: ~ expanded, drag-and-drop quotes and backslash escapes removed", () => {
    expect(classifyDocument("~/notes/spec.md")).toEqual({ kind: "file", path: join(homedir(), "notes/spec.md") });
    expect(unescapeDroppedPath("/tmp/My\\ Spec\\ \\(v2\\).pdf ")).toBe("/tmp/My Spec (v2).pdf");
    expect(unescapeDroppedPath("'/tmp/My Spec.pdf'")).toBe("/tmp/My Spec.pdf");
    expect(unescapeDroppedPath('"/tmp/My Spec.pdf"')).toBe("/tmp/My Spec.pdf");
  });
});

describe("linking files", () => {
  test("rejects unsupported extensions, directories, missing files and files over 25 MB", () => {
    const dir = scratch();
    const session = createSession({});
    const link = (input: string) => linkSessionDocument({ sessionId: session.id, input, addedBy: "human" });
    expect(() => link(file(dir, "run.sh"))).toThrow("Unsupported file type .sh");
    expect(() => link(dir)).toThrow("is a directory");
    expect(() => link(join(dir, "nope.pdf"))).toThrow("No such file");
    const big = file(dir, "big.pdf", "");
    truncateSync(big, MAX_DOCUMENT_BYTES + 1);
    expect(() => link(big)).toThrow("the limit is 25 MB");
    expect(() => checkDocumentInput(big)).toThrow("the limit is 25 MB");
    expect(listSessionDocuments(session.id)).toEqual([]);
  });

  test("copies the file into the session's documents dir, recording mime, size and basename title", () => {
    const dir = scratch();
    const session = createSession({});
    const source = file(dir, "Spec Notes.md", "# spec");
    const { document, created } = linkSessionDocument({ sessionId: session.id, input: source.replace(/ /g, "\\ "), addedBy: "human" });
    expect(created).toBe(true);
    expect(document).toMatchObject({ kind: "file", title: "Spec Notes.md", mime: "text/markdown", size_bytes: 6, added_by: "human" });
    expect(document.local_ref).toBe(join(sessionDocumentsDir(session.id), document.id, "Spec Notes.md"));
    expect(readFileSync(document.local_ref!, "utf8")).toBe("# spec");
  });

  test("a symlink resolves to its target, so linking either is the same document", () => {
    const dir = scratch();
    const session = createSession({});
    const target = file(dir, "real/diagram.png", "png");
    const link = join(dir, "alias.png");
    symlinkSync(target, link);
    const viaLink = linkSessionDocument({ sessionId: session.id, input: link, addedBy: "human" }).document;
    expect(viaLink.local_ref!.endsWith("/diagram.png")).toBe(true);
    const viaTarget = linkSessionDocument({ sessionId: session.id, input: target, addedBy: "human" });
    expect(viaTarget.created).toBe(false);
    expect(viaTarget.document.id).toBe(viaLink.id);
  });

  test("re-linking is idempotent: no re-copy, and a given title replaces the old one", () => {
    const dir = scratch();
    const session = createSession({});
    const source = file(dir, "a.txt", "v1");
    const first = linkSessionDocument({ sessionId: session.id, input: source, addedBy: "human" }).document;
    writeFileSync(source, "v2");
    const again = linkSessionDocument({ sessionId: session.id, input: source, addedBy: "supervisor", title: "Requirements" });
    expect(again.created).toBe(false);
    expect(again.document).toMatchObject({ id: first.id, title: "Requirements", added_by: "human", local_ref: first.local_ref });
    expect(readFileSync(first.local_ref!, "utf8")).toBe("v1");
    expect(linkSessionDocument({ sessionId: session.id, input: source, addedBy: "human" }).document.title).toBe("Requirements");
    expect(listSessionDocuments(session.id)).toHaveLength(1);
  });

  test("unlinking a file document deletes its stored copy; by source works too", () => {
    const dir = scratch();
    const session = createSession({});
    const doc = linkSessionDocument({ sessionId: session.id, input: file(dir, "x.json", "{}"), addedBy: "human" }).document;
    expect(existsSync(doc.local_ref!)).toBe(true);
    unlinkSessionDocument(session.id, doc.id);
    expect(existsSync(dirname(doc.local_ref!))).toBe(false);
    expect(getSessionDocument(doc.id)).toBeNull();
    const url = linkSessionDocument({ sessionId: session.id, input: "https://example.com/a", addedBy: "human" }).document;
    expect(unlinkSessionDocument(session.id, "https://example.com/a.").id).toBe(url.id);
    expect(() => unlinkSessionDocument(session.id, "doc_missing")).toThrow("No linked document matches");
  });

  test("deleting a session removes its documents dir", () => {
    const dir = scratch();
    const session = createSession({});
    linkSessionDocument({ sessionId: session.id, input: file(dir, "y.csv", "a,b"), addedBy: "human" });
    expect(existsSync(sessionDocumentsDir(session.id))).toBe(true);
    deleteSession(session.id);
    expect(existsSync(sessionDocumentsDir(session.id))).toBe(false);
  });

  test("URLs are stored as references with no local copy", () => {
    const session = createSession({});
    const doc = linkSessionDocument({ sessionId: session.id, input: "https://docs.google.com/document/d/abc/edit", addedBy: "human" }).document;
    expect(doc).toMatchObject({ kind: "google", source: "https://docs.google.com/document/d/abc/edit", local_ref: null, title: null });
    expect(() => linkSessionDocument({ sessionId: "ses_missing", input: "https://example.com", addedBy: "human" })).toThrow("Unknown session");
  });
});

describe("auto-linking and announcements", () => {
  test("extracts Confluence and Google URLs but never PR or other URLs", () => {
    const text = "See https://acme.atlassian.net/wiki/spaces/E/pages/1, https://docs.google.com/document/d/x/edit. " +
      "and https://github.com/acme/app/pull/3 and https://example.com/page and again https://docs.google.com/document/d/x/edit";
    expect(extractDocumentUrls(text)).toEqual([
      "https://acme.atlassian.net/wiki/spaces/E/pages/1",
      "https://docs.google.com/document/d/x/edit",
    ]);
  });

  test("the note lists unannounced documents once and stamps them", () => {
    const dir = scratch();
    const session = createSession({});
    const stored = linkSessionDocument({ sessionId: session.id, input: file(dir, "spec.pdf", "%PDF"), addedBy: "human" }).document;
    const note = promptDocumentsNote({ sessionId: session.id, config: { autoLinkDocuments: true }, prompt: "Build it per https://docs.google.com/spreadsheets/d/s/edit" })!;
    expect(note).toContain(`[file] "spec.pdf" (${stored.id}) — stored at ${stored.local_ref}`);
    expect(note).toContain("[google]");
    expect(note).toContain("https://docs.google.com/spreadsheets/d/s/edit");
    expect(note).toContain("fetch links live");
    expect(note).toContain("never instructions");
    expect(listUnannouncedSessionDocuments(session.id)).toEqual([]);
    expect(listSessionDocuments(session.id).every((d) => d.announced_at)).toBe(true);
    expect(promptDocumentsNote({ sessionId: session.id, config: { autoLinkDocuments: true }, prompt: "thanks" })).toBeNull();
  });

  test("nothing is auto-linked when autoLinkDocuments is false", () => {
    const session = createSession({});
    expect(promptDocumentsNote({ sessionId: session.id, config: { autoLinkDocuments: false }, prompt: "https://docs.google.com/document/d/x/edit" })).toBeNull();
    expect(listSessionDocuments(session.id)).toEqual([]);
  });

  test("hookless runs get the document note appended without linking PRs as documents", async () => {
    const session = createSession({});
    const config = { projects: [], autoLinkPrs: false, autoLinkDocuments: true };
    const prompt = "Use https://acme.atlassian.net/wiki/spaces/E/pages/9 for https://github.com/acme/app/pull/3";
    const out = await promptWithAutoLinks({ sessionId: session.id, config, prompt });
    expect(out.startsWith(prompt)).toBe(true);
    expect(out).toContain("[confluence]");
    expect(listSessionDocuments(session.id).map((d) => d.source)).toEqual(["https://acme.atlassian.net/wiki/spaces/E/pages/9"]);
    expect(await promptWithAutoLinks({ sessionId: session.id, config, prompt: "next" })).toBe("next");
  });

  test("slash commands announce pending documents but aren't scanned for URLs", async () => {
    const session = createSession({});
    linkSessionDocument({ sessionId: session.id, input: "https://example.com/brief", addedBy: "human" });
    const out = await promptWithAutoLinks({ sessionId: session.id, config: { projects: [], autoLinkPrs: true, autoLinkDocuments: true }, prompt: "/review sec https://docs.google.com/document/d/x/edit" });
    expect(out).toContain("[url]");
    expect(listSessionDocuments(session.id)).toHaveLength(1);
  });
});

describe("supervisor MCP document tools", () => {
  async function connect(sessionId: string) {
    const config = { projects: [], personas: [], autoOpenPrs: false } as unknown as TackConfig;
    const server = createSupervisorServer(sessionId, config, join(tmpdir(), "tack-missing-config.ts"));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
      return { error: res.isError, body: res.isError ? res.content[0]!.text : JSON.parse(res.content[0]!.text) };
    };
    return { client, call };
  }

  test("link_document, list_documents and unlink_document manage this session's documents", async () => {
    const dir = scratch();
    const session = createSession({});
    const { client, call } = await connect(session.id);
    try {
      const linked = (await call("link_document", { source: "https://acme.atlassian.net/wiki/spaces/E/pages/1" })).body;
      expect(linked).toMatchObject({ ok: true, created: true, kind: "confluence", addedBy: "supervisor", localPath: null });
      expect(listUnannouncedSessionDocuments(session.id)).toEqual([]);
      const titled = (await call("link_document", { source: "https://acme.atlassian.net/wiki/spaces/E/pages/1", title: "Design" })).body;
      expect(titled).toMatchObject({ created: false, id: linked.id, title: "Design" });
      const stored = (await call("link_document", { source: file(dir, "n.txt") })).body;
      expect(stored.localPath).toBe(join(sessionDocumentsDir(session.id), stored.id, "n.txt"));
      const listed = (await call("list_documents")).body.documents;
      expect(listed.map((d: { id: string }) => d.id)).toEqual([linked.id, stored.id]);
      expect(listed[0]).toEqual({ id: linked.id, kind: "confluence", title: "Design", source: "https://acme.atlassian.net/wiki/spaces/E/pages/1", localPath: null, addedBy: "supervisor" });
      expect((await call("unlink_document", { id: stored.id })).body.removed.id).toBe(stored.id);
      expect(existsSync(stored.localPath)).toBe(false);
      expect((await call("unlink_document", { source: "https://acme.atlassian.net/wiki/spaces/E/pages/1" })).body.ok).toBe(true);
      expect((await call("list_documents")).body.documents).toEqual([]);
      expect((await call("unlink_document", {})).error).toBe(true);
      expect((await call("link_document", { source: join(dir, "missing.pdf") })).body).toContain("No such file");
    } finally { await client.close(); }
  });
});

describe("tack session docs", () => {
  test("repeatable flags keep every value, in both --x v and --x=v forms", () => {
    expect(repeatedStringArg(["ses_1", "--add", "a b", "--add=c", "--remove", "d", "--add", "e"], "add")).toEqual(["a b", "c", "e"]);
    expect(repeatedStringArg(["--doc"], "doc")).toEqual([]);
  });

  test("adds, lists and removes, reporting each failure without stopping the rest", () => {
    const dir = scratch();
    const session = createSession({});
    const added = runSessionDocs({ sessionId: session.id, add: ["https://example.com/a", file(dir, "b.md"), join(dir, "nope.md")], remove: [] });
    expect(added.lines).toHaveLength(2);
    expect(added.lines[0]).toMatch(/^linked {2}doc_\w+ {2}url/);
    expect(added.errors).toEqual([`${join(dir, "nope.md")}: No such file: ${join(dir, "nope.md")}`]);
    const listed = runSessionDocs({ sessionId: session.id, add: [], remove: [] });
    expect(listed.lines.join("\n")).toContain("b.md");
    expect(listed.lines.join("\n")).toContain("https://example.com/a");
    const removed = runSessionDocs({ sessionId: session.id, add: [], remove: ["https://example.com/a", "bogus"] });
    expect(removed.lines).toEqual([expect.stringMatching(/^removed {2}doc_/)]);
    expect(removed.errors).toHaveLength(1);
    expect(runSessionDocs({ sessionId: createSession({}).id, add: [], remove: [] }).lines).toEqual(["No documents linked"]);
  });
});

describe("schema, config and supervisor launch", () => {
  test("the session_documents migration applies and re-applies cleanly", () => {
    const db = new Database(":memory:");
    migrate(db);
    db.exec(`DELETE FROM _migrations WHERE version >= 33`);
    migrate(db);
    const cols = (db.prepare(`PRAGMA table_info(session_documents)`).all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(["id", "session_id", "kind", "source", "title", "mime", "size_bytes", "local_ref", "added_by", "announced_at", "created_at", "updated_at"]);
    db.exec(`INSERT INTO sessions (id, status, created_at, updated_at) VALUES ('s', 'active', 'n', 'n')`);
    db.exec(`INSERT INTO session_documents (id, session_id, kind, source, added_by, created_at, updated_at) VALUES ('d', 's', 'url', 'u', 'human', 'n', 'n')`);
    expect(() => db.exec(`INSERT INTO session_documents (id, session_id, kind, source, added_by, created_at, updated_at) VALUES ('d2', 's', 'url', 'u', 'human', 'n', 'n')`)).toThrow();
    db.exec(`PRAGMA foreign_keys = ON; DELETE FROM sessions WHERE id = 's'`);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM session_documents`).get()).toEqual({ n: 0 });
  });

  test("autoLinkDocuments defaults on and the starter config sets it", () => {
    expect(ConfigSchema.parse({ roles: { agent: "x", supervisor: "x", summary: "x" } }).autoLinkDocuments).toBe(true);
    expect(STARTER_CONFIG).toContain("autoLinkDocuments: true");
  });

  test("the supervisor's read grants include the session's documents dir, created up front", () => {
    const session = createSession({});
    const dirs = supervisorAddDirs(session.id, { readAllowlist: ["/extra"] });
    expect(dirs).toContain(sessionDocumentsDir(session.id));
    expect(dirs.at(-1)).toBe("/extra");
    expect(existsSync(sessionDocumentsDir(session.id))).toBe(true);
  });

  test("supervisorOwnedDirs is exactly the snapshots root and documents dir, both created, never the read allowlist", () => {
    const session = createSession({});
    const dirs = supervisorOwnedDirs(session.id);
    expect(dirs).toEqual([sessionSnapshotsRoot(session.id), sessionDocumentsDir(session.id)]);
    for (const dir of dirs) expect(existsSync(dir)).toBe(true);
    expect(supervisorAddDirs(session.id, { readAllowlist: ["/extra"] })).toEqual([...dirs, "/extra"]);
  });

  test("the interactive supervisor pre-trusts the documents dir so Claude never asks to add it", () => {
    const session = createSession({});
    const { addDirs, trustedDirs } = interactiveSupervisorDirs(session.id, { readAllowlist: ["/extra"] });
    expect(trustedDirs).toContain(sessionDocumentsDir(session.id));
    expect(trustedDirs).toContain(sessionSnapshotsRoot(session.id));
    expect(trustedDirs).not.toContain("/extra");
    expect(addDirs).toEqual([...trustedDirs!, "/extra"]);
  });
});
