import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { getDb, getWatchSnapshot, insertSharedContextVersion } from "../db";
import type { WatchAck } from "../remote/duty-exec";
import { ARTIFACTS_DIR } from "../paths";
import { readStoredSnapshot, type StoredWatchSnapshot } from "./overlay";
import { BOX_WATCH_MARKER, snapshotHash, type WatchConfigSnapshot, type WatchSessionFrame } from "./snapshot";

type Row = Record<string, unknown>;

const SESSION_COLUMNS = ["id", "title", "supervisor_model", "runtime", "status", "cost", "plan_approved_at", "pr_fix_enabled", "archived_at", "created_at", "updated_at"];
const REF_COLUMNS: Record<string, string[]> = { session_prs: ["body_ref"], pr_feedback: ["body_ref", "reply_ref"], session_jira_tickets: ["check_ref"] };

const tableColumns = (table: string): Set<string> => new Set((getDb().prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name));

export function artifactPath(rel: string): string {
  const clean = normalize(rel);
  if (isAbsolute(clean) || clean === ".." || clean.startsWith("../") || clean.startsWith("..\\")) throw new Error(`artifact path ${rel} escapes the artifacts directory`);
  return join(ARTIFACTS_DIR, clean);
}

function upsert(table: string, row: Row, { overwrite }: { overwrite: boolean }): void {
  const known = tableColumns(table);
  const cols = Object.keys(row).filter(c => known.has(c));
  const update = cols.filter(c => c !== "id");
  const conflict = overwrite && update.length ? `DO UPDATE SET ${update.map(c => `${c} = excluded.${c}`).join(", ")}` : "DO NOTHING";
  getDb().prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT(id) ${conflict}`)
    .run(...cols.map(c => (row[c] ?? null) as string | number | null));
}

function withRefs(table: string, row: Row): Row {
  const next: Row = { ...row };
  for (const column of REF_COLUMNS[table] ?? []) {
    const rel = next[column];
    next[column] = typeof rel === "string" && rel ? artifactPath(rel) : null;
  }
  return next;
}

function write(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf8");
  return path;
}

/**
 * Applies a laptop's `watch_session` on the box in one transaction: a shadow session and the
 * rows the box will own. A lower epoch is refused; an equal one refreshes only laptop-owned
 * state (shadow session, contract, snapshot) so a replayed handoff never overwrites what the box has since done.
 */
export async function applyWatchSession(frame: WatchSessionFrame, ensureProject: (project: { name: string; repo: string; description: string }) => Promise<string>): Promise<WatchAck> {
  const existing = getWatchSnapshot(frame.sessionId);
  const refuse = (reason: string): WatchAck => ({ sessionId: frame.sessionId, watchEpoch: existing?.watch_epoch ?? 0, snapshotHash: existing?.snapshot_hash ?? "", projectPaths: {}, refused: reason });
  if (existing && existing.watch_epoch > frame.watchEpoch) return refuse(`stale epoch ${frame.watchEpoch}; this devbox holds epoch ${existing.watch_epoch}`);
  const hash = snapshotHash(frame);
  if (existing && existing.watch_epoch === frame.watchEpoch && existing.snapshot_hash === hash) {
    return { sessionId: frame.sessionId, watchEpoch: frame.watchEpoch, snapshotHash: hash, projectPaths: readStoredSnapshot(frame.sessionId)?.projectPaths ?? {} };
  }
  const config = frame.config as unknown as WatchConfigSnapshot;
  const projectPaths: Record<string, string> = {};
  for (const project of config.projects) projectPaths[project.name] = await ensureProject({ name: project.name, repo: project.repo, description: project.description });

  for (const artifact of frame.artifacts) write(artifactPath(artifact.rel), artifact.content);
  const dir = join(ARTIFACTS_DIR, "watch", frame.sessionId);
  const snapshotRef = write(join(dir, "snapshot.json"), JSON.stringify({ config, projectPaths } satisfies StoredWatchSnapshot));
  write(join(dir, "evidence.json"), JSON.stringify(frame.evidence ?? null));

  const db = getDb();
  const refused = db.transaction((): string | null => {
    const current = getWatchSnapshot(frame.sessionId);
    if (current && current.watch_epoch > frame.watchEpoch) return `stale epoch ${frame.watchEpoch}; this devbox holds epoch ${current.watch_epoch}`;
    const fresh = !current || current.watch_epoch < frame.watchEpoch;
    upsert("sessions", Object.fromEntries(SESSION_COLUMNS.filter(c => c in frame.session).map(c => [c, frame.session[c]])), { overwrite: true });
    for (const version of frame.contract) {
      insertSharedContextVersion({ sessionId: frame.sessionId, version: version.version, bodyRef: version.bodyRef ? artifactPath(version.bodyRef) : "", authoredBy: version.authoredBy, createdAt: version.createdAt });
    }
    for (const pr of frame.prs) upsert("session_prs", { ...withRefs("session_prs", pr), session_id: frame.sessionId, watch_host: pr.watch_host ? BOX_WATCH_MARKER : null }, { overwrite: fresh });
    for (const item of frame.feedback) upsert("pr_feedback", withRefs("pr_feedback", item), { overwrite: fresh });
    const present = (id: unknown) => db.prepare("SELECT 1 FROM session_prs WHERE id = ?").get(id as string) !== null;
    for (const dep of frame.dependencies) if (present(dep.downstream_pr_id) && present(dep.upstream_pr_id)) upsert("pr_dependencies", { ...dep, session_id: frame.sessionId }, { overwrite: fresh });
    for (const ticket of frame.jiraTickets) upsert("session_jira_tickets", { ...withRefs("session_jira_tickets", ticket), session_id: frame.sessionId, watch_host: BOX_WATCH_MARKER }, { overwrite: fresh });
    db.prepare(
      `INSERT INTO watch_snapshots (session_id, watch_epoch, snapshot_hash, snapshot_ref, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET watch_epoch = excluded.watch_epoch, snapshot_hash = excluded.snapshot_hash, snapshot_ref = excluded.snapshot_ref, updated_at = excluded.updated_at`,
    ).run(frame.sessionId, frame.watchEpoch, hash, snapshotRef, new Date().toISOString());
    return null;
  })();
  if (refused) return refuse(refused);
  return { sessionId: frame.sessionId, watchEpoch: frame.watchEpoch, snapshotHash: hash, projectPaths };
}
