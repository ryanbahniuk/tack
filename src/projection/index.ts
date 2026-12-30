import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeProjectionContent, writeProjectionDigest } from "../artifacts/store";
import { modelForRole, resolveModel } from "../config/load";
import type { Connection, TackConfig } from "../config/schema";
import { deleteProjection, findSessionProjectionByUrl, getProjection, getSession, insertProjection, listSessionProjections, updateProjection, type ProjectionRow, type SessionRow } from "../db";
import { trackOperational } from "../ops/cost";
import { LOGS_DIR } from "../paths";
import { connectionFor, connectionOwning, defaultConnection, findConnection, publisherFor, type PagePublisher } from "../publish";
import { parseArtifactUrl } from "../publish/urls";
import { billingSource, routedPricing, resolveModelRuntime, selectRuntime } from "../runtimes";
import type { AgentEvent, RunOptions } from "../runtimes/types";
import { openInEditor } from "../util/editor";
import { nowIso, shortId } from "../util/id";
import { contentHash, hasHandEdits, hasLocalContent, editedOutOfBand } from "./content";
import { buildSessionDigest } from "./digest";
import { authoredTitle, extractProjectionHtml, extractProjectionMarkdown, PROJECTION_DOC_SPEC, PROJECTION_PAGE_SPEC, type ProjectionFormat } from "./spec";

export { hasHandEdits, hasLocalContent } from "./content";
export { buildSessionDigest } from "./digest";

function publisherKind(connection: Connection): import("../publish").PublisherKind {
  if (connection.kind === "mcp") throw new Error(`Connection "${connection.name}" is not a publish destination.`);
  return connection.kind;
}

export interface PublishOptions { publisher?: PagePublisher }
export interface AuthorOptions extends PublishOptions { publish?: boolean; runAuthor?: (opts: RunOptions) => AsyncIterable<AgentEvent> }
export interface ProjectionResult { projection: ProjectionRow; warning?: string }

export function requireProjection(id: string): ProjectionRow {
  const row = getProjection(id);
  if (!row) throw new Error(`Projection ${id} not found`);
  return row;
}

function requireSessionRow(id: string): SessionRow {
  const session = getSession(id);
  if (!session) throw new Error(`Session ${id} not found`);
  return session;
}

async function author(config: TackConfig, session: SessionRow, projectionId: string, connection: Connection, format: ProjectionFormat, runAuthor: AuthorOptions["runAuthor"]): Promise<string> {
  const digest = buildSessionDigest(session);
  const digestFile = writeProjectionDigest(session.id, projectionId, digest);
  const model = connection.model ? resolveModel(config, connection.model) : modelForRole(config, "projection");
  const runtime = selectRuntime(model.runtime);
  const bin = runAuthor ? model.runtime : resolveModelRuntime(config, model).bin;
  mkdirSync(join(LOGS_DIR, session.id), { recursive: true });
  const markdown = format === "markdown";
  let text = "", summary = "";
  for await (const ev of trackOperational((runAuthor ?? ((o) => runtime.run(o)))({
    routedPricing: (id) => routedPricing(id, config.models, billingSource(model)),
    prompt: `${markdown ? PROJECTION_DOC_SPEC : PROJECTION_PAGE_SPEC}\n\n${digest}`, cwd: dirname(digestFile), model, bin, readOnly: true, disallowShell: true, logPath: join(LOGS_DIR, session.id, "projection.log") }), { kind: "projection", sessionId: session.id, model })) {
    if (ev.type === "text") text += ev.text;
    else if (ev.type === "done") summary = ev.summary ?? "";
    else if (ev.type === "error") throw new Error(ev.message);
  }
  return markdown ? extractProjectionMarkdown(text || summary) : extractProjectionHtml(text || summary);
}

async function push(row: ProjectionRow, connection: Connection, publisher: PagePublisher): Promise<ProjectionResult> {
  const file = row.source_ref!;
  try {
    const hash = contentHash(file);
    const existingUrl = row.url && publisher.owns(row.url) ? row.url : null;
    const result = await publisher.publish({ file, title: row.title || "Session summary", description: `Summary of session ${row.session_id}`, existingUrl, sessionId: row.session_id });
    updateProjection(row.id, { connection: connection.name, kind: publisherKind(connection), url: result.url, content_hash: hash, published_at: nowIso(), error: null });
    return { projection: requireProjection(row.id), ...(result.warning ? { warning: result.warning } : {}) };
  } catch (err) {
    updateProjection(row.id, { error: (err as Error).message });
    throw err;
  }
}

export async function createProjection(config: TackConfig, sessionId: string, opts: AuthorOptions & { connection?: string } = {}): Promise<ProjectionResult> {
  const session = requireSessionRow(sessionId);
  const connection = opts.connection ? findConnection(config, opts.connection) : defaultConnection(config);
  const publisher = opts.publisher ?? publisherFor(config, connection);
  const id = shortId("prj");
  const body = await author(config, session, id, connection, publisher.format, opts.runAuthor);
  const file = writeProjectionContent(sessionId, id, publisher.format, body);
  insertProjection({
    id, session_id: sessionId, connection: connection.name, kind: publisherKind(connection), format: publisher.format,
    title: authoredTitle(body, publisher.format) ?? session.title ?? "Session summary",
    source_ref: file, content_hash: contentHash(file), generated_at: nowIso(),
  });
  return opts.publish === false ? { projection: requireProjection(id) } : push(requireProjection(id), connection, publisher);
}

function refuseHandEdits(row: ProjectionRow): void {
  if (hasHandEdits(row)) throw new Error(`projection ${row.id} has hand edits; use --force to overwrite`);
}

export async function refreshProjection(config: TackConfig, projectionId: string, opts: AuthorOptions & { force?: boolean } = {}): Promise<ProjectionResult> {
  const row = requireProjection(projectionId);
  const session = requireSessionRow(row.session_id);
  if (!opts.force) refuseHandEdits(row);
  const connection = connectionFor(config, row);
  const publisher = opts.publisher ?? publisherFor(config, connection);
  const body = await author(config, session, row.id, connection, publisher.format, opts.runAuthor);
  if (!opts.force) refuseHandEdits(requireProjection(row.id));
  const file = writeProjectionContent(row.session_id, row.id, publisher.format, body);
  updateProjection(row.id, {
    connection: connection.name, kind: publisherKind(connection), format: publisher.format,
    title: authoredTitle(body, publisher.format) ?? row.title ?? session.title ?? "Session summary",
    source_ref: file, content_hash: contentHash(file), generated_at: nowIso(), hand_edited: 0, error: null,
  });
  return opts.publish === false ? { projection: requireProjection(row.id) } : push(requireProjection(row.id), connection, publisher);
}

export async function publishProjection(config: TackConfig, projectionId: string, opts: PublishOptions = {}): Promise<ProjectionResult> {
  const row = requireProjection(projectionId);
  if (!hasLocalContent(row)) throw new Error(`projection ${row.id} has no local content to publish; run tack projection refresh ${row.id} first`);
  const connection = connectionFor(config, row);
  const publisher = opts.publisher ?? publisherFor(config, connection);
  if (publisher.format !== row.format) throw new Error(`projection ${row.id} holds ${row.format} content but connection ${connection.name} publishes ${publisher.format}; run tack projection refresh ${row.id}`);
  const edited = editedOutOfBand(row);
  updateProjection(row.id, {
    title: authoredTitle(readFileSync(row.source_ref!, "utf8"), row.format) ?? row.title,
    ...(edited ? { hand_edited: 1, edited_at: nowIso() } : {}),
  });
  return push(requireProjection(row.id), connection, publisher);
}

export async function editProjection(config: TackConfig, projectionId: string, opts: PublishOptions & { publish?: boolean; editor?: (path: string) => void } = {}): Promise<ProjectionResult & { changed: boolean; published: boolean }> {
  const row = requireProjection(projectionId);
  if (!hasLocalContent(row)) throw new Error(`projection ${row.id} has no local content to edit; run tack projection refresh ${row.id} first`);
  const before = contentHash(row.source_ref!);
  (opts.editor ?? openInEditor)(row.source_ref!);
  if (contentHash(row.source_ref!) === before) return { projection: row, changed: false, published: false };
  updateProjection(row.id, { hand_edited: 1, edited_at: nowIso() });
  const projection = requireProjection(row.id);
  if (opts.publish === false || !projection.url) return { projection, changed: true, published: false };
  return { ...(await publishProjection(config, row.id, opts)), changed: true, published: true };
}

export function normalizeProjectionLink(raw: string): string {
  const url = raw.trim();
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error("Projection link must be a valid HTTP or HTTPS URL"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("Projection link must be an HTTP or HTTPS URL");
  if (parsed.hostname === "claude.ai" && parseArtifactUrl(url) !== url) throw new Error("Claude projection link must be an artifact URL");
  return url;
}

export function linkProjection(config: TackConfig, sessionId: string, raw: string, opts: { connection?: string } = {}): { projection: ProjectionRow; existing: boolean } {
  requireSessionRow(sessionId);
  const url = normalizeProjectionLink(raw);
  const present = findSessionProjectionByUrl(sessionId, url);
  if (present) return { projection: present, existing: true };
  const connection = opts.connection ? findConnection(config, opts.connection) : connectionOwning(config, url);
  if (!connection) throw new Error(`No connection owns ${url}; name one with --connection`);
  const id = shortId("prj");
  insertProjection({
    id, session_id: sessionId, connection: connection.name, kind: publisherKind(connection),
    format: connection.kind === "confluence" || connection.kind === "google-doc" ? "markdown" : "html", url,
  });
  return { projection: requireProjection(id), existing: false };
}

export function unlinkProjection(projectionId: string): ProjectionRow {
  const row = requireProjection(projectionId);
  deleteProjection(row.id);
  return row;
}

export function listProjections(sessionId: string): ProjectionRow[] {
  requireSessionRow(sessionId);
  return listSessionProjections(sessionId);
}
