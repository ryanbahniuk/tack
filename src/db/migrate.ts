import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PUBLISHER_KINDS } from "../publish/types";
import { kindOwnsUrl } from "../publish/urls";
import type { Database } from "bun:sqlite";
import { nowIso, shortId } from "../util/id";

interface Migration {
  version: number;
  name: string;
  sql: string;
  postSql?: string;
  run?: (db: Database) => void;
  /** Columns to add only when missing, after `sql` runs. SQLite has no
   * `ADD COLUMN IF NOT EXISTS`; this keeps a re-applied migration (tests rewind
   * `_migrations`) a no-op instead of a "duplicate column" error. */
  addColumns?: Array<{ table: string; column: string; type: string }>;
  /** Reads the legacy `agents.kind` column, which v50 drops. Replaying it after the
   * drop (tests rewind `_migrations`) restores an empty column first. */
  readsAgentKind?: boolean;
}

function copySessionReadmes(db: Database): void {
  const rows = db.prepare(`SELECT id, title, readme_ref, readme_url, readme_at, updated_at FROM sessions WHERE readme_url IS NOT NULL OR readme_ref IS NOT NULL`).all() as Array<{
    id: string; title: string | null; readme_ref: string | null; readme_url: string | null; readme_at: string | null; updated_at: string;
  }>;
  const insert = db.prepare(
    `INSERT INTO session_projections (id, session_id, connection, kind, format, title, source_ref, url, hand_edited, content_hash, generated_at, published_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    const url = row.readme_url;
    const kind = PUBLISHER_KINDS.find((k) => url && kindOwnsUrl(k, url)) ?? "local";
    const at = row.readme_at ?? row.updated_at;
    let hash: string | null = null;
    try { if (row.readme_ref) hash = createHash("sha256").update(readFileSync(row.readme_ref)).digest("hex"); } catch {}
    insert.run(shortId("prj"), row.id, kind, kind, row.readme_ref?.endsWith(".md") ? "markdown" : "html", row.title, row.readme_ref, url, hash, row.readme_ref ? at : null, url ? at : null, at, at);
  }
}

const projectionSchema = `
    CREATE TABLE IF NOT EXISTS session_projections (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      connection TEXT NOT NULL, kind TEXT NOT NULL, format TEXT NOT NULL, title TEXT, source_ref TEXT, url TEXT,
      hand_edited INTEGER NOT NULL DEFAULT 0, content_hash TEXT, error TEXT, generated_at TEXT, edited_at TEXT,
      published_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_projections_session ON session_projections(session_id);
`;

const primaryLockSchema = `
    CREATE TABLE IF NOT EXISTS primary_worktree_locks (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      project_name TEXT NOT NULL,
      holder_agent_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      acquired_at TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('run', 'manual')),
      PRIMARY KEY (session_id, project_name)
    );
  `;

function recoverProjectionMigration(db: Database): void {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_projections'").get();
  if (!table) {
    db.exec(projectionSchema);
    copySessionReadmes(db);
    db.prepare("UPDATE _migrations SET name = 'session_projections' WHERE version = 40 AND name IN ('primary_worktree_locks', 'session_pr_author')").run();
  }
}

/**
 * New Tack's schema. Two entities only — Session and Agent (no Run). Every column
 * that could hold a large blob is a `*_ref` path into the artifacts directory,
 * never inline text, so the DB stays small.
 */
const migrations: Migration[] = [
  {
    version: 1,
    name: "init",
    sql: `
      CREATE TABLE sessions (
        id               TEXT PRIMARY KEY,
        title            TEXT,
        supervisor_model TEXT,              -- model NAME (config handle)
        runtime          TEXT,              -- supervisor runtime: claude | codex
        resume_ref       TEXT,              -- runtime session id, to resume the supervisor
        status           TEXT NOT NULL,     -- active | on_hold | archived (liveness = pid + heartbeat)
        cost             REAL NOT NULL DEFAULT 0,  -- supervisor-conversation cost only
        pid              INTEGER,
        heartbeat_at     TEXT,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL
      );

      CREATE TABLE agents (
        id            TEXT PRIMARY KEY,
        session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        project_name  TEXT NOT NULL,
        worktree_path TEXT,
        branch        TEXT,
        status        TEXT NOT NULL,        -- pending | running | done | failed | stopped
        model         TEXT,                 -- model NAME (config handle)
        runtime       TEXT,                 -- claude | codex
        resume_ref    TEXT,                 -- runtime session id, to resume this agent
        cost          REAL NOT NULL DEFAULT 0,
        cost_source   TEXT,                 -- runtime | pricing
        tokens_input  INTEGER NOT NULL DEFAULT 0,
        tokens_output INTEGER NOT NULL DEFAULT 0,
        cache_read    INTEGER NOT NULL DEFAULT 0,
        cache_write   INTEGER NOT NULL DEFAULT 0,
        pid           INTEGER,
        prompt_ref    TEXT,                 -- file: the spawn prompt
        output_ref    TEXT,                 -- file: the agent's final result
        diff_ref      TEXT,                 -- file: captured diff
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );

      CREATE TABLE shared_context (
        session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        version     INTEGER NOT NULL,
        body_ref    TEXT NOT NULL,          -- file holding the contract body
        authored_by TEXT NOT NULL,          -- 'supervisor' or an agent id
        created_at  TEXT NOT NULL,
        PRIMARY KEY (session_id, version)
      );

      CREATE TABLE amendments (
        id             TEXT PRIMARY KEY,
        session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        proposed_by    TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        proposal_ref   TEXT NOT NULL,       -- file holding the proposal text
        status         TEXT NOT NULL,       -- pending | accepted | rejected
        resolution_ref TEXT,                -- file holding the supervisor's verdict
        created_at     TEXT NOT NULL,
        resolved_at    TEXT
      );

      CREATE TABLE session_prs (
        id           TEXT PRIMARY KEY,
        session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        agent_id     TEXT,                  -- best-effort link to the producing agent
        project_name TEXT,
        number       INTEGER,
        url          TEXT NOT NULL,
        title        TEXT,
        state        TEXT,                  -- open | merged | closed
        head_branch  TEXT,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );

      CREATE INDEX idx_agents_session ON agents(session_id);
      CREATE INDEX idx_amendments_session ON amendments(session_id);
      CREATE INDEX idx_session_prs_session ON session_prs(session_id);
      CREATE UNIQUE INDEX idx_session_prs_url ON session_prs(session_id, url);
    `,
  },
  {
    version: 2,
    name: "session_plan_approval",
    // The plan-approval gate for `spawn_agent`: an attended supervisor must get the
    // human's approval (via `request_plan_approval`) before any agent runs. Null
    // means unapproved; a timestamp means approved. Background (headless) sessions
    // are stamped up front since there is no human in the loop.
    sql: `ALTER TABLE sessions ADD COLUMN plan_approved_at TEXT;`,
  },
  {
    version: 3,
    name: "session_attention",
    // Signals for the derived "needs input" state (see cli/liveness.ts).
    //
    // `awaiting_input_at`/`awaiting_reason` are an EPHEMERAL toggle, not a latch
    // like `plan_approved_at`: set when the supervisor blocks on a human decision
    // (e.g. a plan presented via `request_plan_approval`) and cleared when it proceeds, so it
    // re-arms on every plan iteration. NULL = not currently waiting.
    //
    // `last_seen_at` (session) + `finished_at` (agent) back the "unread completed
    // work" half: an agent that finished after the human last looked at the session
    // is unread. Both NULL until first stamped.
    sql: `
      ALTER TABLE sessions ADD COLUMN awaiting_input_at TEXT;
      ALTER TABLE sessions ADD COLUMN awaiting_reason TEXT;
      ALTER TABLE sessions ADD COLUMN last_seen_at TEXT;
      ALTER TABLE agents ADD COLUMN finished_at TEXT;
    `,
  },
  {
    version: 4,
    name: "agent_activity_failure_coordination",
    // Three features share one migration so the schema moves in a single step:
    //
    //  - Live activity (dashboard): `activity` is a short human label for what the
    //    agent is doing right now (its last tool call), stamped with `activity_at`
    //    so the dashboard can show "… 4s ago". Both NULL until the first tool call.
    //  - Failure legibility + retry: `error` holds the last error message (shown
    //    inline on failed rows instead of only in the output file); `attempt` counts
    //    how many times the runner has (re)started this agent after a transient
    //    failure (0 = first run, never retried).
    //  - Conflict/dependency prediction: `touches` is a JSON array of the files/globs
    //    the supervisor declared this agent will modify (for overlap detection);
    //    `depends_on` is a JSON array of sibling agent ids that must finish before
    //    this one starts (the runner self-gates on them). Both NULL = undeclared.
    sql: `
      ALTER TABLE agents ADD COLUMN activity TEXT;
      ALTER TABLE agents ADD COLUMN activity_at TEXT;
      ALTER TABLE agents ADD COLUMN error TEXT;
      ALTER TABLE agents ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agents ADD COLUMN touches TEXT;
      ALTER TABLE agents ADD COLUMN depends_on TEXT;
    `,
  },
  {
    version: 5,
    name: "session_jira_tickets",
    // Session-scoped Jira tracking, the sibling of `session_prs`. The supervisor links
    // keys it is working on, and the dashboard refreshes title/status
    // read-only through the configured Atlassian MCP server. Keyed by
    // (session, key) so re-linking or a status refresh upserts in place; a ticket
    // can be tracked by several sessions independently. `status` is the workflow
    // name as Jira shows it ("In Review"); `status_category` is Jira's stable
    // new|indeterminate|done bucket, which is what we color/roll up on since
    // workflow names vary per project. Cascades with the session like the PRs do.
    sql: `
      CREATE TABLE session_jira_tickets (
        id              TEXT PRIMARY KEY,
        session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        agent_id        TEXT,               -- best-effort link to the agent working it
        key             TEXT NOT NULL,      -- e.g. ABC-123 (uppercased)
        url             TEXT,               -- <siteUrl>/browse/<key>, when jira is configured
        title           TEXT,
        status          TEXT,               -- workflow status name, e.g. "In Progress"
        status_category TEXT,               -- new | indeterminate | done
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        UNIQUE (session_id, key)
      );

      CREATE INDEX idx_session_jira_tickets_session ON session_jira_tickets(session_id);
    `,
  },
  {
    version: 6,
    name: "pr_watch",
    // PR watch (see src/prwatch/watch.ts): a per-session background process polls
    // the session's open PRs, and on new review feedback or a merge conflict spawns a
    // `pr_fix` agent, then pushes its commits and replies on GitHub.
    //
    //  - `session_prs` gains the polled GitHub status: `mergeable` (MERGEABLE |
    //    CONFLICTING | UNKNOWN — UNKNOWN means GitHub hasn't computed it yet, so the
    //    watcher just retries next tick), the `base_branch` a conflict is resolved
    //    against, the `head_sha` last seen, and `checked_at` (last successful poll).
    //  - `sessions.pr_watch_pid` is the watcher process, so the dashboard / open_pr
    //    can tell whether one is already running and lifecycle can SIGTERM it.
    //  - `agents.kind` distinguishes a normal agent (NULL) from a `pr_fix` agent, and
    //    `session_pr_id` ties a fix agent to the PR it's fixing. `post_fixed_at` is the
    //    watcher's idempotency latch for a fix agent's post-fix step (push + replies):
    //    once stamped, the step never re-runs, so Tack can't double-push or
    //    double-post — even for a conflict-only run that has no feedback rows to latch on.
    //  - `pr_feedback` is one row per GitHub comment Tack has taken in as input. The
    //    comment body and Tack's reply live on disk (`body_ref` / `reply_ref`), never
    //    inline. UNIQUE(session_pr_id, source_id) is what makes "already seen"
    //    durable: a comment is ingested once, whatever happens to it afterwards.
    //    `in_reply_to` is the root comment id of a review thread, because GitHub's
    //    replies endpoint only accepts a thread's top-level comment. `author_is_bot`
    //    is captured at ingest (gh's bot shapes vary) so a reply never @-mentions — and
    //    thereby re-summons — a review bot.
    sql: `
      ALTER TABLE session_prs ADD COLUMN mergeable TEXT;
      ALTER TABLE session_prs ADD COLUMN base_branch TEXT;
      ALTER TABLE session_prs ADD COLUMN head_sha TEXT;
      ALTER TABLE session_prs ADD COLUMN checked_at TEXT;
      ALTER TABLE sessions ADD COLUMN pr_watch_pid INTEGER;
      ALTER TABLE agents ADD COLUMN kind TEXT;
      ALTER TABLE agents ADD COLUMN session_pr_id TEXT;
      ALTER TABLE agents ADD COLUMN post_fixed_at TEXT;

      CREATE TABLE pr_feedback (
        id            TEXT PRIMARY KEY,
        session_pr_id TEXT NOT NULL REFERENCES session_prs(id) ON DELETE CASCADE,
        source_id     TEXT NOT NULL,        -- GitHub comment/review id
        source_kind   TEXT NOT NULL,        -- review_thread | review | issue_comment
        author        TEXT,
        author_is_bot INTEGER NOT NULL DEFAULT 0, -- 1 = bot/app account (still feedback)
        url           TEXT,
        path          TEXT,                 -- review_thread only
        line          INTEGER,              -- review_thread only
        in_reply_to   TEXT,                 -- review_thread: the thread's root comment id
        body_ref      TEXT,                 -- file: the comment body
        fix_agent_id  TEXT,                 -- the pr_fix agent handling it (NULL = unassigned)
        decision      TEXT NOT NULL DEFAULT 'pending', -- pending | fixed | declined | not_applicable | blocked | failed
        reply_ref     TEXT,                 -- file: the agent's reply text
        reply_url     TEXT,                 -- the posted reply on GitHub
        created_at    TEXT NOT NULL,
        handled_at    TEXT,                 -- when Tack finished with it (replied / gave up)
        UNIQUE (session_pr_id, source_id)
      );

      CREATE INDEX idx_pr_feedback_pr ON pr_feedback(session_pr_id);
      CREATE INDEX idx_pr_feedback_agent ON pr_feedback(fix_agent_id);
      CREATE INDEX idx_agents_session_pr ON agents(session_pr_id);
    `,
  },
  {
    version: 7,
    name: "pr_merged_at",
    // Keep merge activity on its actual day rather than the latest refresh day.
    sql: `ALTER TABLE session_prs ADD COLUMN merged_at TEXT;`,
  },
  {
    version: 8,
    name: "agent_interrupted_at",
    // Archive remembers which agents to relaunch when the session is restored.
    sql: `ALTER TABLE agents ADD COLUMN interrupted_at TEXT;`,
  },
  {
    version: 9,
    name: "session_usage",
    // Historical supervisor usage is unknown and remains zero; no backfill.
    sql: `
      ALTER TABLE sessions ADD COLUMN tokens_input INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN tokens_output INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN cache_read INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN cache_write INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 10,
    name: "session_code_version_and_turn",
    sql: `
      ALTER TABLE sessions ADD COLUMN supervisor_code_version TEXT;
      ALTER TABLE sessions ADD COLUMN pr_watch_code_version TEXT;
      ALTER TABLE sessions ADD COLUMN supervisor_turn_started_at TEXT;
    `,
  },
  {
    version: 11,
    name: "agent_fix_outcome",
    // Runtime completion precedes the watcher's push; NULL preserves legacy rows.
    sql: `
      ALTER TABLE agents ADD COLUMN fix_outcome TEXT;
      ALTER TABLE agents ADD COLUMN fix_pushed_sha TEXT;
    `,
  },
  {
    version: 12,
    name: "agent_fix_origin",
    // Legacy NULL origins count as automatic runs for the anti-loop cap.
    sql: `
      ALTER TABLE agents ADD COLUMN fix_origin TEXT;
    `,
  },
  {
    version: 13,
    name: "agent_continuation",
    // Persist the active turn and baseline so detached retries and archive restore
    // never silently restart a continuation from its original assignment.
    sql: `
      ALTER TABLE agents ADD COLUMN continues_agent_id TEXT;
      ALTER TABLE agents ADD COLUMN continuation_prompt_ref TEXT;
      ALTER TABLE agents ADD COLUMN continuation_started_at TEXT;
      ALTER TABLE agents ADD COLUMN diff_base TEXT;
    `,
  },
  {
    version: 14,
    name: "session_config_version",
    sql: `
      ALTER TABLE sessions ADD COLUMN supervisor_config_version TEXT;
      ALTER TABLE sessions ADD COLUMN pr_watch_config_version TEXT;
    `,
  },
  {
    version: 15,
    name: "agent_personas",
    // Reports stay on disk; the row records the lens, target and report reference.
    sql: `
      ALTER TABLE agents ADD COLUMN persona TEXT;
      ALTER TABLE agents ADD COLUMN reviews_agent_id TEXT;
      ALTER TABLE agents ADD COLUMN review_ref TEXT;
    `,
  },
  {
    version: 16,
    name: "session_pr_ready_promoted",
    // A human returning a promoted PR to draft must not trigger another promotion.
    sql: `ALTER TABLE session_prs ADD COLUMN ready_promoted_at TEXT;`,
  },
  { version: 17, name: "session_pr_fix_enabled", sql: `ALTER TABLE sessions ADD COLUMN pr_fix_enabled INTEGER NOT NULL DEFAULT 1;` },
  {
    version: 18,
    name: "session_summary",
    // A durable local record of what a session did, so a later supervisor can learn
    // from it (`search_past_sessions` / `read_past_session`). `summary_ref` is the
    // composed markdown summary (rewritten each time `open_pr` succeeds) and
    // `summary_at` when that last happened; `session_prs.body_ref` is the PR
    // description the supervisor wrote. NULL = written before this existed — readers
    // compose a summary on the fly instead, so there is no backfill.
    sql: `
      ALTER TABLE sessions ADD COLUMN summary_ref TEXT;
      ALTER TABLE sessions ADD COLUMN summary_at TEXT;
      ALTER TABLE session_prs ADD COLUMN body_ref TEXT;
    `,
  },
  {
    version: 19,
    name: "pr_fix_runs",
    // A PR's `pr_fix` agent row is requeued for later fix runs, so one row no longer
    // means one run. `pr_fix_runs` is the per-run history: one row per fix spawn
    // (new or reused agent), finished when post-fix latches. The daily anti-loop cap
    // counts these, not agent rows, so reuse can't dodge it; origin NULL is legacy
    // and counts as automatic. Backfill one run per existing fix agent, with a
    // deterministic id so a re-applied migration (tests rewind `_migrations`) is a
    // no-op. `session_pr_id` mirrors the agent's and is nullable for odd legacy rows.
    sql: `
      CREATE TABLE IF NOT EXISTS pr_fix_runs (
        id            TEXT PRIMARY KEY,
        agent_id      TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        session_pr_id TEXT,
        origin        TEXT,                 -- auto | supervisor | NULL (legacy = auto)
        created_at    TEXT NOT NULL,
        finished_at   TEXT,                 -- post-fix latch time; NULL while in flight
        outcome       TEXT,                 -- AgentFixOutcome; NULL until post-fix / legacy
        pushed_sha    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pr_fix_runs_pr ON pr_fix_runs(session_pr_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_pr_fix_runs_agent ON pr_fix_runs(agent_id);
      INSERT OR IGNORE INTO pr_fix_runs (id, agent_id, session_pr_id, origin, created_at, finished_at, outcome, pushed_sha)
        SELECT 'fr_' || id, id, session_pr_id, fix_origin, created_at, post_fixed_at, fix_outcome, fix_pushed_sha
          FROM agents WHERE kind = 'pr_fix';
    `,
    readsAgentKind: true,
  },
  { version: 20, name: "pr_dependencies", sql: `
    CREATE TABLE IF NOT EXISTS pr_dependencies (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      downstream_pr_id TEXT NOT NULL REFERENCES session_prs(id) ON DELETE CASCADE,
      upstream_pr_id TEXT NOT NULL REFERENCES session_prs(id), ecosystem TEXT NOT NULL, package TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting_merge', merge_sha TEXT, merged_at TEXT, release_tag TEXT,
      released_version TEXT, feedback_id TEXT REFERENCES pr_feedback(id), created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, detail TEXT, UNIQUE(downstream_pr_id, upstream_pr_id)
    );
  ` },
  {
    version: 21,
    name: "session_pr_linked_at",
    // `link_pr` adopts an existing GitHub PR into a session. `linked_at` marks such
    // rows (NULL = Tack opened it via `open_pr` / discovery): only linked rows may be
    // unlinked, and summaries say "linked" rather than "opened" for them.
    sql: ``,
    addColumns: [{ table: "session_prs", column: "linked_at", type: "TEXT" }],
  },
  { version: 22, name: "boot_links", sql: `
    CREATE TABLE IF NOT EXISTS boot_links (
      lock TEXT PRIMARY KEY, session_id TEXT NOT NULL, agent_id TEXT, project_name TEXT NOT NULL,
      worktree_path TEXT, pid INTEGER, plan_path TEXT, log_path TEXT, status TEXT NOT NULL,
      error TEXT, started_at TEXT, updated_at TEXT
    );
  ` },
  { version: 23, name: "session_readme", sql: ``, addColumns: [
    { table: "sessions", column: "readme_ref", type: "TEXT" },
    { table: "sessions", column: "readme_url", type: "TEXT" },
    { table: "sessions", column: "readme_at", type: "TEXT" },
  ] },
  { version: 24, name: "pr_feedback_baselined_at", sql: ``, postSql: `
    UPDATE pr_feedback SET baselined_at = handled_at
      WHERE decision = 'not_applicable' AND fix_agent_id IS NULL AND reply_ref IS NULL
        AND reply_url IS NULL AND handled_at IS NOT NULL AND handled_at = created_at
        AND session_pr_id IN (SELECT id FROM session_prs WHERE linked_at IS NOT NULL);
  `, addColumns: [{ table: "pr_feedback", column: "baselined_at", type: "TEXT" }] },
  // Per-PR auto-fix switch, ANDed with `sessions.pr_fix_enabled` by the watcher so
  // the human can silence one noisy PR without pausing the rest. Hold/unhold stay
  // session-level and never touch it. Defaults on, so existing PRs keep fixing.
  { version: 25, name: "session_pr_fix_enabled", sql: ``, addColumns: [
    { table: "session_prs", column: "pr_fix_enabled", type: "INTEGER NOT NULL DEFAULT 1" },
  ] },
  // Last-polled CI and review signals for the dashboard; NULL until the watcher polls.
  { version: 26, name: "session_pr_ci_review", sql: ``, addColumns: [
    { table: "session_prs", column: "ci_status", type: "TEXT" },
    { table: "session_prs", column: "review_status", type: "TEXT" },
  ] },
  { version: 27, name: "jira_watch", sql: ``, addColumns: [
    { table: "sessions", column: "jira_watch_pid", type: "INTEGER" },
    { table: "sessions", column: "jira_watch_code_version", type: "TEXT" },
    { table: "sessions", column: "jira_watch_config_version", type: "TEXT" },
    { table: "sessions", column: "jira_check_claimed_at", type: "TEXT" },
    { table: "session_jira_tickets", column: "check_name", type: "TEXT" },
    { table: "session_jira_tickets", column: "check_at", type: "TEXT" },
    { table: "session_jira_tickets", column: "check_result", type: "TEXT" },
    { table: "session_jira_tickets", column: "check_reason", type: "TEXT" },
    { table: "session_jira_tickets", column: "check_ref", type: "TEXT" },
    { table: "session_jira_tickets", column: "check_marker", type: "TEXT" },
  ] },
  { version: 28, name: "session_awaiting_detail", sql: ``, addColumns: [
    { table: "sessions", column: "awaiting_detail", type: "TEXT" },
    { table: "sessions", column: "plan_feedback", type: "TEXT" },
  ] },
  { version: 29, name: "session_awaiting_summary", sql: ``, addColumns: [
    { table: "sessions", column: "awaiting_summary", type: "TEXT" },
  ] },
  { version: 30, name: "operational_runs", sql: `
    CREATE TABLE IF NOT EXISTS operational_runs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      session_id TEXT,
      ref TEXT,
      model TEXT,
      cost REAL NOT NULL DEFAULT 0,
      cost_source TEXT,
      tokens_input INTEGER NOT NULL DEFAULT 0,
      tokens_output INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_write INTEGER NOT NULL DEFAULT 0,
      ok INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS operational_runs_created ON operational_runs(created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS operational_runs_ref ON operational_runs(kind, ref) WHERE ref IS NOT NULL;
  ` },
  { version: 31, name: "session_first_prompt_at", sql: ``, addColumns: [
    { table: "sessions", column: "first_prompt_at", type: "TEXT" },
  ], postSql: `UPDATE sessions SET first_prompt_at = created_at WHERE first_prompt_at IS NULL;` },
  // One pr_fix record per PR now carries every run, so per-run runtime/model/lineage
  // and the run's error live on the run row. NULL = recorded before this existed.
  { version: 32, name: "pr_fix_run_details", sql: ``, addColumns: [
    { table: "pr_fix_runs", column: "runtime", type: "TEXT" },
    { table: "pr_fix_runs", column: "model", type: "TEXT" },
    { table: "pr_fix_runs", column: "lineage", type: "TEXT" },
    { table: "pr_fix_runs", column: "error", type: "TEXT" },
  ] },
  { version: 33, name: "session_documents", sql: `
    CREATE TABLE IF NOT EXISTS session_documents (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      source TEXT NOT NULL,
      title TEXT,
      mime TEXT,
      size_bytes INTEGER,
      local_ref TEXT,
      added_by TEXT NOT NULL,
      announced_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(session_id, source)
    );
    CREATE INDEX IF NOT EXISTS session_documents_session ON session_documents(session_id);
  ` },
  { version: 34, name: "connector_runs", sql: `
    CREATE TABLE IF NOT EXISTS connector_runs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      connector TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL, model TEXT, runtime TEXT,
      task_ref TEXT, output_ref TEXT, transcript_ref TEXT, cost REAL NOT NULL DEFAULT 0, cost_source TEXT,
      tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
      error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS connector_runs_session ON connector_runs(session_id);
  `, addColumns: [{ table: "sessions", column: "plan_ref", type: "TEXT" }] },
  { version: 35, name: "boot_worker_pids", sql: ``, addColumns: [{ table: "boot_links", column: "worker_pids", type: "TEXT" }] },
  { version: 36, name: "session_archived_at", sql: ``, addColumns: [
    { table: "sessions", column: "archived_at", type: "TEXT" },
  ], postSql: `UPDATE sessions SET archived_at = updated_at WHERE status = 'archived' AND archived_at IS NULL;` },
  { version: 37, name: "jira_ticket_start", sql: ``, addColumns: [
    { table: "session_jira_tickets", column: "start_result", type: "TEXT" },
    { table: "session_jira_tickets", column: "start_reason", type: "TEXT" },
    { table: "session_jira_tickets", column: "start_at", type: "TEXT" },
  ] },
  { version: 38, name: "agent_routed_model", sql: ``, addColumns: [{ table: "agents", column: "routed_model", type: "TEXT" }] },
  { version: 39, name: "todos", sql: `
    CREATE TABLE IF NOT EXISTS todos (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, body_ref TEXT NOT NULL,
      position INTEGER NOT NULL, session_id TEXT, promoted_at TEXT,
      completed_at TEXT, completed_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS todos_open_position ON todos (completed_at, position);
  ` },
  { version: 40, name: "session_projections", sql: projectionSchema, run: copySessionReadmes },
  { version: 41, name: "primary_worktree_locks", sql: primaryLockSchema, run: recoverProjectionMigration },
  { version: 42, name: "session_pr_review_only", sql: primaryLockSchema, run: (db) => {
    db.prepare("UPDATE _migrations SET name = 'primary_worktree_locks' WHERE version = 41 AND name = 'session_pr_review_only'").run();
  }, addColumns: [{ table: "session_prs", column: "review_only", type: "INTEGER NOT NULL DEFAULT 0" }] },
  { version: 43, name: "session_pr_author", sql: ``, addColumns: [
    { table: "session_prs", column: "author_login", type: "TEXT" },
    { table: "session_prs", column: "review_only", type: "INTEGER NOT NULL DEFAULT 0" },
  ], run: (db) => {
    db.prepare("UPDATE _migrations SET name = 'session_pr_review_only' WHERE version = 42 AND name = 'session_pr_author'").run();
  } },
  { version: 44, name: "session_supervisor_routed_model", sql: ``, addColumns: [{ table: "sessions", column: "supervisor_routed_model", type: "TEXT" }] },
  // Mirrors live apart from the local tables, so no local watcher, restart, prune or delete
  // path can act on another host's rows, and ids only need to be unique per origin_host.
  { version: 45, name: "remote_mirror", sql: `
    CREATE TABLE IF NOT EXISTS remote_hosts (
      name TEXT PRIMARY KEY, status TEXT NOT NULL, last_seen_at TEXT, sync_error TEXT,
      tack_version TEXT, protocol_version INTEGER, remote_host_name TEXT, remote_tack_home TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mirror_sessions (
      origin_host TEXT NOT NULL, id TEXT NOT NULL, mirror INTEGER NOT NULL DEFAULT 1 CHECK (mirror = 1),
      title TEXT, status TEXT NOT NULL, runtime TEXT, supervisor_model TEXT, cost REAL NOT NULL DEFAULT 0,
      live INTEGER NOT NULL DEFAULT 0, working INTEGER NOT NULL DEFAULT 0, awaiting_reason TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
      last_seen_at TEXT NOT NULL, sync_error TEXT, orphaned_at TEXT, children_version TEXT,
      PRIMARY KEY (origin_host, id)
    );
    CREATE TABLE IF NOT EXISTS mirror_agents (
      origin_host TEXT NOT NULL, session_id TEXT NOT NULL, id TEXT NOT NULL,
      mirror INTEGER NOT NULL DEFAULT 1 CHECK (mirror = 1),
      project_name TEXT NOT NULL, kind TEXT, status TEXT NOT NULL, display_status TEXT NOT NULL,
      model TEXT, runtime TEXT, branch TEXT, cost REAL NOT NULL DEFAULT 0,
      activity TEXT, activity_at TEXT, error TEXT, attempt INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT,
      PRIMARY KEY (origin_host, session_id, id),
      FOREIGN KEY (origin_host, session_id) REFERENCES mirror_sessions(origin_host, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS mirror_prs (
      origin_host TEXT NOT NULL, session_id TEXT NOT NULL, id TEXT NOT NULL,
      mirror INTEGER NOT NULL DEFAULT 1 CHECK (mirror = 1),
      project_name TEXT, number INTEGER, url TEXT NOT NULL, title TEXT, state TEXT, head_branch TEXT,
      ci_status TEXT, review_status TEXT, mergeable TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (origin_host, session_id, id),
      FOREIGN KEY (origin_host, session_id) REFERENCES mirror_sessions(origin_host, id) ON DELETE CASCADE
    );
  `, addColumns: [{ table: "sessions", column: "supervisor_routed_model", type: "TEXT" }], run: (db) => {
    db.prepare("UPDATE _migrations SET name = 'session_supervisor_routed_model' WHERE version = 44 AND name = 'remote_mirror'").run();
  } },
  { version: 46, name: "remote_request_ids", sql: "", addColumns: [{ table: "sessions", column: "client_request_id", type: "TEXT" }],
    postSql: "CREATE UNIQUE INDEX IF NOT EXISTS sessions_client_request_id ON sessions(client_request_id) WHERE client_request_id IS NOT NULL" },
  { version: 47, name: "agent_persona_records", sql: "", addColumns: [
    { table: "agents", column: "persona", type: "TEXT" },
    { table: "agents", column: "workspace_type", type: "TEXT" },
  ], postSql: `
    UPDATE agents SET workspace_type = kind WHERE kind IN ('manual', 'screenshot');
    UPDATE agents SET persona = 'builder' WHERE kind IS NULL OR kind = 'pr_fix';
    UPDATE agents SET fix_origin = 'auto' WHERE kind = 'pr_fix' AND fix_origin IS NULL;
  `, readsAgentKind: true },
  { version: 48, name: "agent_fix_target", sql: "", addColumns: [
    { table: "agents", column: "fix_target_pr_id", type: "TEXT" },
  ], postSql: `
    UPDATE agents SET fix_target_pr_id = session_pr_id WHERE kind = 'pr_fix';
    UPDATE agents SET fix_origin = NULL
      WHERE kind = 'pr_fix' AND fix_origin = 'auto'
        AND (SELECT origin FROM pr_fix_runs WHERE agent_id = agents.id ORDER BY created_at DESC, rowid DESC LIMIT 1) IS NULL
        AND EXISTS (SELECT 1 FROM pr_fix_runs WHERE agent_id = agents.id);
  `, readsAgentKind: true },
  { version: 49, name: "run_flags", sql: `
    CREATE TABLE IF NOT EXISTS run_flags (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      severity TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      resolved_at TEXT NULL
    );
  ` },
  { version: 50, name: "drop_agent_kind", sql: "", readsAgentKind: true, run: (db) => {
    db.exec(`
      UPDATE agents SET workspace_type = kind WHERE kind IN ('manual', 'screenshot') AND workspace_type IS NULL;
      UPDATE agents SET persona = NULL WHERE workspace_type IS NOT NULL;
      UPDATE agents SET fix_target_pr_id = session_pr_id WHERE kind = 'pr_fix' AND fix_target_pr_id IS NULL AND workspace_type IS NULL;
      UPDATE agents SET fix_target_pr_id = NULL WHERE kind IN ('review', 'manual', 'screenshot') OR workspace_type IS NOT NULL;
      UPDATE agents SET persona = 'builder' WHERE persona IS NULL AND workspace_type IS NULL AND (kind IS NULL OR kind = 'pr_fix');
    `);
    db.exec("ALTER TABLE agents DROP COLUMN kind");
  } },
  { version: 51, name: "session_events", sql: `
    CREATE TABLE IF NOT EXISTS session_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK (source IN ('agent', 'supervisor', 'amendment', 'shared_context', 'pr_feedback', 'pr_fix_run', 'ops')),
      agent_id TEXT NULL,
      type TEXT NOT NULL CHECK (type IN ('prompt', 'tool_call', 'tool_result', 'text', 'output', 'diff', 'status', 'denial', 'message')),
      summary TEXT NOT NULL,
      body_ref TEXT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_events_session_id ON session_events(session_id, id);
    CREATE TABLE IF NOT EXISTS session_feed_cursors (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_id, name)
    );
  `, addColumns: [{ table: "run_flags", column: "excerpt_ref", type: "TEXT" }] },
  { version: 52, name: "agent_placement", sql: "", addColumns: [
    { table: "agents", column: "placement", type: "TEXT CHECK (placement IN ('local', 'remote'))" },
    { table: "agents", column: "placement_host", type: "TEXT" },
    { table: "agents", column: "placement_reason", type: "TEXT" },
    { table: "agents", column: "remote_worktree_path", type: "TEXT" },
  ] },
  { version: 53, name: "remove_remote_mirrors", sql: `
    DROP TABLE IF EXISTS mirror_agents;
    DROP TABLE IF EXISTS mirror_prs;
    DROP TABLE IF EXISTS mirror_sessions;
  ` },
  { version: 54, name: "fixer_persona", sql: `UPDATE agents SET persona = 'fixer' WHERE fix_target_pr_id IS NOT NULL AND workspace_type IS NULL` },
  { version: 55, name: "watch_ownership", sql: "", addColumns: [
    { table: "session_prs", column: "watch_host", type: "TEXT" },
    { table: "session_jira_tickets", column: "watch_host", type: "TEXT" },
    { table: "agents", column: "origin_host", type: "TEXT" },
    { table: "session_events", column: "origin_host", type: "TEXT" },
    { table: "session_events", column: "origin_id", type: "INTEGER" },
  ], postSql: `
    CREATE INDEX IF NOT EXISTS agents_origin_host ON agents(origin_host);
    CREATE UNIQUE INDEX IF NOT EXISTS session_events_origin ON session_events(origin_host, origin_id)
      WHERE origin_host IS NOT NULL AND origin_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS remote_watch_cursors (
      host TEXT PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0, host_epoch TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS watch_snapshots (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      watch_epoch INTEGER NOT NULL, snapshot_hash TEXT NOT NULL, snapshot_ref TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS watch_handoffs (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      host TEXT NOT NULL, epoch INTEGER NOT NULL, state TEXT NOT NULL, error TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS box_change_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, pk TEXT NOT NULL, op TEXT NOT NULL, at TEXT NOT NULL
    );
  `, run: (db) => {
    for (const table of ["session_prs", "pr_feedback", "pr_fix_runs", "pr_dependencies", "agents", "session_jira_tickets", "run_flags", "session_events", "operational_runs"]) {
      for (const [operation, row] of [["INSERT", "NEW"], ["UPDATE", "NEW"], ["DELETE", "OLD"]] as const) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS box_change_${table}_${operation.toLowerCase()} AFTER ${operation} ON ${table}
          WHEN EXISTS (SELECT 1 FROM watch_snapshots)
          BEGIN INSERT INTO box_change_log (tbl, pk, op, at) VALUES ('${table}', ${row}.id, '${operation.toLowerCase()}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END`);
      }
    }
  } },
];

/** Applies any pending migrations in a single transaction. */
export function migrate(db: Database): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS _migrations (
       version    INTEGER PRIMARY KEY,
       name       TEXT NOT NULL,
       applied_at TEXT NOT NULL
     )`,
  );
  const row = db.prepare(`SELECT MAX(version) AS v FROM _migrations`).get() as {
    v: number | null;
  };
  const current = row.v ?? 0;
  const pending = migrations
    .filter((m) => m.version > current)
    .sort((a, b) => a.version - b.version);
  if (pending.length === 0) return;

  const record = db.prepare(
    `INSERT INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)`,
  );
  db.transaction(() => {
    for (const m of pending) {
      if (m.readsAgentKind) {
        const cols = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
        if (!cols.some((col) => col.name === "kind")) db.exec("ALTER TABLE agents ADD COLUMN kind TEXT");
      }
      const existingPersonas = m.version === 47
        ? db.prepare("SELECT id, persona FROM agents WHERE kind IS NULL AND persona IS NOT NULL").all() as Array<{ id: string; persona: string }>
        : [];
      if (m.sql.trim()) db.exec(m.sql);
      for (const c of m.addColumns ?? []) {
        const cols = db.prepare(`PRAGMA table_info(${c.table})`).all() as Array<{ name: string }>;
        if (!cols.some((col) => col.name === c.column)) db.exec(`ALTER TABLE ${c.table} ADD COLUMN ${c.column} ${c.type}`);
      }
      if (m.postSql?.trim()) db.exec(m.postSql);
      if (existingPersonas.length) {
        const restorePersona = db.prepare("UPDATE agents SET persona = ? WHERE id = ?");
        for (const row of existingPersonas) restorePersona.run(row.persona, row.id);
      }
      m.run?.(db);
      record.run(m.version, m.name, nowIso());
    }
  })();
}
