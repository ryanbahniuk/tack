# Contributing to Tack

Guidance for anyone — human or agent — working on **Tack itself**. For the full
architecture, design decisions, and rationale, read **[SPEC.md](./SPEC.md)**; this
file is the day-to-day contributor guide and points there for anything deeper.
What each agent kind can do and how it is sandboxed is in **[GUARDRAILS.md](./GUARDRAILS.md)**.

## What Tack is (one line)

A runtime-neutral supervisor that drives Claude Code (`claude`), the Codex CLI
(`codex`) and, for headless runs only, Grok Build (`grok`) as interchangeable "runtimes" to plan and coordinate parallel coding work
in isolated git worktrees. See SPEC.md §1–§3 for the model (Supervisor + Agents).

## Stack & setup

- **Bun + TypeScript.** React + Ink for the dashboard. `@modelcontextprotocol/sdk`
  for the MCP servers. `citty` for the CLI, `zod` for config, `picocolors` for
  output. No build step — Bun runs `.ts`/`.tsx` directly.

```bash
bun install
bun run typecheck        # tsc --noEmit — keep this green
bun run ./bin/tack.ts --help
TACK_HOME=$(mktemp -d)/tack bun run ./bin/tack.ts init   # scratch home for testing
```

Always run against a throwaway `TACK_HOME` when testing so you don't touch a real
`~/.tack`. Tack uses distinct filenames (`config.ts`, `state.db`) so it can share
the `~/.tack` root with another CLI without collision — don't reintroduce
collisions (SPEC §7).

## Repo layout

```
bin/tack.ts              CLI entry (citty) + hidden __mcp / __supervisor-mcp / __run-agent
src/config/              schema, load, starter template
src/remote/              remote hosts over SSH: protocol (allowlist, version check), mcp-server (`__remote-mcp`, read-only), client (one per host, backoff), mirror (read-only cache), preflight (`tack host add|check`, shared readiness rule `preflightOk`)
src/serve/               `tack host serve`: readiness report (`--check`), the foreground duties loop (signals, lifecycle logs), `serve.pid` (`pidfile.ts`) and the detached daemon with `stop`/`status`/`reload` (`daemon.ts`)
src/duties/              index.ts (background duties: PR/Jira refresh + watcher restarts, monitors, base cache, remote mirror polling), lock.ts (`duties.lock` pid lock, `startExclusiveDuties`)
src/boot/                session worktree boot recipes, execution, locks, and `boot.dependsOn` closure (dependencies.ts; dependency checkouts of the default branch under `<worktrees>/<session>/deps/<project>`)
src/db/                  connection, migrate (schema), repositories, index
src/runtimes/            types (Runtime/AgentEvent), claude.ts, codex.ts, grok.ts, proc.ts, pricing.ts, pricing-sync.ts (models.dev), resolve.ts, install.ts
src/mcp/                 coordination-server.ts (agents), supervisor-server.ts (supervisor: spawn/continue/touches/dependsOn, check_conflicts)
src/agent/               execute.ts (prepare/run + activity/error), continue.ts (pre-PR continuation), detached.ts (background runner, dependency self-gate + retry)
src/supervisor/          supervise.ts (runner), context.ts (system context), conflicts.ts (overlap/collision detection), write-guard.ts (publishable-page write scope)
src/context/build.ts     per-agent context file
src/context/user-guidance.ts  launch-time personal guidance injection
src/worktree/            session-scoped worktrees, background base cache, git-env.ts (non-prompting env for Tack's network git), supervisor snapshots (syncSnapshot) + PR branch nomenclature; prune.ts (`tack prune`: leaked refs of deleted sessions)
src/projects/            prs.ts (gh-based PR discovery + PR-watch fetch/normalize/reply), jira.ts (ticket status and watcher writes via the Atlassian MCP), summarize.ts (auto-describe a repo)
src/jirawatch/           watch.ts (per-session Jira watcher) + completion.ts
src/monitor/             runner.ts (per-session `tack __monitor`: event-feed passes, ensure/spawn) + supervisor-feed.ts (Claude supervisor transcript tail)
src/prwatch/             watch.ts (per-session PR watcher: poll, spawn pr_fix agents, push + reply, promote drafts), prompt.ts
src/todo/                global to-do persistence, reconciliation, promotion and status
src/session/lifecycle.ts stop / archive / delete
src/session/edit.ts      worktree editor target resolution + post-edit Git summary
src/session/manual.ts    manual workspaces (kind "manual"; scratch / PR workspaces): project resolution, creation, live diff, at-risk check, discard
src/session/shell.ts     workspace shells: T picker options, banner/exit notice, $SHELL hand-off, `session shell` target resolution
src/projection/          session projections: digest, authoring specs, create/refresh/edit/publish/link (index.ts), detached runner, `session readme` alias mapping
src/publish/             connection resolution + pluggable publishers: local, Claude Artifact, Confluence, Google Doc (connector.ts: shared headless claude run + PUBLISHED_URL/PRIVATE parsing)
src/session/review.ts    human-requested persona review startup
src/session/screenshot.ts verify_pr startup (open session PR with boot config → attended verification session)
src/screenshot/          screenshot sessions: session.ts (attended Claude in Chrome spec, tmux launch, wrapper + finalize), url.ts (localhost guard), boot.ts (boot_app + health wait), attach.ts, publish.ts (gh upload + PR body section), tools.ts (MCP registration)
src/session/pr-fix.ts    session and per-PR auto-fix toggles
src/session/link-pr.ts   link_pr / unlink_pr: adopt an existing GitHub PR (baseline its feedback (fix_pr reopens live comments automatically; sourceId or URL in prompt revisits one (a named review comment reopens even if already handled, so fix_pr can post replies), skipExisting skips unrelated comments), latch readiness)
src/session/auto-link-prs.ts  autoLinkPrs: link PR URLs from the human's messages (prompt hook / before launch)
src/session/documents.ts session documents: classify/link/unlink (URLs as refs, files copied to documents/<session>/), autoLinkDocuments + announcement note
src/session/refresh.ts   stale detection, refresh guards + supervisor/watcher restart
src/session/restart.ts user-initiated process restart + agent revive
src/process/version.ts   memoized identity of the running Tack source or binary
src/cli/                 dashboard.tsx (entry points + re-exported helpers), liveness.ts
src/cli/views/           one Ink component per dashboard view; actions.tsx (menus, pickers, confirmations), data.ts (snapshot), format.tsx
src/dashboard/           launcher.ts (attach loop; runs duties via the lock), handoff*.ts, host.ts (what a view may ask of tmux), layout.ts, state.ts (shared file), tmux-session.ts
src/artifacts/store.ts   refs → files (the DB only stores paths)
```

## Conventions (please keep)

- **Shell out; don't reimplement.** Integrate runtimes only via their headless
  CLIs. No SDKs, no reaching into their native session stores. This is the core
  bet — see SPEC §2.
- **DB holds refs, not blobs.** Anything large (prompts, outputs, diffs, context)
  goes through `src/artifacts/store.ts` and is referenced by path. Never add an
  inline-text column.
- **One normalized event stream.** All runtime output becomes `AgentEvent`
  (`src/runtimes/types.ts`). Keep the supervisor and dashboard runtime-agnostic —
  no `if (runtime === "claude")` outside the adapters.
- **Repo `CLAUDE.md`/`AGENTS.md` are sacred.** Tack injects its own context via
  session-scoped files by path; it must never write to a project's checked-in
  guidance files.
- **Comment the "why," match surrounding density.** Dense doc-comments explain
  intent and non-obvious decisions, as in the existing files.
- **Cost:** trust claude's `total_cost_usd`; compute codex and grok from tokens × pricing.
  Models without pricing report no cost — keep that guardrail (SPEC §5).
- **Git:** never commit unless explicitly asked.
- **Guardrails doc:** when you change a permission posture, sandbox setting, tool
  allow/deny list or approval gate, update GUARDRAILS.md.

## Common extensions

- **Add a persona:** add `{ name, description, model? }` to `personas` in the user's
  `config.ts`. Reviews run only when the human explicitly requests one. Persona models are required; reviews prefer a model different from the author.

- **Add a model:** add an entry to `models` in the user's `config.ts` (key,
  provider, name, version, runtime, id, optional effort/pricing) and assign roles to
  it. Each role accepts a key or non-empty list, e.g. `summary: ["gpt-6.1-sol", "opus-5"]`.
  Loading normalizes roles to distinct `string[]`; use `modelForRole` for a uniform
  random pick or `roleModelKeys` for membership. One key always uses that model.
  Supervisor picks persist for the session (including resume), agent picks persist
  at spawn, and summary calls pick each time. No code change. Codex models are discovered live: `tack models sync` adds
  what `codex debug models` reports for the signed-in account and prunes the rest
  (re-pinning affected roles). For claude, which can't list models, add it to
  `MODEL_CATALOG` (`src/runtimes/catalog.ts`) to make it discoverable — sync adds
  catalog models for whichever runtimes resolve to a working binary (and then
  fills codex pricing from models.dev). A runtime opts into live discovery by
  implementing `Runtime.listModels`. The same listing gates spawns:
  `checkModelOffered` (`src/runtimes/availability.ts`, cached per runtime per
  process) refuses `spawn_agent`, and makes `tack runtimes
  doctor` warn when a model isn't offered. Long-lived launchers hand their runtime/model preflight to detached runners; missing or mismatched handoffs fall back to the runner check. An unknown listing never blocks.
- **Add a runtime (e.g. Bedrock):** add the kind to `RuntimeKind`
  (`src/config/schema.ts`), implement `Runtime` in `src/runtimes/`, wire it in
  `selectRuntime` (`src/runtimes/index.ts`), handle its `bin`/version in
  `resolve.ts`, and add its install package to `PACKAGE` in `install.ts` (or make
  the install path a no-op if it isn't a package-manager install). Keep it behind
  the `AgentEvent` contract.
- **Edit config programmatically:** use `prepareConfigChange` / `commitConfigChange`
  (`src/config/mutate.ts`, behind ops `read_config` / `preview_config_update` / `update_config`): segment paths,
  raw-authored edits, temp-file `loadConfig` validation, hash-checked atomic rename,
  redaction and computed-secret guards, and access warnings in the preview. Block writers in
  `src/config/edit.ts` rewrite one top-level property via `replaceTopLevelProperty`.
- **Add a supervisor capability:** add a tool to
  `src/mcp/supervisor-server.ts` and document it in the supervisor context
  (`src/supervisor/context.ts`).
- **Change the schema:** append a migration in `src/db/migrate.ts` (never edit an
  applied one) and update `src/db/repositories.ts`.

## PR readiness

`open_pr` forces drafts by default (`draftPrs: true`); false honors the tool's
`draft` argument. PR watch (`prWatch.enabled`, default true) auto-promotes once
with `prWatch.autoReady` (default true): mergeable, no busy fix or outstanding
feedback, explicit handled decisions/replies for non-CI items, and settled green
current-head CI. Every poll fetches checks (whatever `fixCi` says) and persists
`session_prs.ci_status` / `review_status` for the dashboard badges; fetch failures
block promotion and keep the last `ci_status`, and zero checks is green. The durable `session_prs.ready_promoted_at`
latch respects a human's later return to draft. Keep readiness and CI ingestion
on the same pending/failing predicates; promotion failures retry next tick. Per-session
`pr_fix_enabled` controls automatic fix spawning independently of promotion; each
`session_prs.pr_fix_enabled` narrows it to one PR (effective = session && PR). Hold/unhold
touch only the session flag. The dashboard's `p` PR actions menu runs open/copy/poll/
review/auto-fix on all of a session's PRs or one, and `s` squashes a single PR onto its base.

## Dashboard views

`tack dashboard` is a tmux session whose panes attach to one `tack-view-<name>` session
per view (SPEC §11). Views are separate processes: share anything another view must see
through `updateState` (`src/dashboard/state.ts`), never React state. Views reach tmux only
through `ViewHost`, so tests pass a fake one (`test/dashboard-view.tsx`). Anything that
takes over the terminal goes through `host.handoff`; periodic work that must run once
belongs in `src/duties/index.ts`, not in a view.

## Testing & gotchas

- `bun test` runs the unit tests under `test/` (pure logic: PR-watch feedback
  normalization, fix prompts, migrations against an in-memory DB). Keep it and
  `bun run typecheck` green, and smoke-test the CLI + MCP handshakes against a
  scratch `TACK_HOME`.
- Live runs cost money and mutate repos — validate with `tack agent <project>
  "<small task>"` before `tack session create`.
- **Grok (v1) is headless-only and verify-only.** `loadConfig` rejects it on
  `supervisor`/`projection`. Tack never installs it (no npm package; `PACKAGE` is
  partial). Each run writes git-excluded `.grok/config.toml` + `.grok/sandbox.toml`
  into the worktree and refuses repos that track them. `restrict_network` is a
  no-op on macOS. Its streaming-json schema is undocumented, so re-check
  `src/runtimes/grok.ts`'s extractors against real output.
- **Codex `--json` parsing is version-fragile** (targets an internal build); if you
  bump codex, re-check the field extractors in `src/runtimes/codex.ts`.
- MCP servers speak their protocol over **stdout** — the `__mcp` / `__supervisor-mcp`
  subcommands must emit nothing else there (they bypass citty for this reason).
- The interactive supervisor may draft publishable pages only under
  `<TACK_HOME>/supervisor/<sessionId>/artifacts` (preferred) or this Claude session's
  `<claudeTmpRoot>/claude-<uid>/<sanitizedCwd>/<session_id>/scratchpad`.
  `__guard-write` derives the scratchpad from hook stdin; the temp root is the
  realpath of `$CLAUDE_CODE_TMPDIR` or `/tmp`. The scratchpad may not exist yet.
  Keep its symlink/ancestor resolution fail-closed and the parent `.claude`
  settings unwritable. Publishing tools keep their normal permissions.

## Restarting sessions

`tack session restart <id>` (dashboard `S` → `r`) stops the supervisor even mid-turn or
with a pending plan, revives orphaned or transient-failed agents except manual and
`pr_fix` agents, and restarts dead or stale PR watchers when needed. The supervisor
is parked detached in tmux; without tmux it stays stopped until resume. `--all`
processes active sessions and parks only supervisors that were running. A pending
plan is re-presented. The `stale` badge identifies processes on older code or config.

Interactive `session resume` and dashboard config save retain guarded automatic
refresh of stale processes without reviving agents. Logic lives in
`src/session/restart.ts` and `src/session/refresh.ts`.

Release-gated dependencies use `open_pr` with `awaitsRelease` after opening the upstream PR, or `await_release` when the upstream PR opens after the downstream one (it also restarts a timed-out, failed or abandoned link). PR watch waits for a containing GitHub release or tag. If none appears and the upstream merge commit's GitHub CI (check runs plus commit statuses) is settled green, it queues an unversioned bump to the newest published version: right away for repos without version tags, or after 30 minutes for repos that tag. Failed merge-commit CI fails the link. Dependency fixes are uncapped and block draft promotion while they wait. No package registry or configuration setting determines publication; `probeCommitCi` and `scanReleases` (`src/prwatch/dependency.ts`) take an injectable `GhRunner`.

Session projections (`src/projection/`, SPEC "Projections") publish a session's content through named `connections`; publishers take settings and model from the connection. `mcp` connections without tools mount inline servers in the supervisor; tool-bearing connections run via `use_connection` with read/write approval gating. Jira names a connection with one inline stdio server. Refresh never overwrites hand edits without `--force`; edit and publish do not reauthor the content. Publishing is human-triggered only. Tests inject publishers, authors and runners; never make live publish calls.

## Remote hosts

`hosts` entries are other machines running their own Tack, mirrored read-only over
`ssh <alias> tack __remote-mcp` (SPEC "Remote hosts"). Protocol v2 requires box-owner
opt-in (`remoteWrites: true`) for remote writes. The exact write allowlist is
`create_session`, `continue_agent`, `stop_agent`, and `stop_session`. Writes default
off, are never enabled by the client, and stops preserve history and worktrees.
Creates use durable client request IDs. Mirrors live in `mirror_*` tables keyed by
`(origin_host, id)`, never in the local session tables. Read tools use the
`REMOTE_TOOLS` allowlist; bump `REMOTE_PROTOCOL_VERSION` when a response shape changes
incompatibly. Interactive attach runs the remote Tack’s `session resume` over `ssh -t`, independent of remote writes; a marker adjusts only the nested tmux status hint. Tests inject the transport and ssh runner; never run real ssh.

`create_session` accepts optional `project_sources` (`ProjectSourceSchema`: name, github `repo`, description, metadata, frontend, prWatch; max 500; built locally by `projectSources`). The host stores the not-yet-present ones per session (`src/remote/pending.ts`, JSON under `TACK_HOME/pending-projects`), shows them in that session's project list suffixed "(cloned on first sync)", and `materializeProject` (`src/remote/materialize.ts`) clones and appends them to the config on first use (`sync_projects` or any tool naming the project). Hosts only ever add projects; `ensureStarterConfig` lets `host serve` and `__remote-mcp` work on a box with no `tack init`. Tests inject the runner, lock paths and signals.

`tack host serve` (`src/serve/`) is how a headless box runs its background duties: it prints
a readiness report (same rule as preflight, via `preflightOk`) and by default respawns
itself detached as `host serve --foreground` (log `TACK_HOME/logs/serve.log`), so it survives
logout; `--foreground`, or `INVOCATION_ID` (systemd), runs the duties in the foreground until
SIGINT/SIGTERM, and SIGHUP reloads config. The foreground process claims `TACK_HOME/serve.pid`
(`{ pid, startedAt, log }`, exclusive create) and refuses while another live serve holds it;
`tack host serve stop|status|reload|logs` act on that pid. It opens no port and leaves the
protocol alone. Periodic work stays in the shared starter (`src/duties/index.ts`) and
runs only in the holder of `TACK_HOME/duties.lock` (`startExclusiveDuties`): a second
serve refuses, serve waits out a dashboard holder, a dashboard skips duties while serve
holds the lock. Tests inject the lock and pid-file paths, pid liveness, spawn, sleep, duties starter and signals.

## Boot worktree selection

Every project, including dependencies and extra screenshot projects, uses its single eligible
session worktree, asks for a choice when several distinct paths exist, or uses a default-branch
checkout when none exist. PR-fix and screenshot worktrees are excluded unless explicitly pinned.
Running dependencies are left alone; explicitly booted roots can be replaced. Restart and
restore retain their original checkout.

## Frontend verification sessions

Browser tools are denied in every other Claude session Tack launches. `verify_pr` (alias `screenshot_pr`) and `tack session verify` (alias `screenshot`) start an attended `workspace_type = 'screenshot'` session on an open PR with boot: a PR-head worktree and tmux-parked `tack __screenshot-session` wrapper running `claude --chrome` when the human attaches. Claude only. Before creating a row, select an explicit frontend with boot, the PR project if frontend, or its unique dependent frontend with boot. If none matches, use the PR project when its boot or recipe has a URL and report the fallback; refuse ambiguous matches, invalid explicit choices, and a missing frontend with no boot URL. The frontend sidecar lets `boot_app` add it automatically while pinning the PR project to its own checkout.

The session is read-only and shell-less. Only verification sessions pre-allow Claude in Chrome tools; the navigation tools are excluded and `__screenshot-url-guard` explicitly allows localhost http(s) and denies other URLs. Never bypass Chrome policy. `record_check` stores up to 30 checks, replacing by title and requiring any screenshot path to match an attachment. `attach_screenshot` copies a validated PNG/JPEG (absolute regular file, no symlink, ≤ 10 MB, at most eight). `finish_verification` and its `finish_screenshots` alias require human approval, upload with `gh` to `tack/screenshots/<session>` and rewrite only the PR body's `<!-- tack:screenshots:start/end -->` block. Checks publish with counts and failure-first results above screenshots; without checks the old screenshot format remains. Exiting without publishing records `not_published`; a rerun carries checks and attachments over. Stop/replace/focus return or switch clients as appropriate; replace validates before stopping. `browser.chromePath` is ignored (warning at load). Tests inject the spawn, Chrome probe and a `GhRunner`; never launch Chrome, Claude or GitHub from tests. See SPEC §11.

## Session documents

Sessions link documents through `src/session/documents.ts` only (CLI `session create --doc`,
`session docs`, dashboard `S` → `L`, supervisor `link_document` / `unlink_document` /
`list_documents`, and `autoLinkDocuments` for Confluence/Google URLs in the human's messages).
Remote URLs are references only; never add fetching or caching. Local files are copied to
`<TACK_HOME>/documents/<sessionId>/<docId>/<basename>`, which is in the supervisor's
`addDirs`. Each human prompt announces documents with no `announced_at` and stamps them. The
supervisor fetches remote documents live with its own tools and passes what matters to agents
via the shared contract and spawn prompts; agents get no document context or read paths.

## To-do list

`src/todo/` owns the global to-do list. Text lives in artifacts and the database
stores its path, ordering, completion and optional session link. List reads lazily
reconcile promoted items: a deleted or archived session, or settled PRs with at
least one merge, completes the item. Promotion starts an attended supervisor parked
in tmux. Use `tack todo` or press `l` in the dashboard.
