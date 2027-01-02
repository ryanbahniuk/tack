# Tack — Specification & Design

Tack is a **runtime-neutral supervisor** that sits on top of coding-agent CLIs —
Claude Code (`claude`) and the Codex CLI (`codex`) — and coordinates parallel work
across projects. It plans, delegates to agents running in isolated git worktrees,
shares context between them, tracks cost and PRs, and gives you one dashboard of
everything in flight. It deliberately reimplements **none** of the agent loop that
those CLIs already provide.

This document is the source of truth for *why* Tack is built the way it is. Code
comments explain the local "how"; this explains the "why" and the shape of the
whole. `AGENTS.md` (contributor guide) points here.

---

## Positioning: the supervisor is the product

A class of tools looks superficially similar — "run many coding agents" — but they
solve a different half of the problem, and Tack should not try to out-build them on
theirs.

- **An agent *runtime* is plumbing.** Its job is to keep agent processes
  alive across restarts and disconnects, sync them across machines over SSH, and
  show liveness (working / blocked / idle). It wraps *any* CLI transparently and
  has no opinion about *what* the agents work on. The user is still the
  orchestrator: you open N terminals and tell each agent what to do.
- **Tack is a *supervisor* — a brain.** A persistent planning agent investigates,
  decomposes the work, and *delegates* units to agents, then reconciles their
  results into a set of **reviewable pull requests — one per unit of work**. The
  user describes an outcome; Tack decides how to fan it out. The deliverable is N
  PRs a human reviews and merges, not an auto-merged mega-change.

**The wedge is orchestration intelligence, not process persistence.** We compete
on the layer *above* the runtime, and deliberately cede the plumbing layer:

- **Lean into:**
  - **The planning / decomposition layer as the headline.** "Describe the outcome,
    I fan it out into N reviewable PRs," not "I keep your N agents alive." Tack
    decomposes and coordinates; a human still reviews and merges each PR.
  - **Cross-runtime *context sharing*.** A runtime wraps CLIs as opaque processes
    that can at most coordinate over a socket. Tack shares *context* between a
    Claude agent and a Codex agent working the same problem — pick the best model
    per unit of work and they still share what they learned. This is structurally
    impossible for a tool that never looks inside the loop.
  - **The accountability / ROI view.** Per-unit cost tracking and PR discovery
    reframe the tool from "are my agents alive?" to "what did this plan cost and
    what shipped?" — a manager's view, not just an operator's.
  - **Correctness of parallel work, not just liveness.** The unsolved pain in
    multi-agent coding is collision — merge conflicts, duplicated work, agents
    stepping on each other — not uptime. Isolated worktrees are the floor;
    conflict prediction and dependency ordering before dispatch are the ceiling,
    and they are squarely the supervisor's job.

- **Do not compete on:**
  - Multi-machine / SSH / "survives laptop sleep" persistence — a runtime's moat.
    Tack can ride *on top of* such a runtime rather than rebuild it.
  - Breadth of supported CLIs. Depth on two (Claude + Codex) with real
    context-sharing beats shallow support for twenty.

A runtime keeps the herd alive; Tack decides what the herd works on and turns the
results into reviewable PRs. That one-sentence distinction is something a runtime cannot claim without
rebuilding its whole architecture — and it is the reason every design decision
below favors the supervisor's intelligence over reimplementing the agent loop.

---

## 1. Goals & non-goals

**Goals**

- **Runtime-neutral.** A "model" is any model either CLI offers; a "runtime" is the
  CLI that model runs on (`claude` or `codex`). Tack treats both identically.
- **Transparent delegation.** Delegating to a runtime should "just work" and let us
  ride the CLIs' feature velocity. We will never reach or hold feature parity with
  them, so we don't try — we shell out and inherit whatever they ship.
- **Supervisor + Agents.** A persistent planning agent (the *supervisor*) spins up
  *agents* to do the work it plans and coordinates.
- **Isolated work.** All work happens in git worktrees Tack creates and coordinates.
- **Shared context** across agents, even across different runtimes.
- **Per-session cost tracking**, a **dashboard** of live work, **PR tracking**,
  and **user-configurable** behavior.
- **Version pinning** of each runtime CLI for reproducibility.

**Non-goals (for now)**

- No custom chat interface.
- No re-implementation of tools, permission systems, or agent loops.
- No Bedrock / open-weight models yet (not approved at Chime). Bedrock will become a
  third runtime when it lands; the model→runtime abstraction already anticipates it.

---

## 2. The central decision: how to integrate the runtimes

Three options were evaluated. **Tack shells out to the one-shot headless
entrypoints** (`claude -p --output-format stream-json`, `codex exec --json`) and
owns the pid/lifecycle/registry itself.

| | A. Headless subprocess (chosen) | B. Native background-agent managers | C. SDKs |
|---|---|---|---|
| Symmetric across both CLIs | ✅ both GA | ❌ Claude has `claude agents`; Codex only has the experimental `app-server` JSON-RPC | ⚠️ two different SDK shapes; no Codex Python SDK |
| Feature-velocity coupling | ✅ none — inherit whatever the CLI ships | ⚠️ couples to sockets/sqlite/protocol versions | ❌ reintroduces a parity treadmill |
| Cost data | ✅ `total_cost_usd` from Claude; tokens from both | ⚠️ registry has no cost; `--bg` isn't a `-p` run so it loses easy USD | ✅ typed usage |
| Worktree ownership | ✅ Tack owns it | ❌ `claude rm -w` fights Tack-owned worktrees | ✅ Tack owns it |

**Why A wins:** it's the only mechanism that is symmetric, GA-stable on both, and
zero-coupling, and it preserves Claude's authoritative cost figure. The native
background managers are asymmetric (Codex has no CLI equivalent, only an
experimental protocol) and would double the integration surface; the SDKs
reintroduce the version coupling we explicitly want to avoid.

**The reframe:** the valuable part of a "background agent manager" (a registry,
status, logs, resume, IPC) becomes something **Tack provides once, uniformly**, by
spawning GA headless subprocesses underneath each runtime (a detached supervisor
plus a pid-liveness registry).

*Escape hatch kept in mind, not built:* Claude's interactive `claude attach` is
genuinely unique. It could later be exposed as a Claude-only convenience; the
architecture is not built around it.

---

## 3. Object model

Two entities — the supervisor delegates directly to agents (there is no
intermediate "run" layer).

```
Session ──has many── Agent ──runs in── Worktree (agents may share a project primary)
   │                    │
   │                    └── backed by a Runtime (claude|codex) + Model
   │                    └── produces a Diff + (optionally) a PR
   └── the supervisor conversation; rolls up cost; owns shared context & PRs
```

- **Supervisor** — the persistent planning agent. Investigates read-only, plans,
  delegates, coordinates, reconciles. Runtime-neutral (pinned to a configured
  model). It never edits code itself.
- **Agent** — a runtime process and its assigned worktree, driven to completion and
  resumable. Autonomous inside its worktree.
- **Runtime** — a thin adapter (`claude` | `codex`) implementing one streaming
  interface. Each model is bound to exactly one runtime in config.
- **Project** — config-driven `{ name, path, description, metadata? }`;
  `description` is load-bearing (the supervisor reasons over it to pick relevant
  repos). `metadata` carries auto-filled tech-stack facts (`language`,
  `frameworks`) the supervisor can also route on.
- **Session** — a supervisor invocation and everything it dispatches. Cost rolls up
  here (supervisor conversation + all its agents).
- **PR** — discovered via `gh` + branch-name convention, tied back to the session.

---

## 4. Context sharing (the crux)

Three runtime-neutral planes. **Repo-checked-in `CLAUDE.md` / `AGENTS.md` are left
untouched** — they belong to the repo. Tack layers its own context separately.

1. **Static / spawn-time.** The supervisor materializes a single **session-scoped
   context file per agent** (under `~/.tack/context/<sessionId>/`) and injects it
   **by path** — `claude --append-system-prompt-file`; for codex, a short `-c
   developer_instructions=…` directive to read the file first (codex's
   `model_instructions_file` would *replace* its base prompt, not add to it). Long
   context never goes on the command line. Headless claude runs load the repo's CLAUDE.md through
   `--add-dir <cwd>` because they skip project settings. Headless codex runs mark the
   project untrusted, so the same directive tells the agent to read AGENTS.md. Supervisor and agent context files append
   personal guidance from `<TACK_HOME>/AGENTS.md` at each launch, after Tack rules;
   repository guidance and Tack rules take precedence on conflict.
2. **Live shared state.** Every agent's CLI mounts the **Tack coordination MCP
   server** (`tack __mcp <sessionId> <agentId>`), a standalone stdio MCP server
   backed by the shared SQLite DB. Tools: `read_shared_context`, `list_agents`,
   `propose_amendment`. Because it's the same DB, a `claude` agent and a `codex`
   agent share context identically. This is the cross-runtime bus.
3. **Handoff.** An agent's result/diff is written to the filesystem; the supervisor
   reads it (`read_agent_output`) and folds it into the next spawn's context. The
   CLIs' native session stores (`~/.claude/projects`, `~/.codex/sessions`) are never
   bridged — only their session *ids* are kept, to resume.

The supervisor has a *second* MCP server (`tack __supervisor-mcp <sessionId>`) with
the coordination tools it needs: `list_projects`, `sync_projects` (fetches the
affected projects and checks each default-branch tip out into a detached snapshot
worktree under `snapshots/<sessionId>/<project>` — the only project code the
supervisor reads), `set_shared_context`,
`request_plan_approval` (the attended plan gate, see §9),
`spawn_agent` (with `touches`/`dependsOn`), `continue_agent` (pre-PR follow-ups), `check_agents`, `wait_for_agents` (blocks
server-side so the planner doesn't burn tokens polling, and returns early with any
`pendingAmendments` so the system routes an agent's proposal back to the supervisor
to adjudicate), `check_conflicts`, `read_agent_output`, `list_amendments`,
`resolve_amendment`, plus the PR tools `open_pr`, `check_prs`, `read_pr` (read-only: a
session PR's diff, merged and closed included, 200 lines per page, from a detached snapshot
at its head under the session's snapshots; not plan-gated), `await_release` (declare
release dependencies on an already-open PR), and `fix_pr` (a
fixer agent on an existing session PR's own branch — §11 PR watch). Amendment resolution is therefore orchestrated by the system,
not by the human — `tack dashboard` only surfaces pending amendments read-only.

`propose_amendment` waits up to 3 minutes for the verdict and returns it with the
supervisor's note and any revised contract; on timeout the agent carries on under the
current one. It doesn't wait when the session has no live supervisor. Tack's `tack` MCP
tool timeout is set above that wait. `resolve_amendment` accepts only a pending
amendment of its own session, once. When it publishes a new contract it lists the other
running agents, which launched with the old one and are not notified.

---

## 5. Cost tracking

Three sources, reconciled behind one `AgentEvent`:

- **claude** reports `total_cost_usd` directly → recorded with `cost_source =
  "runtime"` (authoritative).
- **codex** reports **tokens only** → Tack computes USD from the model's `pricing`
  table (USD per 1M tokens) → `cost_source = "pricing"`. Codex models therefore
  **must** carry pricing to yield a cost. **grok** is costed the same way.

- **Claude gateways** estimate model-specific shares at routed rates when available, recording `cost_source = "routed"`; see Gateways / OpenRouter for allocation and fallback.

`sessionTotalCost = supervisor conversation cost + Σ agent costs`, derived on read
so background agents stay authoritative for their own spend.

### Operational cost

Tack's own LLM calls, outside supervisor and agent runs, are **operational cost**:
session titles (`title`), inbox summaries (`inbox_summary`), `tack projects add`
summaries (`project_summary`), Jira completion checks (`jira_check`), projection
authoring (`projection`; older `readme` rows report under the same label), connection publish runs (`publish`) and the global ops agent
(`ops`). PR-fix and review agents stay session work. Operational cost lives only in
`operational_runs` and is **never** added to `sessions.cost` or `agents.cost`.

Headless call sites wrap their event stream in `trackOperational`
(`src/ops/cost.ts`), which re-yields events unchanged, keeps the latest cumulative
`usage` and `cost`, and records one row when the run settles: the runtime cost if
reported, else tokens × `pricingFor(model)`, else 0; `ok = 0` on an error event,
a throw or early abandonment. Recording is best-effort and never alters the caller.
The interactive ops conversation recovers usage from its transcript after the TUI
exits and before a restart replaces it, priced like the supervisor, and upserts one
row per conversation keyed on `(kind, ref)` (the resume ref, or a generated
`costRef` in ops `state.json` for codex) with cumulative figures overwritten.

Operational cost surfaces as the Insights `Operational` KPI and the second bar
of the Cost chart, `tack cost [--days <n>]`, and the ops agent's read-only
`operational_cost` tool.

---

## 6. Version pinning & managed installs

Each runtime can be pinned in config:

```ts
runtimes: {
  claude: { version: "2.1.261" },                                  // advisory pin (warn on drift)
  codex:  { bin: "~/.local/bin/codex", version: "0.147.0", versionPolicy: "strict" },
}
```

**Resolution** (`src/runtimes/resolve.ts`) picks a binary in priority order: an
explicit `bin` override; else a Tack-managed install of the pinned version; else the
runtime name on PATH. The pinned `version` is checked against `<bin> --version`
(substring match, since formats differ) **before any run**. How a mismatch is handled
is governed by the runtime's `versionPolicy`:

- **`"warn"` (default)** — log one drift notice to stderr and continue. The pin is
  advisory, so a self-updating CLI (claude updates itself in the background) never
  bricks a run the moment it bumps. `tack runtimes sync` re-pins to what's installed.
- **`"strict"`** — a mismatch throws, stopping the run. For reproducible setups where
  an unexpected CLI upgrade must not silently change behavior.
- **`"off"`** — skip the check entirely.

Verification is cached per binary, and the warn notice is deduped per process so a
session spinning up many agents prints it once. The default is runtime-agnostic:
`versionPolicy` lives in the shared runtime settings, so every runtime (and any future
one, e.g. Bedrock) inherits the same behavior with no runtime-specific code.

**Transparent installs** (`src/runtimes/install.ts`). `tack init` and `tack runtimes install`
ensure the pinned versions are present. If a pinned version isn't already installed
(managed or on PATH), Tack installs it into an isolated, Tack-owned directory —
`~/.tack/runtimes/<kind>/<version>` — via a package manager (`bun add
@anthropic-ai/claude-code@<v>` / `@openai/codex@<v>`), never a piped shell
installer, and never over a global/system install. An explicit `bin` override is
verified only (Tack never installs over a user-managed path); an unpinned runtime is
reported present if on PATH, otherwise left to the user. **grok is verify-only**: it
ships only as a piped shell installer, so `PACKAGE` has no entry for it and every
install path just checks the binary (and any pin), telling the human to install
Grok Build and `grok login` themselves. It never runs curl or `grok update`. `tack runtimes doctor`
reports resolution, drift, and pin status without changing anything; `tack runtimes
list` gives a status overview; and `tack runtimes sync` re-pins each runtime to the
version currently installed (the one-command fix after a background CLI upgrade).

---

## 7. Persistence & filesystem layout

State root is `~/.tack/` (override `TACK_HOME`). **The DB stores metadata and refs
only; all large text lives on the filesystem, referenced by path.**

```
~/.tack/
  config.ts                       # user config (plain `export default {…}` object)
  state.db                        # SQLite — metadata + *_ref paths only
  worktrees/<sessionId>/<agentId>/  # scratch and PR workspaces (and older agents)
  worktrees/<sessionId>/primary/<project>/  # shared worker, review, PR-fix and verification checkout
  snapshots/<sessionId>/<project>/  # detached default-branch snapshots the supervisor reads
  context/<sessionId>/*.md        # session-scoped context files (injected by path)
  artifacts/<sessionId>/<agentId>/{prompt,output,diff}.…   # DB *_ref targets
  artifacts/<sessionId>/shared-context/vN.md
  supervisor/<sessionId>/         # supervisor scratch cwd
  documents/<sessionId>/<docId>/<file>  # local files linked as session documents (copies)
  logs/<sessionId>/…              # normalized per-agent / supervisor logs
  runtimes/<kind>/<version>/      # Tack-managed pinned runtime installs
```

**Coexistence:** Tack uses distinct filenames (`config.ts`, `state.db`) under the
root, so it can share `~/.tack` with another CLI that uses that directory without
colliding on config or database.

### DB schema (SQLite, `state.db`)

```
sessions(id, title, supervisor_model, runtime, resume_ref,
         status[active|on_hold|archived], cost, pid, heartbeat_at, created_at, updated_at,
         supervisor_code_version, pr_watch_code_version, supervisor_turn_started_at)

agents(id, session_id→sessions, project_name, worktree_path, branch,
       status[pending|running|done|failed|stopped], model, runtime, resume_ref, interrupted_at,
       cost, cost_source[runtime|pricing], tokens_input, tokens_output,
       cache_read, cache_write, pid, prompt_ref, output_ref, diff_ref,
       created_at, updated_at)

shared_context(session_id→sessions, version, body_ref, authored_by, created_at,
               PK(session_id, version))

amendments(id, session_id→sessions, proposed_by→agents, proposal_ref,
           status[pending|accepted|rejected], resolution_ref, created_at, resolved_at)

session_prs(id, session_id→sessions, agent_id, project_name, number, url, title,
            state, head_branch, mergeable, base_branch, head_sha, checked_at,
            ci_status[passing|failing|pending|none],
            review_status[approved|changes_requested|review_required|none],
            created_at, updated_at, UNIQUE(session_id, url))

pr_feedback(id, session_pr_id→session_prs, source_id,
            source_kind[review_thread|review|issue_comment|ci_check], author, author_is_bot,
            url, path, line, in_reply_to, body_ref, fix_agent_id,
            decision[pending|fixed|declined|not_applicable|failed], reply_ref,
            reply_url, created_at, handled_at, UNIQUE(session_pr_id, source_id))

session_jira_tickets(id, session_id→sessions, agent_id, key, url, title, status,
                     status_category[new|indeterminate|done], created_at,
                     updated_at, UNIQUE(session_id, key))

session_documents(id, session_id→sessions, kind[confluence|google|url|file], source,
                  title, mime, size_bytes, local_ref, added_by[human|supervisor|agent],
                  announced_at, created_at, updated_at, UNIQUE(session_id, source))
```

`session_events(id INTEGER AUTOINCREMENT, session_id→sessions, source[agent|supervisor|amendment|shared_context|pr_feedback|pr_fix_run|ops],
agent_id, type[prompt|tool_call|tool_result|text|output|diff|status|denial|message], summary (≤300 chars),
body_ref, created_at)`, indexed on `(session_id, id)`, is the append-only feed the session
monitor reads; `session_feed_cursors(session_id, name, value)` holds its read positions
(see §13 "Session monitor"). `run_flags(id, session_id, agent_id | "supervisor", reason,
severity, status[pending|approved|rejected|dismissed], excerpt_ref)` records its flags.

`operational_runs(id, kind[title|inbox_summary|project_summary|jira_check|projection|publish|ops],
session_id, ref, model, cost, cost_source, tokens_input, tokens_output, cache_read,
cache_write, ok, created_at, updated_at, UNIQUE(kind, ref) WHERE ref IS NOT NULL)`
records operational cost (§5); `session_id` is attribution only.

`sessions` also carries `pr_watch_pid`. An agent's role is derived from its row, never
stored as a kind: `workspace_type` (`manual` | `screenshot` — see "Worktree editing and
manual workspaces" below) marks human and attended rows, `fix_target_pr_id` marks a
fixer agent (`isPrFixAgent`), a `reviews_agent_id` or review `session_pr_id` marks a
review (`isReviewAgent`), and everything else is a worker carrying its `persona`
(migration 50 dropped the old `agents.kind` column after backfilling these). `agents`
also carries `session_pr_id`, `post_fixed_at`, `fix_outcome`, `fix_pushed_sha`, and
`continues_agent_id` (see §11 PR watch). Continuation prompt refs, start markers,
and per-fix diff baselines survive detached retries and archive restore. Because a
PR's `pr_fix` row is reused across fix runs, the agent's `post_fixed_at` /
`fix_outcome` / `fix_pushed_sha` / `fix_origin` describe its **latest** run; the
per-run history lives in `pr_fix_runs(id, agent_id→agents, session_pr_id, origin,
created_at, finished_at, outcome, pushed_sha)` — one row per fix spawn, finished
when post-fix latches (migration 19 backfilled one run per existing fix agent).

Any column that could hold a blob (`prompt`, `output`, `diff`, context/amendment
bodies) is a `*_ref` path, never inline text.

---

## 8. Runtime adapters

Per-agent capabilities, approval gates and sandboxing are in [GUARDRAILS.md](./GUARDRAILS.md).

Every runtime normalizes to one streaming contract (`src/runtimes/types.ts`):

```ts
interface Runtime {
  readonly kind: "claude" | "codex" | "grok";
  run(opts: RunOptions): AsyncIterable<AgentEvent>;
}
```

`AgentEvent` = `session | text | tool_call | tool_result | usage | cost | log |
done | error`. `RunOptions` carries the resolved `bin`, `model`, worktree `cwd`,
`sessionRef` (pre-assigned UUID for claude and grok / captured for codex), `contextFile`,
`mcpServers[]`, `readOnly` (supervisor) and `addDirs` (extra read scope).

Adapter specifics, hidden behind the interface:

- **claude** (`src/runtimes/claude.ts`): `claude -p --output-format stream-json
  --verbose --model <id> --setting-sources user --add-dir <cwd>`, with
  `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`. Every headless run ignores the cwd's
  `.claude/settings*.json`, so hooks an earlier agent wrote there never run, and
  re-adding the cwd keeps its CLAUDE.md. The interactive supervisor keeps project
  settings. Autonomous agents use `--permission-mode auto
  --permission-prompts none`; the supervisor uses `--permission-mode plan
  --permission-prompts none --disallowedTools Edit,Write,NotebookEdit,Task,Agent,Bash`
  (Bash disallowed via `disallowShell` so a delegate-only run can't shell out to
  write files); MCP via inline `--mcp-config` JSON + `--strict-mcp-config`; cost from
  the final `result` event's `total_cost_usd`. The **interactive** supervisor
  does NOT use plan mode (its native `ExitPlanMode` menu can't be relabelled or
  overridden by a hook): it blocks edits via a `--settings` `permissions.deny` list
  (`Edit`, `Write`, `NotebookEdit`, `ExitPlanMode`, `EnterPlanMode`), auto-allows the
  mounted MCP servers through four layers (`--allowedTools mcp__<server>`, a
  PreToolUse `allow` hook, `permissions.allow` in `--settings`, and the same rule
  merged and deduped into the Tack-owned cwd's `.claude/settings.local.json`
  without clobbering existing or corrupt files), and wires a PreToolUse hook
  on `mcp__tack-supervisor__request_plan_approval` that runs `tack __await-plan <id>`
  — marking the session as awaiting input. The supervisor writes the full plan in chat
  before calling the tool with it; the dialog is only a short prompt referring to the plan written in chat
  above it. The auto-allowed tool handler presents an MCP elicitation form whose only decision is Accept or
  Decline (ops config approval uses the same field-less form builder).
  Accept approves and opens the `spawn_agent` gate. Decline returns to chat, where the
  supervisor asks what to change, because the client's form text field is single-line
  and does not wrap. A dismissed form also has the supervisor ask in chat, never
  claiming they left no feedback. Both leave the plan unapproved.
  If the prompt never appears, the human can type `/approve` in the session or run
  `tack session approve <session>` themselves, then return to the session. Tack
  refreshes `.claude/commands/approve.md` on every attended Claude launch (including
  resume); a UserPromptSubmit hook recognizes the command or its expanded marker
  and opens the plan gate, adding context so the supervisor proceeds to spawn agents.
  Attended Claude sessions also provide `/review <persona> [focus…]`
  and `/pr-fix [on|off]`; Tack executes them in the prompt hook.
  Both escape hatches preserve the first approval timestamp and clear the
  awaiting-input flag; neither adds a supervisor-callable approval path. A plain
  chat "yes" is never approval.
  Awaiting prompts store ephemeral `awaiting_detail` JSON (plan summary, native questions, final text, or permission message); clearing the flag clears the detail. Dashboard plan declines use `plan_feedback` to deliver feedback to the pending approval form.
  Follow-up questions also show "◆ needs input" (`awaiting_reason` `"question"`).
  A PreToolUse hook on Claude's native `AskUserQuestion` runs the silent
  `tack __await-input <id> question`, and a PostToolUse hook clears it with `--clear`
  once answered. Plain-text questions are caught at turn end (below). The next
  submitted prompt clears a question too. None of these paths overwrites or clears
  a pending `"plan"` flag, which keeps the lifecycle above, so only `"plan"` blocks
  `session restart`.
  With `autoOpenPrs: false`, `open_pr` is excluded from the allow hook and backed
  by a `permissions.ask` rule; its ask hook supplies the prompt wording.
  Attended runs create `<TACK_HOME>/supervisor/<sessionId>/artifacts` for
  human-requested publishable page sources only (never plans, notes, contracts or
  code). `writableDirs` and a caller-built `writeGuard` command let Claude replace
  the blanket Edit/Write deny with absolute-path allows plus a PreToolUse
  `tack __guard-write <dir>...` hook. It realpaths roots and existing ancestors,
  denies malformed input and escapes, and permits only strict descendants. It also
  allows this Claude session's scratchpad at
  `<claudeTmpRoot>/claude-<uid>/<sanitizedCwd>/<session_id>/scratchpad`, derived from
  hook stdin (`cwd` with non-alphanumeric characters replaced by `-`, and a
  `session_id` matching `^[A-Za-z0-9-]+$`). The temp root is the realpath of
  `$CLAUDE_CODE_TMPDIR` or `/tmp`; without a process uid this allowance is skipped.
  The scratchpad may not exist yet, so its root uses the same symlink-safe
  ancestor walk as write targets. Page sources should still go in `artifacts`;
  refused writes must be redone there before publishing again. The
  parent cwd's `.claude` settings stay unwritable; Tack still adds only MCP
  allows to local settings. Publishing tools retain their normal permission flow. Headless
  runs keep the original no-write posture; Codex ignores the writable-dir options.
  The supervisor server also marks its read-only tools `readOnlyHint`, including
  `sync_projects`, whose only writes are Tack-owned snapshot worktrees.
  Claude Code collapses runs of those calls into one line, so every tool also has a
  human-readable `title`, and the supervisor context asks for one plain-language
  status line (what, on which projects/agents/PRs) before each call or parallel batch.
- **codex** (`src/runtimes/codex.ts`): `codex exec --json --skip-git-repo-check -m
  <id> -a never -s <workspace-write|read-only>`. `-c projects={…}` marks the cwd, its
  git toplevel and its main checkout untrusted for the run, so project `.codex/`
  config, hooks and rules don't load. Untrusted projects also skip AGENTS.md, so the
  `developer_instructions` directive tells the agent to read it. The session id is
  captured from `session_meta`; cost computed from the final `token_count` × pricing. Codex's
  `--json` schema is version-fragile (targets an internal ~0.15x build), so parsing
  is defensive — see the field-extraction helpers.
- **grok** (`src/runtimes/grok.ts`, Grok Build): **headless only in v1**. It backs
  worker, `pr_fix` and review agents and the read-only `summary` role. `loadConfig`
  rejects grok on `supervisor` / `projection`, whose attended hooks are claude-only.
  The command is `grok -p <prompt> --output-format streaming-json --no-auto-update
  --cwd <wt> -m <id> [--effort] -s <uuid>`, or `-r <id> [--fork-session]` to
  resume. Write runs use `--always-approve --sandbox tack-agent`. Read-only runs
  use `--sandbox read-only --deny Edit [--deny Bash]`. It never passes `--sandbox
  off`, grok's default.
  - Grok has no inline MCP or sandbox flags. Before each run the adapter writes
    Tack-owned `.grok/config.toml` (only `[mcp_servers.*]`) and `.grok/sandbox.toml`
    (only `[profiles.tack-agent]`) into the cwd, and adds `.grok/` to the repo's
    `info/exclude` (`git rev-parse --git-path`).
  - A repo that tracks either file is refused, never overwritten.
  - Compat MCP and hook imports are off (`GROK_CLAUDE_MCPS_ENABLED=0`,
    `GROK_CURSOR_MCPS_ENABLED=0`, `GROK_CLAUDE_HOOKS_ENABLED=0`,
    `GROK_CURSOR_HOOKS_ENABLED=0`). Compat rules still load.
  - Grok has no switch for project `.grok/hooks/*.json`, so a run refuses to start
    while any file there is untracked or changed since HEAD (`plantedGrokHooks`). An
    untracked `.grok/config.toml` is replaced even when the run mounts no MCP servers.
  - The context file goes through `--rules` as a directive to read it.
  - The streaming-json schema is undocumented, so parsing is defensive and
    accepts Claude-style, flat delta and ACP-style events. Cost comes from tokens ×
    pricing, and `recoverUsage` returns null.
  - `listModels` parses the plain-text `grok models` listing: bullets under
    `Available models:`, default first. Anything off-shape is null. Grok hosts other
    vendors' ids, so keys are namespaced (`grok-` ids stay, others get a `grok-`
    prefix), and sync identifies models by (runtime, id). Stale-pin replacement
    (`replacementFor`) prefers the same runtime and never picks a runtime that
    can't serve the role.

A shared streaming helper (`src/runtimes/proc.ts`) spawns the subprocess, tees raw
stdout/stderr to the log, and yields parsed JSON lines.

---

## 9. Execution flow

1. **`tack session create`** (also bare `tack`) creates a session and launches the supervisor
   runtime read-only, with only its session snapshot root (plus `readAllowlist`)
   granted as read dirs — never the user's checkouts — and the supervisor MCP
   server mounted. By default this is the runtime's own **interactive** TUI (Claude
   Code / Codex) with inherited stdio — same delegation posture (plus the Claude
   page-source exception in §8), so you chat with the supervisor directly and
   follow up with `--resume` in the same live session. Since the TUI
   owns the terminal there is no event stream to persist; cost is recovered from the
   runtime's transcript whenever the attach client returns, on detach as well as
   exit, so a parked session reports its supervisor cost so far (claude sums
   per-message `usage` × pricing, counting each assistant message once by
   `message.id`, falling back to `requestId`, since Claude Code repeats a message's
   usage on every content-block line; codex reads its rollout's cumulative token
   count). Recovered figures are cumulative and overwrite the stored ones; a
   missing transcript leaves them untouched. `--background` keeps the
   headless, detached, streamed runner for unattended runs.
   When tmux is available, the interactive TUI runs in `tack-<sessionId>` on
   Tack's private server (`tmux -L tack`). `prefix d` detaches with the live state
   intact; `tack session resume <session>` reattaches. `prefix N` (capital N)
   runs `detach-client -E` with the shell-quoted Tack self command followed by
   `session create`. This replaces the attach client with a normal create child,
   preserving its full lifecycle (DB row, tmux session, cost recovery, outcome
   report) while the original supervisor stays parked. Because the source session
   is parked without its attach client returning, `session create` and
   `session resume` first recover the cost of the session named by
   `TACK_ATTACHED_SESSION` (best-effort). After the new session
   detaches or exits, control returns to the original caller; reporting the old
   session as detached is expected. The binding is refreshed on create and attach,
   and the status hint doubles the prefix for all shortcuts when nested inside
   another tmux. `prefix B` parks the session and opens a new interactive Tack
   bug-fix session (`session create --tack-bug-from-env`). Both attach paths set
   `TACK_ATTACHED_SESSION`: detach-client's `-E` does not expand tmux formats and
   executes in the attach client's environment, so the server-wide binding can
   identify its source. The ops attach client sets `TACK_ATTACHED_OPS=1`, so `prefix B` also opens a bug report from ops with its last few Q&A exchanges (or pane tail). `--tack-bug-from-ops` and `--tack-bug-from <id>` also work outside tmux; `-m` skips
   the optional inline readline question. Bug reports stay interactive even with
   `-b`. A bounded digest (metadata, original prompt, contract, agents, PRs,
   conversation/pane tail and supervisor log) is written to the new supervisor's
   cwd as `tack-bug-report.md`, never passed in tmux argv. The short seed directs
   the supervisor to read it first, then sync project `tack`; missing configuration
   produces a warning in the terminal and seed. `prefix R` parks the session and
   runs `session resume --from-env`, which reads the id from
   `TACK_ATTACHED_SESSION` and then behaves exactly like `tack session resume <id>`
   (stale refresh, live reattach or transcript resume). Without tmux, the
   supervisor runs directly without these shortcuts.
2. The supervisor picks the affected projects from their descriptions and calls
   `sync_projects` (best-effort, time-boxed fetch → detached checkout of
   `origin/<default>`, or HEAD with no origin), investigates those snapshots, calls
   `set_shared_context`, presents its plan, and
   gets the human's approval before any agent runs. `spawn_agent` is **plan-gated**:
   it refuses until the session's `plan_approved_at` is set. An attended claude
   session flips that gate when the human accepts the plan: the supervisor writes a
   full plan in chat before calling `request_plan_approval` with it. The
   dialog is a short prompt referring to the plan in chat above it. A hook marks it awaiting input,
   and the handler elicits Accept/Decline — Accept approves; Decline returns to chat
   for the supervisor to ask what to change, because the client's form text field is
   single-line and does not wrap. A dismiss also prompts a question in chat. Neither
   approves. Ops config approval uses the same field-less form builder. Background runs (no human) and codex interactive sessions
   (which keep native per-tool approvals) are pre-approved up front. Once approved,
   each `spawn_agent` `prepareAgent`s (creates the row + prompt artifact) and launches
   a **detached** `tack __run-agent <agentId>` runner. Long-lived launchers check runtime version pins and model availability once per process and hand the result to the runner; missing or mismatched handoffs fall back to runner checks, and unknown model availability never blocks.
3. Each agent (`runAgent`) creates its worktree, materializes context, mounts the
   coordination server, runs its runtime autonomously, and persists usage/cost/refs
   as events stream; on completion it captures the worktree diff.
4. The supervisor `wait_for_agents`, `read_agent_output`, adjudicates amendments,
   runs `check_conflicts`, optionally spawns follow-ups, and finishes with a
   summary. It then opens **one PR per unit of work** (the deliverable — N reviewable
   PRs, see Positioning) in every affected repo, on `<TICKET>_<description>`
   branches when a Jira ticket is linked, otherwise `tack/pr/<sessionId>/<slug>`.
   Agents only commit to their worktree, and `open_pr` folds in anything they left
   uncommitted. By default (`autoOpenPrs: true`) the supervisor opens them
   on its own once `check_conflicts` is clean — the human gate is review/merge of
   each PR, not permission to open it. The setting is presented to the supervisor
   as the human's explicit authorization to commit, push, and open PRs, so user-level
   "don't commit unless asked" rules count as already satisfied. With
   `autoOpenPrs: false` it asks first, and an attended claude session also forces a
   per-call confirmation on `open_pr`.
5. The `tack dashboard` dashboard discovers PRs via `gh`.

**Coordinating parallel work (the correctness layer).** The supervisor defaults to
**one agent per affected project** (so one PR per repo), splitting a project only
into genuinely independent units that each merit their own PR. Every worktree
forks from the project's remote default branch (`origin/HEAD`, else `origin/main` /
`origin/master`; a background refresher keeps its remote-tracking ref current, with a best-effort inline fetch when the cache is stale, missing, or disabled; local HEAD only when there is no usable origin). The `baseCache` defaults are enabled, a 120-second refresh interval, and a 600-second maximum age. Snapshot syncs also warm the cache,
so agent branches and their PRs start from current upstream code even when the
user's checkout is stale — and never from a sibling's branch — so ordered work within
one project must go to a single agent; a same-project `dependsOn` would wait but
never see its prerequisite's changes. `spawn_agent` takes an optional `touches`
(the files/dirs a unit will modify) and `dependsOn` (sibling agent ids that must
finish first, for ordering across projects); so do PR fixes (`fix_pr`, or `spawn_agent`
with `sessionPrId`), for that run only. An overlapping touch-set in the same
project is reported back as a warning — a sign the split was wrong; a dependent
agent's detached runner **self-gates** on its prerequisites (polling the shared DB)
before it starts, so no separate scheduler is needed. `check_conflicts` reports files more than one
agent actually changed in the same project — a cross-branch merge collision to
resolve before opening PRs. This is the "conflict prediction + dependency ordering"
ceiling from Positioning; isolated worktrees remain the floor underneath it.

**Resilience.** A failed agent whose error looks transient (rate limit, overload,
network) is re-run by its runner with exponential backoff (`attempt` counts the
retries); non-transient failures are left failed with the reason recorded for the
dashboard. The agent's live `activity` (its latest tool call) is stamped as events
stream, so `tack dashboard` shows what each running agent is doing now.
Tack's own fetches, pushes, `ls-remote` and clones never prompt on the terminal, where
a prompt would draw over the dashboard and freeze it. `src/worktree/git-env.ts` gives each
of them `GIT_TERMINAL_PROMPT=0`, and also `GIT_SSH_COMMAND="ssh -o BatchMode=yes"` unless
the user set `GIT_SSH_COMMAND`, `GIT_SSH` or `core.sshCommand` (resolved from the
command's directory), so a fetch or push that cannot authenticate fails fast instead of
waiting. `process.env` is not changed, so human shells and agents see the user's own setup.

`tack agent <project> "<task>"` runs a single agent inline (no supervisor) — the
quickest way to validate the runtime pipeline.

---

## 10. Config shape

```ts
export default ({
  bootRecipes: { compose: { up: ["docker compose up -d"], down: ["docker compose down"], lock: "compose:{project}" } },
  projects: [
    { name, path, description, boot: { recipe: "compose" }, prWatch: { allowAuthors: { bots: ["project-review-bot"], humans: ["alice"] } } },
    { name: "backend", path, description, boot: { run: "bin/rails server -p 5000", workers: { temporal: "bin/temporal_worker" } } },
    { name: "web", path, description, frontend: true, boot: { run: "bun run dev", url: "http://localhost:3001", env: { PORT: "3001" } } },
    { name: "workflow-engine-client", path, description, frontend: true, boot: { dependsOn: ["workflow-engine-service"], run: "bun run dev", url: "http://localhost:3000" } },
    { name: "workflow-engine-service", path, description, boot: { run: "bin/rails server -p 5000" } },
  ],
  models: [
    { name: "opus", runtime: "claude", id: "opus", effort: "high" },
    { name: "gpt-5-codex", runtime: "codex", id: "gpt-5-codex",
      pricing: { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.125 } },
  ],
  roles: { supervisor: "opus", summary: "sonnet" },
  runtimes: { claude: { version: "2.1.261" } },
  readAllowlist: [],
  connections: [{ name: "jira", kind: "mcp", mcpServers: [{
    name: "Atlassian", command: "uvx",
    args: ["--refresh", "--from", "git+ssh://git@github.com/1debit/chime-atlassian-mcp@main", "chime-atlassian-mcp"],
    env: { CONFLUENCE_CLOUD_ID: "a40b7113-0103-4597-b693-76b66e0a4614", CONFLUENCE_SITE_URL: "https://chime.atlassian.net" },
  }] }],
  prWatch: { enabled: true, intervalSeconds: 300, autoReady: true, autoPush: true, reply: true, fixCi: true, allowAuthors: { bots: ["cursor", "coderabbitai", "copilot-pull-request-reviewer", "copilot"], humans: [] }, maxFixRunsPerDay: 5 },
  autoOpenPrs: true,
  autoLinkPrs: true,
  autoLinkDocuments: true,
  draftPrs: true,
  jira: { connection: "jira", siteUrl: "https://chime.atlassian.net", cloudId? },
});
```

`autoOpenPrs` (default `true`) lets the supervisor commit and open the session's
PRs without asking once the work is done — its prompts frame the setting as the
human's explicit authorization to commit, push, and open PRs, so user-level "don't
commit unless asked" rules count as satisfied; `false` restores the ask-first flow
with a per-call `open_pr` confirmation (§9).

Tool-free `mcp` connections mount their inline MCP servers for the **supervisor only**, on top
of its `tack-supervisor` tools. Runs are `--strict-mcp-config`, so the supervisor
otherwise inherits none of the user's global/plugin MCP config — this is the opt-in
seam for giving it read access to an external source it must plan over (e.g. a
JIRA/Atlassian server so it can open a ticket named in the problem). A mounted
server's tools are auto-allowed under the read-only posture, so only servers the
user accepts (writes included) should be listed; agents do not receive them.

**Auth is inherited, not passed.** Tack spawns the runtime with the full parent
environment (`{ ...process.env, ...env }`), and the runtime spawns each MCP server
inheriting that in turn (codex passes only a small default env, so Tack lists every
variable NAME, never a value, in `mcp_servers.<name>.env_vars`) — so a mounted server sees the same `$HOME`/`$PATH` as the
user's own shell, and Tack never handles a token. Servers that cache their own
credentials in a user-global file therefore authenticate identically no matter who
launches them. This is how the Atlassian example works: the `chime-atlassian-mcp`
stdio proxy keeps OAuth tokens at `~/.cache/chime-atlassian-mcp/atlassian-mcp-tokens.json`
and auto-refreshes them, so the supervisor rides the *same* cache as the user's
normal Claude session. First-run OAuth uses an MCP elicitation prompt, which needs an
interactive client to answer — so the cache is seeded once (via the plugin or an
interactive `tack` supervisor), after which headless runs reuse the refresh token.

An entry is either stdio (`{ name, command, args?, env? }`) or streamable HTTP
(`{ name, url, headers? }`), never both. HTTP entries go to the runtime as-is —
claude's `--mcp-config` gets `{ type: "http", url, headers? }`, codex gets
`mcp_servers.<name>.url` / `http_headers` — and get the same read-only auto-allow.
The runtime CLI owns their OAuth (claude's `/mcp` in the interactive supervisor,
`codex mcp login <name>`) and token cache; Tack never runs an OAuth flow.
`headers` is for static, non-secret headers only; never put tokens there. `read_config` redacts server `env` and `headers` values.

`jira` (optional) turns on **session ticket tracking**. In update mode the Jira watcher may start and assign an unassigned ticket, or transition it to Done and add one comment. The supervisor links the keys a session
works on (`link_jira_ticket`, local state in `session_jira_tickets`), and Tack
refreshes their title/status by acting as an MCP *client* of the
inline stdio server of the connection named by `connection` — spawned with the same inherited
environment as above, so it rides that server's cached auth and handles no tokens.
`siteUrl` builds browse links (`<siteUrl>/browse/<KEY>`); `cloudId` falls back to
the server's `env.CONFLUENCE_CLOUD_ID`, then to `getAccessibleAtlassianResources`.
Refresh is best-effort: an unconfigured, unreachable, or not-yet-authenticated
server just leaves statuses stale (the dashboard says "jira unavailable"). Loading
fails unless `connection` names exactly one inline stdio server (Tack's
in-process client is stdio-only).

Every functional role (supervisor / summary / projection) accepts a model key or a
non-empty list, e.g. `summary: ["gpt-5-codex", "opus"]`. Loading normalizes each role
to distinct keys in config order and fails if any key is undefined. One key always
uses that model; several mean a uniform random pick whenever the role is resolved.
The supervisor pick is persisted at session creation and reused on resume; a persona model pick is persisted at spawn. Summary calls pick each time.
`tack roles set <role> <model> [model...]` accepts space- or comma-separated keys;
listing shows multiple candidates with a `(random)` hint. Model sync replaces each
stale candidate independently and de-duplicates the result, keeping and warning
about any stale key with no replacement. Besides describing
projects, the summary model auto-generates session titles (from the first shared
contract, or the seed prompt) into `sessions.title`, best-effort and in the background.

---

### Gateways / OpenRouter

Set `gateway: "openrouter"` on a Claude or Codex model to route it through
OpenRouter's `ori` CLI. Install `ori` and run `ori login` first. Keep the real
Claude or Codex CLI installed: Tack still checks its version and capabilities.
OpenRouter is a per-model gateway; runtime kinds stay `claude | codex | grok`.

```ts
models: [
  // Auto router: fine for the agent role, not for the supervisor.
  {
    key: "router-claude", provider: "openrouter", name: "Auto Code", version: "auto",
    runtime: "claude", gateway: "openrouter", id: "openrouter/auto-code",
  },
  // Fixed model ID with explicit effort: use this shape for the supervisor.
  {
    key: "router-opus", provider: "openrouter", name: "Opus", version: "5.5",
    runtime: "claude", gateway: "openrouter", id: "anthropic/claude-opus-5.5", effort: "high",
  },
  {
    key: "router-codex", provider: "openrouter", name: "Routed Codex", version: "custom",
    runtime: "codex", gateway: "openrouter", id: "openai/x", effort: "high",
  },
],
roles: { supervisor: "router-opus", summary: "router-codex" },
```

Use an OpenRouter model ID available to your account (`openai/x` is a placeholder).
These models can serve every role, including supervisor and projection authoring, as
well as reviews and PR fixes. A Claude supervisor on a gateway needs ori ≥ 0.15.6,
so that Tack's `--settings` (permissions and hooks) reach Claude; Tack checks this
at launch for the default `ori` launcher and never invokes a custom wrapper to do
so. A gateway supervisor has no Artifact tool, so it can't publish pages in-session
(use `tack projection create`). Connections, artifact publishing and screenshot
sessions still use a Claude model without a gateway. Grok cannot use this gateway.

Give the `supervisor` role a fixed OpenRouter model ID with an explicit `effort`.
Auto routers (`openrouter/auto*`, e.g. `openrouter/auto-code`) choose a model per
request and can route supervisor turns to a small model such as Haiku. The
dashboard and `tack session` list show the model a gateway Claude supervisor was
last routed to (`configured → routed`).

Tack records the full launch environment in `TACK_PRE_GATEWAY_ENV` for every
Tack-launched interactive session and gateway headless run. Agent, summary, connector
and publish runs start as fresh agents from that environment, with current `TACK_*` settings, so they use
your own authentication rather than the parent session's gateway environment. Tack
processes inside a session also restore the gateway-affected variables. Without a
snapshot, your own `ANTHROPIC_*` settings are kept.

The default launchers are `ori claude` and `ori codex`. Each runtime independently
defaults `bin` to `"ori"` and `args` to `[runtime]`. Override either launcher with a
generic wrapper that forwards OpenRouter flags:

```ts
gateways: { openrouter: { claude: { bin: "<your-wrapper>", args: [] } } },
```

`bin` supports `~/` expansion; an explicit `args: []` stays empty. Tack constructs
`<bin> ...args --model <id> [--reasoning-effort <effort>] -- <runtime args>`.
Model and effort flags belong to the gateway; all other runtime flags retain their
order. Launcher preflight checks executability without invoking the wrapper.

Claude gateway runs record the model OpenRouter routed to on the agent, shown as `routedModel` in `check_agents`, `read_agent_output`, and `check_prs` and next to the model in the dashboard, and note each change in the agent transcript.
Headless Claude gateway runs look up routed-model rates in configured models,
the built-in catalog, then the models.dev cache. `tack models sync` and
`tack runtimes install` write that cache to `~/.tack/models-dev-pricing.json`
(or under `TACK_HOME` when set).

Tack splits result token totals among routed models using unique message usage.
Output-token shares are estimates because streaming message counts are incomplete.
A share without routed rates falls back to the configured model's pricing; if
any share still has no rates, the cost remains unknown.

A cost using at least one routed rate has source `routed`. The dashboard shows
`(routed rates)` next to it, and agent tools expose it as `costSource`. Codex
JSON events do not identify the routed model, so Codex uses configured pricing.
Interactive Claude gateway supervisors recover the routed models from the session
transcript and are priced at routed rates the same way. `tack runtimes doctor` reports the
gateway as signed in when `OPENROUTER_API_KEY` is nonblank; otherwise auth is
unknown and it suggests `ori login`. Tack never reads ori token files.

## 11. Dashboard, PRs, lifecycle

### Booting session worktrees

When a project has `boot` configuration, worktree agent context tells agents not to
boot the app. Booting is for the human's manual testing and screenshot sessions.

`tack session servers boot <session> [project...]` starts configured projects from their
session worktrees. Multiple worktrees require `--agent project=id` (separate
choices with commas). Projects without boot configuration are skipped unless
explicitly requested. Recipes share procedures; project fields override them,
with `vars` and `env` merged by key. Templates support `{project}`, `{path}`,
`{session}`, `{agent}`, `{branch}` and configured variables. Command substitutions
are shell-quoted. Locks default to the project name; `--steal` tears down the
holder before taking its lock. A booting claim older than 15 minutes can be
recovered without `--steal`. The resolved plan is stored so `unboot` uses the
original teardown even after config changes. Archive and delete unboot; stop does
not. `tack session servers list <session> [--probe] [--json]` shows server states and optional health probes. The `stop`, `restart`, `logs`, and `open` subcommands manage servers. In the session list, `S` → `b` opens the Servers panel, with worktree choices, lock-steal confirmation, and confirmed teardown. The booted project badge updates on the normal dashboard
refresh tick.

Each boot spawn reads optional `$TACK_HOME/boot.env` and `$TACK_HOME/boot/<project>.env`, including probes and stored-plan teardown. Project names containing `/` are URL-encoded in filenames. Precedence is process environment < shared file < project file < config `boot.env`; file values never enter the stored plan. Files accept dotenv assignments, optional `export`, comments, and quoted values without interpolation. Set their permissions with `chmod 600`; broader permissions produce a boot-log warning.

`boot.dependsOn` (project `boot` only, not `bootRecipes`) names projects that boot before
it. Config load rejects unknown projects, projects without `boot`, self-references and
cycles (reporting the path). `bootSession` boots the transitive closure (`bootDependencies`,
dependencies first) of every project it boots, once per call, through the same claim path
and `steal`, and reports them with `dependencyOf`. A dependency already `running` in the
session is left alone. Otherwise every project boots from its pinned agent or its single
eligible session worktree. Several distinct paths require a choice; none uses a detached
checkout of the remote default branch at `<worktrees>/<session>/deps/<project>`. PR-fix
and screenshot worktrees are excluded from automatic selection. The checkout has no agent
row; its boot link has `agent_id = null`, and `{agent}` / `{branch}` expand to "" and the
default branch name. Restart and restore retain the original checkout. A failed, ambiguous,
or locked dependency does not stop its dependent; a locked one goes through the steal
confirmation. Unbooting
one project leaves its dependencies up. Session delete removes dependency checkouts. The
Servers panel labels them "default branch".

Projects marked `frontend: true` must specify `boot.url` or a URL on their referenced recipe. Use `S` → `w` or `w` to open booted frontend apps; a picker offers individual apps or all when several are running. `tack session servers open <session> [project]` opens them from the CLI.


**Dashboard topology** (`src/dashboard/`, `src/cli/views/`). Everything lives on the
private `-L tack` server. Each view (sessions, prs, hold, inbox, insights, tickets,
todos, remote) is a session `tack-view-<name>` running `tack dashboard view <name>` with
the status bar off. `tack-dashboard` is composed of panes that each attach to a view
session with `TMUX` unset, because tmux cannot show one pane in two sessions; view
windows use `window-size latest`. `s` rearranges the panes (`layout.ts`); tickets,
to-dos and remote open in their own window; a picker or confirmation zooms the pane
that opened it.

- **Pane chrome.** Each pane's border carries its title (`@tack-title`); views running in
  the dashboard render no heading of their own and no key footer. Confirm prompts,
  remote host lines, notices and modal hints stay in the pane.
- **Key bar.** `tack-dashboard` has a bottom status bar showing the active pane's keys.
  Each view publishes its hint once per change to the global `@tack-hint-<view>`;
  `syncKeyBar` wraps it to the window width into that view's pane options
  `@tack-keys-0..2`, which the `status-format` lines read, so focus changes need no view
  involvement. Multi-pane windows append the focus keys once. The bar uses as many lines
  as the longest hint needs (at most three) and is resynced on publish, relayout and
  terminal resize.
- **Resize repaint.** Ink erases its previous frame relative to the cursor, which a
  resize invalidates (tmux trims rows on a shrink, and Ink's first frame after the event
  is laid out at the old width). Views clear the screen and repaint the whole frame
  shortly after each burst of resizes.

- **Shared state** is `TACK_HOME/dashboard/state.json` (selection, range, archived
  filter, layout, notices, launcher warnings), written atomically under a lock and
  watched by every view, with a 1s poll as fallback. A missing or corrupt file reads as
  empty.
- **Launcher.** `tack dashboard` requires tmux ≥ 3.0, ensures the sessions, attaches in
  the foreground and runs background duties (PR, Jira and remote polling, watcher
  restarts, monitors, base cache) unless `tack host serve` holds the duties lock; it then skips
  them silently and takes them over if the lock is released or goes stale. A view hands off by writing a request for the launcher's client
  and detaching it; the launcher runs it on the full terminal and reattaches. A view
  attached on its own runs the hand-off in its own terminal.
- **Lifecycle.** `q` kills the dashboard and view sessions; `prefix d` leaves them for
  the next launch. Sessions tagged with another code version, config or `TACK_HOME` are
  recreated. A view that exits with an error stays on screen until restarted. Views pause
  polling while no client can see them.
- **Prefix bindings.** `N`, `B` and `R` pressed in the dashboard run in place of the
  launcher's client, which then reattaches; `B` and `R` act on the selected session.
- Pane-navigation bindings saved by older versions in `@tack-dashboard-saved` are
  restored on launch.

- **`tack dashboard`** — a tmux session of Ink views: live Session → Agent → PR tree (a selected
  session's tree lists `Supervisor` and, when non-zero, `Connections` cost lines, and each
  collapsed `pr-fix` row sums its PR's fix records, so row costs add up to the session total), pid-based
  liveness and a change-driven refresh loop. Live supervisors mid-turn show a cyan
  spinner and `working <elapsed>` badge, with a working count beside live in the
  header. Pending prompts show needs-input; finished agent work not yet viewed is shown separately as unread once no agent is pending or live. The spinner ticks only
  while a session is working. Session keys: `j/k enter/o v m O p J c b B x a d z q`.
  At ≥140 columns it opens on the board layout: sessions above hold on the left, inbox above PRs
  on the right (`dashboard.panes`, default 80/20 per column; each column must sum to 100). Under
  140 columns the board is one column of sessions, hold and PRs. The launcher records the resolved
  sizes in dashboard state so relayouts reuse them. Tab order is sessions, hold, inbox, PRs.
  `s` cycles inbox (beside the list) → board → split (list + Insights) → list-only → full-screen Insights. The dashboard opens on board in wide terminals. Inbox lists pending prompts and errors oldest first; waiting screenshot sessions also appear there, and Enter attaches the terminal; wide terminals show it beside the session list, and narrow terminals show it full-width. `tab` / `shift-tab` or the tmux prefix with an arrow key move between panes. The inbox can approve plans, send plan feedback, select permission or single-question options, and reply to text through the live session. The `error` awaiting reason records supervisor API failures through Claude Code’s `StopFailure` hook; authentication failures show login and restart guidance with the available source text. Otherwise, the message prefers error details over the last assistant message, prefixes either with the error type when present, and falls back to a generic API error when neither is available. Messages are trimmed, stripped of leading decorative glyphs, and capped at 20,000 characters. A successful Stop, submitted prompt, or restart clears it. Sessions without stored awaiting input also surface recoverable failed agents and orphaned agents after 60 seconds as derived error items, excluding archived and on-hold sessions. Press `r` on an error to restart the session. Stale or offline prompts are refused. Permission prompts and missing details show a captured pane tail.
  Narrow terminals start with
  the list and retain access to full-screen Insights. `[` / `]` select
  7d / 30d / 90d / 1y / all (default 30d). Resizes update the layout.
  Insights aggregates **all** sessions, including archived ones, into local calendar
  day/week/month buckets: sessions, agents (including fixer agents), PRs opened
  and merged, tickets linked and done, supervisor + agent tokens and cost, per-repo totals,
  absolute deltas vs. the previous equal-length period, and daily contributions.
  PR opening uses the link's `created_at`; merge uses GitHub's `mergedAt`, persisted
  as `session_prs.merged_at` (legacy merged rows fall back to `updated_at`). Ticket
  completion uses `updated_at` for current `done` rows as an approximation. Costs
  use creation dates; repo costs include agent spend only, sorted by agent count.
  Ranges include today through now; comparison uses the same local dates/time in
  the preceding period. A model table in split/full views shows sessions by
  `supervisor_model`, agents by `model` (including PR-fix), and their combined
  tokens and cost; NULL handles use "unknown". Tokens sum input, output, cache
  reads and cache writes, attributed to creation dates like cost, and excluded
  from contributions. Session token columns default to zero without backfill.
  Headless supervisor usage overwrites with the latest runtime figure, matching
  cost even on resume; interactive transcript recovery overwrites both with
  cumulative figures. Model rows sort by cost, tokens, agents, sessions, then name.
  Tables size to remaining rows or drop whole; narrow model tables stack fields.
  Operational cost (§5) gets its own `Operational` KPI and pairs with session cost
  (supervisor + agents) in the Cost chart; it is excluded from contributions, the
  model table and repo totals.
  Full-screen Insights uses two columns with a repo table.
  Time series use block heights (▁▂▃▄▅▆▇█, · for zero), with shared scales for
  paired rows, full-word labels, totals and peaks when space allows, and dated
  axes with bucket units. Short series stretch by whole columns per bucket.
  Heatmap shades (░▒▓█) have weekday/date labels and a separate legend with the
  maximum per day; blanks mean out of range. Aligned KPIs show signed changes
  vs the previous period, preserving meaning without color. A grouped read every
  5s catches archived changes too; identical stats never trigger a repaint.
- **PRs** — `gh pr list` per touched repo, matched to `tack/pr/<sessionId>/…`
  branches or stored session PR head branches, upserted into `session_prs`. `p` opens the PR actions menu: pick All PRs
  or one PR (skipped for a single PR), then open, copy link (single PR), poll, review
  with a persona, toggle auto-fix for that target, or use `s` to squash and rebase a single PR onto its base.
  Existing PRs adopted with `link_pr` (`src/session/link-pr.ts`) are ordinary rows with
  `linked_at` set (discovery never clobbers or drops them): `ready_promoted_at` is latched so they
  are never auto-promoted, and pre-link feedback/CI is baselined as handled
  `not_applicable` from any author (not just `prWatch.allowAuthors`). `fix_pr` includes existing comments from any author automatically; name a sourceId or URL in `prompt` to focus on or revisit one, or use `skipExisting: true` for an unrelated change; live failing CI is included when enabled. Changes go through `fix_pr`; comments explicitly requested by the human go through `post_pr_comments` with per-call approval; `unlink_pr` removes only linked rows.
  With `autoLinkPrs` (default `true`), PR URLs in the human's messages are linked the
  same way without the supervisor (`src/session/auto-link-prs.ts`): the attended claude
  `UserPromptSubmit` hook (`__approve-prompt`, ~20s budget) does it per prompt and adds a
  note to `additionalContext`; headless runs and hookless attended runtimes link the
  prompt before launch and append the note. The supervisor calls `link_pr` only for
  URLs that weren't auto-linked. Project matching parses each project's `origin`
  remote locally before falling back to `gh repo view`.
- **Documents** — session context in `session_documents`, linked through
  `src/session/documents.ts` (the single entry point): `tack session create --doc`,
  `tack session docs <session> --add/--remove`, dashboard `S` → `L` (`a` add, `o` open,
  `x` remove), the supervisor's `link_document` / `unlink_document` / `list_documents`,
  and, with `autoLinkDocuments` (default `true`), Confluence and Google URLs in the
  human's messages (never PR URLs). Remote links are references only: no fetch, no
  cache. Local files (pdf, images, md/txt/csv/json, ≤ 25 MB, symlinks resolved) are
  copied to `documents/<sessionId>/<docId>/<basename>`; unlinking deletes the copy and
  session delete removes the directory. Each human prompt (the `__approve-prompt` hook,
  or `promptWithAutoLinks` for headless/hookless runs) appends a note listing documents
  with no `announced_at` and stamps them. The supervisor gets the documents directory in
  its read grants, reads stored files directly, and fetches remote ones live with its own
  MCP servers or WebFetch; it carries what matters into the shared contract and spawn
  prompts. Agents get no document access. The dashboard shows a `📄 N docs` rollup and a
  `DOC` line per document under the selected session (list and board layouts).
- **JIRA tickets** — linked by the supervisor (`link_jira_ticket`/`unlink_jira_ticket`),
  stored in `session_jira_tickets`, and shown under the session's PRs (collapsed
  roll-up + per-ticket rows colored by status category) in `tack dashboard` and in
  `tack session show`. The dashboard refreshes status every 2 minutes via one long-lived
  Atlassian MCP client (`src/projects/jira.ts`); `t` → `p` polls now, sharing the
  background tick's in-flight guard so the two never overlap. `t` → `o` opens the session's
  tickets; `t` → `t` lists every ticket linked to any existing session, archived included
  and regardless of `z` (one `listAllSessionJiraTickets` join, read on the 1s tick only
  while the view is open). Open work comes first, newest link first within each status,
  one row per session, with the session's state; `f` (status), `a` (archived) and `/`
  (text) filter it, `g` jumps to the session (turning `z` on for an archived one) and
  `P` polls the filtered entries' sessions. Done is green, so it reads apart from
  merged-PR magenta.
  The Jira watcher may start and assign an unassigned ticket, or transition it to Done and add one comment in update mode.
- **Lifecycle** — nested under `tack session`: `stop` (SIGTERM the session +
  agents + PR watcher), `archive`/`unarchive`, `delete` (kill pids, purge worktrees
  + artifacts, cascade DB rows). With a config (every caller passes one when it
  loads), delete first runs `removeWorktree` for each agent row with a branch in a
  configured project (worktree, local branch, `refs/tack-base` ref), `git worktree
  remove --force`s each supervisor snapshot, and `git worktree prune`s the affected
  repos; each step is best-effort and never blocks the delete. Archive keeps branches
  so the session can resume. `tack prune` (`src/worktree/prune.ts`) cleans refs that
  older deletes leaked: local `refs/heads/tack/[pr/]<ses>/…` and
  `refs/tack-base/[pr/]<ses>/…` whose session is not in the DB (archived included),
  skipping branches checked out in a live worktree and, without
  `--include-unpushed`, branches with commits on no remote (a kept branch keeps its
  base ref). Dry run unless `--apply`; never touches remotes. Archive stamps `agents.interrupted_at` only on
  running/pending agents before stopping them, then hides the session. Plain stop
  never stamps. Unarchive restores active status, clears each interruption stamp,
  and relaunches exactly those agents as pending (including dependency gating).
  A failed relaunch records the agent's error and continues restoring the rest.
  Restored agents with `resume_ref` continue the runtime conversation with a short
  continuation prompt: Claude uses `--resume`, Codex uses `exec … resume`.
  Without a handle they run the original prompt in the same worktree. Normal
  first runs stay fresh; continuation retries keep resuming the active conversation. Unarchive does not launch the
  supervisor: rejoin via `tack session resume <id>` or dashboard `enter/o`.
  Empty sessions are discarded on detach: when the human detaches from an attended
  `session create` / `session resume` (including tmux prefix N/B/R, which return
  through the outer process), `discardEmptySessionOnDetach` deletes the session if
  `isDiscardableEmptySession` holds — the runtime supports the prompt hook (which
  stamps `sessions.first_prompt_at` on any submitted prompt), no prompt was ever
  submitted, no title, no stashed seed prompt, no agents, PRs or Jira tickets, and
  not archived. The migration backfills `first_prompt_at` for existing sessions so
  they are never eligible. `stopSession` never signals the current process, since
  an attended session's pid is the create/resume process itself.
  Hold sets the status and turns PR auto-fix (`pr_fix_enabled`) off; unhold returns it to active and turns auto-fix back on, even if it was off before the hold. Neither stops running processes; on-hold sessions remain open and sort below other dashboard sessions. Dashboard `h` toggles hold.
  Archive and delete first close the session's PRs that Tack opened and that are
  still open (`closeSessionPrs`): `gh pr close` with a comment naming the session,
  without deleting the branch, then the row is marked `closed`. Linked (`link_pr`)
  PRs stay open. Delete must close first because its PR rows cascade away. A failed
  close (unconfigured project, missing `gh`, GitHub error) never blocks the archive
  or delete; the CLI, dashboard and ops tools report it with the PR URL. Unarchive
  does not reopen PRs.
  Dashboard `a` archives immediately when there are no PRs to close and otherwise
  asks first (`y` only); delete's confirm names the PR count. Closing runs in the
  background and the notice reports closed/failed counts. `a` confirms unarchive
  with the interrupted count and reports the resumed count; `z` reveals archived sessions.

### Pre-PR agent continuation

`continue_agent({ agentId, prompt, model? })` is plan-gated like `spawn_agent`.
Prefer it for follow-ups or reconciliation on a unit an agent already owns; use
`spawn_agent` for new units. It reuses the same row, conversation and worktree.
Only done/failed agents in this session qualify; pending/running/stopped agents,
PR-fix rows, agents with an open/draft session PR (use `fix_pr`), missing resume
refs or worktrees, and cross-runtime model switches are refused. Same-runtime
model switches are allowed. Each next-turn prompt has its own artifact; the
original assignment remains intact. Output reflects the latest invocation,
the diff stays cumulative, and cost/usage accumulate with streaming updates
replacing only the current invocation's contribution. The active prompt persists
across interruption, unarchive and transient retry.

### Restart session processes

`session restart <id>` (dashboard `S` → `r`) stops the supervisor even mid-turn or with a
pending plan, revives dropped agents, and restarts a dead or stale PR watcher when
there are watchable PRs or unresolved dependencies. It parks the replacement in
tmux with a restart seed; `session resume` attaches. Without tmux it stays stopped
until resume. `--all` covers active sessions and parks only supervisors that were
running. Archived sessions cannot be restarted. The deprecated `refresh` and
`reconnect` commands remain hidden aliases.

Interactive `session resume` automatically refreshes stale idle processes before
reattaching, without reviving agents. A pending plan, mid-turn supervisor, or live
headless runner blocks automatic supervisor refresh; a stale watcher can still be
refreshed independently. The replacement receives the restart seed.

Code versions are memoized per process: content hashes of the entry script's Tack
source tree (`bin`/`src` TypeScript, package manifest and lockfile), including
uncommitted edits, or executable size/mtime for compiled Tack. Missing stamps on
live legacy processes count as stale; `unknown` versions never do. Watchers stamp
their own code and config versions at startup. Config versions are SHA-256 hashes
of `CONFIG_PATH` contents, read fresh on every check. A live component is stale when
either code or config differs; missing/unreadable config returns `unknown`. Ops stamps code and config versions in its state.json; `tack ops` resumes a stale conversation with a restart notice, whether the previous ops process is live or stopped. The notice and ops's standing instructions tell it to re-check session and PR state rather than repeat status from earlier turns.

Ops has read-only, prompt-free access to all of `TACK_HOME`.

The ops source tools list, search and read the running Tack build. Compiled builds embed the source; `bun run compile` builds a host binary and `bun run compile --all` builds darwin-arm64, darwin-x64, linux-x64 and linux-arm64 assets. The boot worker is an additional build entrypoint so standalone executables embed it. A `vX.Y.Z` tag triggers the release workflow, which requires the tag version to match package.json and publishes the binaries, SHA256SUMS and install.sh.

Ops config edits: `read_config` returns the raw authored config (with
`connections[].mcpServers[].env` and `.headers` values redacted), the effective scalar settings. `preview_config_update` takes ordered `set`/`unset` changes on segment paths;
`projects`/`personas` entries are addressed by `name` and `models` by `key`, since
keys like `gpt-5.1` contain dots. It edits the raw export, so defaults are never
written, and rewrites only the touched top-level properties, keeping comments and
the other blocks byte for byte. The candidate is written to a temp file beside the
config and validated by `loadConfig`. Nothing is written yet: the preview returns a
single-use, in-memory `previewId` with the reason, paths, warnings and unified diff,
and the ops agent writes these in chat. The diff the agent sees redacts
`connections` env/header values, like `read_config`. `update_config` takes
only the `previewId` and elicits the same field-less Accept/Decline form as plan
approval. Only an accept writes. Decline or a dismissed form returns to chat, where
the agent asks what to change. Missing elicitation or an elicitation error fails
closed, and the ops agent is told to send the human to `tack config edit`. The write
is an atomic rename, done only if the file's SHA-256 still matches the one the diff
was computed from. Redacted placeholders cannot be written back. Rewriting computed `connections` values requires `tack config edit` to avoid baking secrets into literals. Changes to access settings carry a warning in the preview; boot changes include a shell-command warning. Supervisors have no config write tool. Replacing a project
keeps its `boot` and `agentSandbox` when omitted. A write changes the config hash, so every live session is
marked stale; this is not restamped. Launch-time settings (`autoOpenPrs`,
`autoLinkPrs`, `autoLinkDocuments`, `draftPrs`, `roles.supervisor`, `personas`, `jira`) need `tack session restart`. Per-call settings (`projects`, `models`) apply on the next session tool call. Ops reloads on the next opening; `tack ops --restart` forces a reload.

Ops can query the state database through a separate read-only SQLite connection with `query_only` enabled. A single-statement allow-list restricts queries to SELECT, WITH, EXPLAIN and selected read-only PRAGMAs; results have a row cap and indicate truncation. No approval gate is needed because the connection cannot write. There is no statement timeout, so a pathological query can block the ops MCP server until `tack ops --restart`.

Dashboard `C` opens config in `$VISUAL` / `$EDITOR` (fallback `vim`, else `vi`) in every layout,
even with no sessions. Unchanged config shows a notice; invalid edits retain the
previous config without refreshing sessions. Valid changes reload dashboard config
and use guarded bulk refresh of stale processes, reporting refreshed,
blocked, and failed counts. Claude's prompt-submit hook stamps the best-effort
turn marker; Stop and Notification (`idle_prompt`) hooks clear it. The idle
notification covers Esc interruptions, which do not fire Stop. On Stop, `__turn-end` also
reads the hook's stdin on a best-effort basis. It takes the final assistant message
from `last_assistant_message`, falling back to the last assistant text in the JSONL
`transcript_path`. If that message ends in a question (`endsWithQuestion`, in
`src/cli/question.ts`), it marks the session awaiting input with reason `"question"`.
The detector ignores trailing fenced code, emphasis, closing quotes and brackets.
`idle_prompt` never touches the awaiting flag. Empty or invalid input only clears
the turn marker. Adapters without
these hooks leave it null. A live headless runner is always treated as busy.

A native permission dialog ("Do you want to proceed?") also flags the session.
Claude's `Notification` hook with matcher `permission_prompt` runs `__await-input
<id> permission`. That sets reason `"permission"` only if no plan or question is
pending, and touches the marker `LOGS_DIR/<id>/permission-pending`. Three events clear
reason `"permission"` and remove the marker:
- the all-tools PostToolUse hook, after the human answers Yes and the tool runs;
- a submitted prompt, after the human answers No or presses Esc;
- `Stop`, as a backstop.

`idle_prompt` doesn't clear it. The PostToolUse hook is an `sh` guard on the marker,
so an ordinary tool call never starts a Tack process.

### Frontend verification sessions

The supervisor's plan-gated `verify_pr { pr, prompt, frontend?, model?, replace? }` and CLI `tack session verify <session> --pr <n> --prompt <text> [--frontend <project>] [--model <key>] [--replace]` start an attended Claude in Chrome session. `screenshot_pr` and `tack session screenshot` are aliases. Browser tools are denied in every other Claude session Tack launches. The workspace type remains `screenshot`; it borrows the project's primary worktree.

Before creating a row, start refuses closed or merged PRs, missing head branches, projects without boot, unavailable or non-Claude models, and an active session for the PR unless `replace` is set. An explicit frontend must have `frontend: true` and boot. Otherwise the PR project is selected if it is a frontend, or the unique frontend with boot whose dependency closure includes it. Multiple candidates are refused and listed. If none matches, the PR project is used when its boot or boot recipe has a URL, with a note; otherwise start refuses and explains how to configure a frontend. Tack persists the selection in `verification.json` beside the existing screenshot sidecars.

Start locks the session's primary worktree for the PR project, checks out the remote PR head, and parks the attended wrapper in tmux. The lock serializes verification, PR fixes and manual editing; dirty worktrees are never reset. The wrapper releases the lock when it finishes. Start returns `{ agentId, pr, frontend, model, attach, launched, switchedClients, note, carriedOver?, replaced? }`; attached supervisor clients are switched to it and returned on exit. Without tmux, attach runs the wrapper in the foreground. The dashboard can attach from the agent picker or Inbox.

`stop_verification` (alias `stop_screenshot`) ends a pending or running session, returns switched clients, unboots and restores displaced servers, and records `not_published`; an ended row reports `alreadyStopped`. `replace: true` stops the existing row only after all other refusals pass, then starts another. `focus_verification` (alias `focus_screenshot`) switches attached supervisor clients to a live session and refuses ended rows. All three tools are plan-gated. Status and output expose `attached`, `activity`, `frontend`, `screenshots`, `screenshotPublish`, `checks` and `checkSummary`. Unpublished checks and screenshots carry over to the next run on that PR.

The wrapper marks the row running (its pid), waits in tmux until a client attaches, then
spawns `claude` with `ClaudeRuntime.interactiveCommand` in the worktree:

- `--chrome`, after a `claude --help` probe; a CLI without it fails the row naming the
  required Claude Code version.
- Read-only and shell-less: Edit, Write, MultiEdit, NotebookEdit and Bash are denied, as are
  the subagent and plan-mode tools.
- The `tack` server exposes `boot_app`, `record_check`, `attach_screenshot`, `finish_verification` and its alias `finish_screenshots`. Both finish tools require human approval.
- Only in verification sessions, Claude in Chrome tools are auto-allowed except `navigate` and `tabs_create_mcp`. Their PreToolUse hook `__screenshot-url-guard` explicitly allows http(s) localhost, 127.0.0.1 and [::1] URLs and denies other URLs. Scheme-less values are checked as https and back/forward navigation is allowed; unreadable input is denied.
- The session brief includes the PR, frontend, changed files, prompt, carried-over work and a test plan. It requires a new localhost-only tab, no credentials or real member data, and exact reporting of boot or browser errors.

`prepareInteractive` records workspace trust for the worktree only; no allow rules are
written into the PR checkout.

- `boot_app { projects?, agents? }` runs `bootSession` for the row's project pinned to its own
  worktree, its declared `boot.dependsOn` closure and any other requested project (each from
  its single session worktree, or a default-branch checkout when none exists), all with `steal`,
  and returns choices for ambiguous projects; the agent asks the human and retries with `agents` IDs,
  and polls each `status` probe for up to 180s, returning
  `{ project, status, url, error?, logTail?, dependencyOf?, note? }` with the own project first.
  A dependency already running in the session is waited on, not rebooted. The dependency and
  extra boot links the run starts are recorded (lock + plan path) in
  `screenshots.started.json`; servers it takes over from other sessions, including dependency
  checkouts (`agentId: null` plus their worktree path), in `screenshots.displaced.json`. Screenshot worktrees never count for
  automatic boot selection or the servers listing.
- `attach_screenshot { path, caption }` accepts any absolute path, since Claude in Chrome picks
  the save location. It must be a regular file by `lstat` (symlinks refused) and is read
  through one `O_NOFOLLOW` descriptor. It may be at most 10 MB and must be a PNG or JPEG by
  magic bytes. Tack copies it to `<artifacts>/<session>/<agent>/screenshots/<caption-slug>.<png|jpg>`,
  links the copy as a session document (`added_by = 'agent'`, title = caption) and records
  `{ docId, path, file, caption }` in `screenshots.manifest.json`. At most eight; attaching
  the same source path again replaces its entry and document.
- `record_check { title, expected, actual, status, steps?, screenshotPath? }` stores up to 30 pass, fail or blocked checks in an artifact manifest. Re-recording a title replaces it; a screenshot path must match an attached image.
- `finish_verification` and its alias `finish_screenshots` require per-call human approval, publish and are idempotent: a recorded `published` or
  `no_screenshots` is returned as is. It returns the record and tells the model to tell the
  human they can exit.

Publishing (`publishScreenshots`, `gh` as an injectable runner, the PR URL's repository)
creates `tack/screenshots/<session>` from the PR base's head if missing and `PUT`s each copy
to `pr-<n>/<agent>-<file>` (PNG or JPEG) on that branch (`Add screenshot for #<n>`). It embeds
the commit-pinned blob URL with `?raw=true`. The PR head branch and diff are never touched.
It then re-reads the live PR body, replaces or appends the block between
`<!-- tack:screenshots:start -->` and `<!-- tack:screenshots:end -->` (`## Screenshots`, then
an image and caption line per entry when there are no checks). With checks it uses `## Frontend verification`, names the frontend and pass/fail/blocked counts, lists failures first with expected and actual results, and places images under `### Screenshots`. It patches the body and stores it as the session PR's
`body_ref`. Text outside the markers is never changed. A failure records `failed`, sets the
agent error and keeps the documents; calling `finish_screenshots` again retries.

When claude exits, the wrapper finalizes: it recovers token usage from the transcript (cost
from pricing). If nothing was published, it records `screenshotPublish.status = "not_published"`
and keeps the attachments. It writes a short output summary, unboots the row's servers,
tears down the recorded dependency/extra links this session still owns with the same plan
path, then restores displaced ones in their original session (skipped when that session is
gone or archived, the worktree is missing, or the project is already running there; a
dependency checkout reboots via `bootSession` without steal), and sets `done` on a normal exit or `failed` with the reason. SIGTERM
or SIGHUP (stop, or the tmux session closing) finalizes the same way. `stopAgent` also kills
the tmux session, records `not_published` and unboots, in case the wrapper never started. A
stop that is already recorded is kept. A later `verify_pr` for the same PR carries over
the manifests of the latest `not_published` or `failed` run so it can publish. `read_agent_output`
shows `screenshots: [{ docId, caption, path, url? }]` and `screenshotPublish`.

Screenshot rows are excluded from `check_conflicts`, `open_pr`, `continue_agent` (run
`screenshot_pr` again), `review_agent`, restart revival, archive/unarchive resumption and PR
discovery. The dashboard labels them `screenshot #<n>` and shows `attach` while pending, then
`published`, `publish failed`, `no screenshots` or `not published` once done.
`browser.chromePath` is still accepted by the config schema but ignored, with one warning at
load. Tests inject the claude spawn, the `--chrome` probe and the `GhRunner`; they never
launch Chrome or claude, or call GitHub.

### Worktree editing and manual workspaces

`tack session edit <session> [agent]` (`src/session/edit.ts`) opens an existing
worktree in `$VISUAL` / `$EDITOR` (fallback `vim`, else `vi`), rooted at the tree;
afterwards it prints the branch, Git status and, for an open PR, a push hint. It
observes only — never commits or pushes. Dashboard `T` → `e` (and `v` → `e`) prints the summary and opens a shell in the worktree; exit returns to the dashboard. Set `dashboard.shellAfterEdit: false` to skip that shell; it does not affect `T` → `enter`.

Internally every human workspace is an `agents` row with `workspace_type = 'manual'`. Users
see two names: a **scratch workspace** (no `session_pr_id`, dashboard label
`scratch`) and a **PR workspace** (`session_pr_id` set, label `PR #N`).
`--new [project]` creates a scratch workspace (`src/session/manual.ts`): a clean
`tack/<session>/<id>` worktree from `createWorktree` (fresh remote default branch,
fork point pinned) recorded with `status = 'done'`, no runtime/model/pid/
resume_ref/refs and zero cost. `finished_at` stays NULL so it never reads as unread
agent work. Omitted projects resolve only when unambiguous (one configured project,
or one project among the session's agents). `edit --project <name>` opens the project primary under a manual lock; `edit --pr <number>` checks the PR head out there under that same lock. The dashboard picker offers primaries and PRs alongside scratch workspaces. A locked or dirty primary cannot be switched to another PR. The older `shell --pr` workspace flow retains its tracked branch. The summary shows its PR, ahead/behind counts, push hint, and any in-flight fix warning. Humans commit and push these branches with git; `open_pr` refuses linked rows. For scratch rows the summary says to ask the supervisor for a PR or discard. The supervisor opens a PR from a scratch workspace only when the human asks, never at wrap-up or under `autoOpenPrs`.

**Shells** (`src/session/shell.ts`). Dashboard `T` (also `v` → `n`) opens one picker for
the selected session, built by `shellPickerOptions`: one row per open/draft session
PR with a head branch and configured project (merged with its live PR workspace),
then the other workspaces still on disk (with a cheap uncommitted/ahead marker),
then other agents' worktrees; the dashboard prepends the primaries. The list holds
only active worktrees and shows `No worktrees yet · n to create one` when empty. `n`
switches to a project step listing every configured project ordered by
`manualProjectCandidates` (`enter` shell, `e` editor, `esc`/`q` back to the list)
and hands off a `manual` launch for the choice. `enter`
hands off a `shell` `Launch` (creation, if needed, runs first on the normal screen
via the `manual` launch). `runWorkspaceShell` prints a `tack workspace` banner and
the `worktreeEditSummary`, then runs `$SHELL` (fallback `/bin/sh`) in the worktree
with `TACK_SESSION_ID`, `TACK_WORKSPACE_ID` and `TACK_PR_NUMBER` (when linked).
`workspaceBase` (`src/session/edit.ts`) picks the base the banner, the edit summary
and `TACK_BASE_REF` / `TACK_FORK_POINT` (`git merge-base <base> HEAD`) report:
`origin/<session_prs.base_branch>` for a PR workspace when recorded, else the
remote default (`remoteDefaultBranch`), else the pinned `refs/tack-base` fork point
(or `diff_base`), labelled `fork point`. The summary adds `Base: <ref> · N commit(s)
on this branch — git log --oneline <ref>..HEAD`, a `git fetch origin <branch> &&
git rebase -i <ref>` recipe, and for a PR workspace the `--force-with-lease` note.
Every git call there is best-effort: an unresolvable base drops the lines and env
vars. Scratch and agent branches stay upstream-less on purpose (agent worktrees use
`--no-track`; with `push.default=upstream` a tracked `origin/main` would make a
stray `git push` target main). The dashboard's post-edit shell gets the same env.
Workspace shells run in detached `tack-ws-<agentId>` sessions on Tack’s private tmux server by default, with a persistent return hint. Detach parks the shell and `T` reattaches; `dashboard.shellInTmux: false` selects direct spawning. Discard, archive and delete kill the corresponding workspace sessions. When the shell exits or detaches the dashboard shows `shellExitNotice` (for example `PR #12 ·
ahead 1 · git push to update`). `tack session shell` resolves its target with
`resolveShellTarget`, which behaves like `edit`.

**Discard** (`discardManualWorkspace`; dashboard `T` → `D`, `tack session discard`)
refuses non-manual rows and any workspace that an open or draft session PR was
opened from (`session_prs.agent_id`). `manualWorkspaceRisk` counts at-risk work:
`git status` changes and local-only commits. For a scratch workspace these are
commits past the pinned fork point. For a PR workspace they are commits ahead of
`origin/<head_branch>`. When the worktree directory is gone, the leftover local
branch is read instead. At-risk work needs `--force` (or the dashboard's `y`, whose
prompt lists it). Discard then runs `removeWorktree` (worktree, local branch and
base ref), never touching a remote, and deletes the row. Only amendments and
`pr_fix_runs` reference agents by foreign key, and a manual row owns neither, so
the row drops out of every listing.

A manual row is the human's work, never a conversation: `runAgent`,
`runAgentToCompletion`, `spawnAgentRunner`, archive/unarchive, `continue_agent` and
`review_agent` all refuse or skip it. Everywhere else it is a worker:
`check_conflicts` includes it (uncached, since hand edits don't touch the row, and
counting untracked files), `read_agent_output` reads its diff live, `open_pr`
commits leftover edits then captures the diff before pushing, and `fix_pr` on its
PR falls back to a fresh `pr_fix` (no lineage to continue).

### PR watch

Once a session has open PRs, a detached watcher (`tack __watch-prs <session>`,
`src/prwatch/watch.ts`, pid in `sessions.pr_watch_pid`, log at
`logs/<ses>/pr-watch.log`) polls them every `prWatch.intervalSeconds`. `open_pr`
starts it; the dashboard refreshes PR status on mount and every
`prWatch.intervalSeconds`, restarting it for any active session with an open PR
and a dead watcher. It exits when the session is archived/gone or no PR is
open; `stop`/`archive` SIGTERM it.

Out-of-cycle polling is available through `tack session poll-prs <session>`, dashboard
`p` → `p` (all PRs or one), or supervisor `check_prs` with `refresh: true` (read-only by default). These
refresh each watchable PR's status first, persisting merged/closed states immediately.
Only if any PRs remain open do they send SIGUSR1 to a live watcher or start a missing
one; feedback handling happens asynchronously. Per-PR refresh failures retain the
stored status and do not prevent other PRs from refreshing. Targeting one PR
(`triggerPrWatch(..., { prId })`) refreshes only that PR's status; the woken pass
is still session-wide, and `no-open-prs` then means that PR isn't watchable. SIGUSR1 interrupts its
sleep; requests during a pass coalesce into one immediate extra pass. Passes never overlap and all normal fix guards still apply.

The per-session auto-fix toggle defaults on. `tack session pr-fix <session> [on|off]`,
dashboard `p` → All PRs → `f`, `/pr-fix [on|off]`, and the supervisor tool `set_pr_fix`
expose it. Each PR also has its own switch (`session_prs.pr_fix_enabled`, default on),
set from dashboard `p` → that PR → `f` (`setPrFix(..., { prId })`). Effective auto-fix
for a PR is `session && pr`; turning a PR on while the session is off still records it
and says so. Hold/unhold drive only the session switch. When off for a PR, the watcher
continues polling, completing existing fixes and promoting ready drafts, but does not
record new feedback or spawn automatic fixes for it. Turning either on wakes the
watcher (a PR switch polls just that PR first). `check_prs` reports each PR's
`prFixEnabled`. Explicit `fix_pr` remains available.

Each pass, per PR: `gh pr view` plus, for a PR that isn't merged or closed,
`gh pr checks` → persist state/mergeable/base/head, `review_status` and `ci_status`;
skip merged or closed; wait if a fixer agent is in flight; finish (post-fix) any fix agent that
completed; otherwise gather **new** feedback — unresolved review-thread comments,
non-empty review bodies, conversation comments from allowed authors (`prWatch.allowAuthors`), minus anything
already in `pr_feedback` or carrying the `<!-- tack:pr-watch -->` marker — and,
if there is any or `mergeable == CONFLICTING` (UNKNOWN = retry next tick), spawn a
fix run with origin `auto`, subject to `maxFixRunsPerDay` per PR per rolling
24h. The cap counts `pr_fix_runs`, not agent rows, so reusing one fix agent spends
budget on every run (failed automatic runs and legacy NULL-origin runs count;
supervisor `fix_pr` runs are exempt and do not count). The `open_pr` base-conflict hand-off also uses
origin `auto` and enforces this cap.

PRs opened through `open_pr` default to drafts: `draftPrs` (default true) forces
`--draft` even when its `draft` argument is false. With `draftPrs: false`, the
argument is honored. The tool persists the resulting state as draft or open.

With `prWatch.enabled` and `prWatch.autoReady` (both default true), the watcher
runs a readiness gate after gathering feedback and before spawning fixes. It calls
`gh pr ready` only for a draft with mergeability exactly MERGEABLE, no active or
awaiting-post-fix agent, no fresh/released feedback, and no stored pending/failed
decisions. Every non-CI feedback row must be handled with decision fixed, declined
or not_applicable and a `reply_ref`; silently declined unreported items do not
qualify. Current-head checks must all be settled and none failing/cancelled; zero
checks is green. Checks are fetched once per poll regardless of `fixCi`, shared by
readiness, failure ingestion and `ci_status`; fetch errors block readiness. A clean PR qualifies
without any prior fix run. On success the watcher latches
`session_prs.ready_promoted_at`, persists state open and logs it. The latch is never
cleared, so a human returning the PR to draft is respected. Promotion failures are
logged and retried next tick. Disable `autoReady` for manual promotion.

Every poll (`pollPrStatus`, shared with `fix_pr` and the dashboard's poll) fetches
checks on the current PR head using `gh pr checks --json` (GraphQL
`statusCheckRollup` for older gh) and stores `ci_status`: failing if any check
failed, else pending if any is pending, else passing, or none for zero checks. A
failed fetch keeps the last stored value. `review_status` maps `reviewDecision`
directly; when it's empty (no required reviews) it falls back to each author's
latest approved / changes-requested / dismissed review, with changes requested
winning over approval. Discovery (`upsertSessionPr`) never writes either column, and
`check_prs` reports both as `ciStatus` / `reviewStatus`.

With `prWatch.fixCi` (default true), the watcher ingests failures from those checks. Wait until
no check is pending before ingesting any failures; reviews and conflicts still
proceed while CI is pending. Failed, cancelled, timed-out and startup-failure checks
become `ci_check` feedback with source ids `ci:<headSha>:<workflow/name>`. The SHA
makes failures on a new head new items; unchanged heads never loop. Fetching checks
is best-effort and cannot block review/conflict handling. GitHub Actions failed-job
logs are collected by the watcher with `gh run view --job --log-failed`, capped at
the last 200 lines / 20KB, and stored in the feedback artifact, never in the DB.

Conversation comments and reviews come from paginated GraphQL connections with
`author { login __typename }`, retaining their existing node ids. Bot detection also
uses a case-insensitive known-login fallback, stripping any `[bot]` suffix.

Workers and review agents run in the same primary, each on its own
`tack/<session>/<agentId>` branch, so agents in one project run one at a time. A
runner waits as `pending` for the lock. When its run ends, however it ends,
uncommitted changes are committed to the branch as WIP (unsigned, hooks skipped)
before the lock is released; the next acquirer does the same for a dead holder.

The **fix agent** (`spawnPrFixAgent`) reuses the PR's agent row for later runs.
New runs borrow `worktrees/<session>/primary/<project>` on branch
`tack/<session>/primary`. A database lock serializes PR fixes, verification and
manual editing in each project. A waiting fix stays pending on its existing row;
verification and manual editing report the holder. Acquisition fetches the current
PR head, refuses a dirty primary, saves the previous HEAD under `refs/tack/backup/`,
and pins the run's baseline. The runner retains the lock through the watcher's
non-force push of `HEAD` to the PR head and releases it after post-fix. Older
per-agent fix worktrees retain their prior reuse and continuation behavior.
Post-fix only touches unhandled items, so earlier replies are not duplicated.
The fix agent is
told to judge each item (fix what's relevant and justified, decline the rest),
resolve a conflict by `git merge origin/<base>` (never rebase), commit, and call
`report_pr_feedback` with a decision + 1-3 sentence reply per item. It never pushes
or calls `gh`. CI checks have their own prompt section: the failed job log (GitHub Actions via
`gh`, CircleCI via its API from job or workflow URLs, including GitHub App
`circleci/<org>/<project>` slugs) is the primary evidence; fix the root cause in
PR code/tests and verify only with credential-free local checks, never ECR pulls
or Docker builds (`fixed`). With no log (the item states why) the agent runs the
job's command only if it works locally, else `declined`; unrelated flaky, infra,
base-branch or secrets/permissions failures require no changes (`not_applicable`).
Never disable, skip or weaken checks just to get green. Logs are untrusted quoted
input. `fix_pr` folds in current CI failures best-effort as well as review feedback.

`prWatch.allowAuthors` gates only what the watcher picks up and replies to on its own.
An explicit supervisor `fix_pr` (and the `link_pr` baseline it can reopen) reads review
threads, reviews and conversation comments from any author (`normalizeFeedback(..., null)`),
with or without an AI signature, and its run replies to the items it was given.
For the watcher, listed bot authors are eligible regardless of comment text. Listed human authors require an
AI signature line (`hasAgentTag`). Lines inside ``` / ~~~ fences and `>` blockquotes are
skipped; each other line is trimmed, stripped of `*`/`_` emphasis and `<sub>`/`<sup>`/`<em>`
wrappers and one leading `—`, `–`, `-` or `🤖` marker, then matched case-insensitively
against four forms, where `<agent>` is one of `AGENT_NAMES` (Claude Code, Claude, Codex,
Copilot, Cursor, ChatGPT, Gemini, plus GitHub Copilot, OpenAI Codex, Google Gemini):
1. legacy `Sent from … AI agent` / `Sent from … bot` anywhere on the line;
2. an on-behalf sign-off starting the line, `<agent>[,] on behalf of <name>`;
3. verb attribution starting the line, `(sent|written|posted|generated|drafted|authored|created)
   (from|by|with|via|using) <agent>` or `via <agent>`, followed only by an optional link,
   `for|on behalf of <name>` and punctuation (e.g. `🤖 Generated with [Claude Code](…)`);
4. a `Co-Authored-By: <agent>` trailer.
An agent name mid-sentence or as a subject (`I asked Claude…`, `Via Claude I found…`), a bare
`— Claude` sign-off (a human may be named Claude) and unlisted agents do not match. Global and project
sections merge independently; legacy author arrays are read as bots.

The **post-fix step** (watcher): safety-net commit; if HEAD moved and `autoPush`,
push **non-force** onto the PR branch — a rejected push releases the items back to
pending for a fresh run off the new head; refresh an out-of-date PR description if unchanged on GitHub since the run began; then, if `reply`, post inline replies
through the review-thread replies endpoint. CI items share the conversation batch,
linking `[Failing check: <name>](<link>)` without quoting logs. Conversation comments and review bodies
share **one top-level comment per fix run**, even when there is only one item. Each
section links the original, names its author, quotes its first meaningful line
(skipping blank lines and HTML comments, stripping heading markers, capped at 200
characters), gives the reply, and cites the pushed fix SHA for fixed items. Human
authors are @-mentioned at most once per batch; bot logins are bold and never
@-mentioned. All replies end with `— Sent from <gh login>'s AI agent`, falling back to
`— Sent from an AI agent` when the login cannot be resolved. Inline replies cite pushed
fixes as `Fix: <sha>` after the reply text, matching the conversation sections. The batch
carries one signature and one final marker; every item records the same
reply URL. Posting failures are logged and the affected items are marked handled without retry, since the request may already have landed. All replies
end with the marker so Tack never ingests itself. Empty declined replies are skipped.
Unreported items become `declined` with no reply; a failed run marks its items `failed` (never retried
automatically). It's latched per item (`handled_at`) and per agent
(`post_fixed_at`), so it never double-posts. The agent stores the post-fix outcome
and full pushed SHA independently of its runtime status. If Tack cannot sign, it retains the feedback and proposal and retries each watch pass, reporting `awaiting_signature`; after 24 hours it fails the run. `wait_for_agents` waits for post-fix when watch is enabled, but returns for `awaiting_signature` so the human can unlock signing. The dashboard shows
`pushing` between successful runtime completion and post-fix completion, then
`done` only for a successful push, `no-op` for no commits, `rejected` for a rejected
push, or `unpushed` when autoPush is off. Failed/stopped runs keep their status;
legacy rows without an outcome keep their original display status. The PR's
`fixing` badge stays on through the pushing step.

**Supervisor-initiated fix runs** (`fix_pr`) are how the supervisor makes any change
to an open PR: follow-ups the human asks for (passed as `prompt`), a conflict that
persists, or a fix run that failed (e.g. its model wasn't offered to the login —
`fix_pr` takes a `model` and runs `checkModelOffered` like `spawn_agent`). Guidance is rendered in the fix prompt as a `## Supervisor guidance`
section just before `## Rules`. These runs share the PR-fix record and lineage — reusing the PR's fix agent,
continuing the lineage in a new row, or forking fresh off its head (`spawnPrFixAgent`,
shared with the watcher) — the one-at-a-time rule
(`prFixBusy`: refused while a fix is pending/running or finished but not yet
post-fixed), and the same watcher post-fix push + replies — `fix_pr` polls the PR
live, folds in any not-yet-ingested feedback from any author (the allow-list does not apply), spawns the agent, and (re)starts the
watcher. `fix_pr` takes optional `touches` and `dependsOn` like `spawn_agent`: they are saved
on the fix row for that run (a requeue replaces them, and watcher runs clear them), the runner
self-gates on the dependencies while the row stays `pending`, and an overlap with an unfinished
sibling comes back as a warning. A fix may not depend on its own fix agent.

Naming a `review_thread`, `review` or `issue_comment` by sourceId or URL in `prompt` reopens it
whatever its state (any handled decision, baselined, resolved thread or blocked), even with
`skipExisting`. This is how the supervisor posts replies the human asks for. The fix prompt
shows the prior decision and quoted prior reply, post-fix replies as usual, and a failed
launch restores the rows. Named `ci_check` and `dependency_release` rows that are handled and
not blocked stay read-only context. The watcher's own runs never reopen feedback.
`report_pr_feedback` rejects the whole call for IDs outside the run, and says which of them
belong to the PR.

These runs have origin `supervisor`: they are exempt from the watcher's
`maxFixRunsPerDay` cap and do not count toward it. Commits push onto the same PR
branch. `spawn_agent` + `open_pr` would instead create a second PR, so the
supervisor never uses them to change an existing one.

---

## 12. Known risks & future work

- **Codex event parsing** targets codex-cli 0.163's `exec --json` schema
  (`thread.started{thread_id}`, `item.started|completed{item:{type:"agent_message"|
  "command_execution"|"file_change"|"mcp_tool_call"|…}}`, `turn.completed{usage}`,
  `turn.failed{error}`, `error{message}`) and still accepts the older `msg`-wrapped /
  PascalCase / `total_token_usage` shapes; re-verify when you bump codex. Not every
  `error` is fatal: `error{"Reconnecting... n/5"}` is a transient retry and
  `item{type:"error"}` is a warning (e.g. an ignored config key). A run fails on
  `turn.failed`, any other `error`, or a non-zero exit, whose error reads
  `codex exited with code N: <reason>` — codex's in-stream fatal (API JSON
  unwrapped) if it gave one, else the stderr tail (`streamJson` keeps ~2KB of it).
  Codex's `input_tokens` includes cached tokens, so the cached share is moved to
  `cacheRead` rather than billed twice.
- **Codex approval posture.** `exec` forces `approval_policy=never`, which managed
  (MDM) devices can forbid ("`Never` is not in the allowed set [UnlessTrusted,
  OnRequest]"). Without a usable policy, every command and edit is rejected. Write
  runs use `--approve-for-me` (workspace-write sandbox plus Codex's automatic
  approval reviewer). Read-only runs use `-s read-only -c approval_policy="on-request"
  -c approvals_reviewer="auto_review"` (`on-request` alone is still forced to
  `never`). Never `--dangerously-bypass-approvals-and-sandbox`. `exec resume` rejects
  `--approve-for-me`/`-s`/`--add-dir`, so those flags precede the `resume` subcommand.
- **Commit signing.** When `commit.gpgsign` is enabled, Tack signs unsigned agent
  commits before pushing, using the human’s signing setup.
- **Agent sandbox allowlist.** Claude worktree agents run with `sandbox.enabled`,
  `failIfUnavailable`, `allowUnsandboxedCommands: false` and
  `permissions.blockReadsOutsideWorkingDirectories`, so Bash has no network and
  no reads or writes outside the worktree except the grants below. The `agentSandbox` config (changed by the human or by ops with confirmation)
  (top-level unioned with `projects[].agentSandbox`, paths home-expanded) passes
  through `RunOptions.sandbox`, which only `runAgent` sets. Claude merges it into
  the same `--settings` blob: `sandbox.network.allowedDomains`,
  `sandbox.network.allowLocalBinding` (set only when the optional
  `allowLocalBinding` boolean is `true` in the top-level or project block; a
  logical OR, default off. On macOS this is not a port list: sandboxed commands can
  connect to **all** localhost ports and listen on ports. No effect on Linux/WSL2.
  Codex and Grok ignore it),
  `sandbox.filesystem.allowRead` (read paths plus write paths, since the read block
  covers `$HOME`) and `sandbox.filesystem.allowWrite`. Resolved and pruned human
  `readPaths` and `writePaths` are also passed as `--add-dir`, making them working
  directories visible to Read/Grep/Glob and nameable in Bash. Git grants are kept
  separate from human paths and never become additional working directories.
  Read-only paths (reads not at or under a write path) get `permissions.deny`
  rules `Edit(//absolute/path/**)`, which cover Write too, and matching
  `sandbox.filesystem.denyWrite` paths. Their merging into Bash's write denies
  is intentional. Write paths get no deny: both Bash via `allowWrite` and the
  in-process edit tools can write there, an accepted trade-off. All four hard
  gates remain unchanged. A read-only root containing a write path stays sandbox
  `allowRead` only (no `--add-dir` or write deny); nested write paths remain working directories.
  Codex maps `writePaths` to `--add-dir` and
  any domain to `-c sandbox_workspace_write.network_access=true`, which is
  all-or-nothing because Codex can't filter by host. Its workspace-write sandbox
  already reads the full disk, so `readPaths` are a no-op. These flags precede
  `resume` like the rest. Linked worktrees also receive read access to the common
  Git directory and write access to their own Git directory and the common objects,
  refs, logs and existing reftable directories. The common root, hooks and config
  are not writable through this grant. Read
  paths expose whatever credentials they hold (e.g. `~/.bundle/config`) to agent
  shell commands. The agent context describes the effective sandbox. Glob entries
  in `readPaths` / `writePaths` are expanded with `Bun.Glob` at each agent launch
  (`resolveSandboxPaths`, applied in `runAgent` before the context and
  `RunOptions.sandbox`), so runtimes only see concrete paths. A pattern whose
  segments from its first `**` on are only `**` / `*` resolves, without a walk, to
  what precedes that `**`: the literal directory itself, or the directories its
  glob prefix matches. Since a parent path grants its subtree, each list then drops
  entries equal to or under another (by path segment), keeping config order. A
  glob that still walks and matches more than `MAX_GLOB_MATCHES` (256) paths after
  that collapse stops scanning and grants nothing (`tooBroad`), so one broad pattern
  can't overflow the runtime argv (`E2BIG`). Unmatched and too-broad globs are
  dropped and named in the agent context.
  Worktree agents resolve installed nvm Node using filesystem reads only, never
  running nvm or installing anything. `NVM_DIR` overrides `~/.nvm`. The first line
  of `.nvmrc` takes precedence over `.node-version` (trimmed, ignoring `#` comments);
  when neither exists, use `alias/default`. Follow alias files up to five hops,
  including `lts/*` and `lts/<name>`; missing LTS aliases do not resolve. Numeric
  specs (with optional `v`) select the highest installed matching `vX.Y.Z` directory
  under `versions/node`; `node` and `stable` select the highest installed version.
  Only an existing bin directory resolves. `runAgent` prepends it to PATH through
  `RunOptions.env`, records the version and bin in the Sandbox context, and includes
  it in Claude's unreadable-PATH diagnostic. No resolution leaves PATH unchanged.
  Interactive and read-only runtime paths do not gain toolchain resolution.
  All worktree agent runtimes expose `run_task` on the coordination MCP
  server, except screenshot agents. It lazily loads config and resolves the same
  effective per-project sandbox as agent execution. The command must match an
  `unsandboxedCommands` whole-word prefix or full-command glob; shell metacharacters,
  control characters and unsafe executable paths are rejected. Repo-relative scripts require a matching plain entry and must resolve to a regular file inside the real worktree; globs cannot authorize executable paths. Defaults include `bin/rails generate`, `bin/rails db:migrate`, and `bin/rails db:rollback`. It spawns argv without a
  shell from the agent's DB worktree, inheriting Tack's environment with that
  worktree's resolved nvm Node bin first on PATH when available, with one call
  per agent and a 20-minute process-tree timeout. Results contain exitCode, optional
  signal, timedOut, durationMs and a combined 30k-character output tail; full output
  goes to the agent log. Listed tasks, including migrations, generators, initializers and Gemfiles, run with full disk and network access
  outside the sandbox, preserving the excluded-installer trade-off accepted in
  #166. No CA files or TLS settings are modified. Claude's
  `sandbox.excludedCommands` includes the configured entries, and guidance directs all runtimes
  to `run_task` rather than Bash for dependable task execution.
  Grok writes these into the `tack-agent` profile (`extends = "workspace"`). It
  uses the shared Git write grant and `writePaths` as `read_write`. Its `deny` covers
  credential paths plus Tack's home except the worktree, the context file and the
  coordination server's state. `restrict_network` is set unless any domain is
  allowed. Grok enforces it on Linux only, so on macOS grok agents always have
  network, and the context says so.
- **Codex context injection** is a `developer_instructions` directive to read the
  context file, so it relies on the agent actually reading it. The file-based
  alternative (`model_instructions_file`, née `experimental_instructions_file` —
  ignored as of codex 0.16x) replaces codex's whole base prompt, so don't switch
  back to it.
- **Bedrock** becomes a third runtime once approved (open-weight models); the
  model→runtime abstraction already anticipates it.
- The automated suite (`bun test`) covers pure logic only. The runner retries a failed *run* whose error looks
  transient (§9 Resilience), but a hard-*killed* agent process (SIGKILL, OOM) is
  still only marked dead via liveness, not auto-respawned. Retry re-runs in the
  worktree with a fresh runtime session, so it loses prior conversation context;
  resume-on-retry is future work.
- Overlap detection compares declared `touches` by exact/directory-prefix match, not
  full globs. Amendments are adjudicated by the supervisor (the system routes them to
  it via `wait_for_agents`); `tack dashboard` surfaces them read-only.
- Pricing can be synced from models.dev (folded into `tack models sync`; claude models
  only with `--all`, since they fall back to a built-in Anthropic rate table and
  stale seeded values are repaired offline) instead of hand-maintained; it's the one network call Tack makes and only on demand.
- The interactive `claude attach` escape hatch is unimplemented.

## 13. Personas

`personas` in `config.ts` defines named agent personas (`name`, `description`,
`model` key or non-empty list, and permissions). Names are unique. The optional
fixer handles PR fixes; verifier supplies verification model and guidance. Reviews prefer a model
different from the author's when available; an explicit model overrides the choice.

Write personas (`permissions.access: "write"`) get the pre-action gate, `tack gate
check` as a `PreToolUse` hook that denies risky tools while the run has a pending flag,
only on runtimes where `runtimeHasPreActionGate` (`src/config/load.ts`) holds. Today
that is claude only. Codex and grok picks run ungated: config load warns, and
`spawn_agent` returns a `gateWarning`.

Persona reviews start only when the human explicitly requests them, using
`tack session review`, dashboard `p` → `R` (all PRs or one), `/review <persona>
[focus…]`, or the supervisor's `review_agent` tool. The supervisor reads finished
reviews, raises blocker/major findings to the human, and notes verdicts in PR bodies.
Opening a PR does not require a review.

Human-initiated reviews create one agent per open session PR (or only the PR
named by `prId`, refused unless it is an open PR of the session), checking out the remote
head and pinning its merge base with the remote base branch. `review_agent` instead
reviews the author's local branch with its original baseline. In either case,
`git diff <base>` shows the work under review. Resume/retry reuses the worktree.
Reviewers may inspect, test and experiment, but never commit or open PRs. They call
`report_review` exactly once with a verdict (`approve`, `changes_requested`, or
`comment`), summary and findings (severity, optional file/line, title and detail).
The JSON artifact is referenced by `agents.review_ref`; `persona` and
`reviews_agent_id` identify its lens and author. Normal output remains `output_ref`.
Reviews can be continued for questions, are excluded from file collision checks,
and appear as `review:<persona>` with their reported verdict in the dashboard.

### Session monitor and event feed

Every session has one monitor: an agent row with persona `monitor` (read access, no PRs),
created by `prepareSessionMonitor` with a model family different from the builder's when
one exists. Tack keeps it running as a detached `tack __monitor <sessionId>` process
(`src/monitor/runner.ts`), the same pid conventions as the Jira watcher: the row's `pid`
is set and its status is `running` while alive and `stopped` when it exits. It is
ensured when a supervisor launches (interactive or headless), on restart and refresh, on
unarchive, and on each dashboard PR-refresh tick; the liveness check and the pid claim
share an immediate transaction so there is only ever one. `stopSession`, archive and
delete kill it with the session's other agents; the dashboard restarts it while the
session stays active, as it does the watchers. The dashboard's working, active and
unread signals ignore it.

**Event feed.** All writes go through `recordSessionEvent` (`src/session/events.ts`) into
`session_events` via `src/db/session-events.ts`; the full payload is an artifact under
`artifacts/<session>/events/`, the row keeps a ≤300-character summary. Writers:

- `runAgent`: the prompt, each tool call (activity label as summary, full input JSON as
  body), each tool result (`ok` and preview), streamed text, the final output, the diff,
  and status changes.
- Every supervisor MCP tool call (`recordToolCalls` wraps registration): tool, arguments,
  and a short result or the error. Tool behavior is unchanged.
- A Claude supervisor's transcript JSONL, tailed by the monitor process from a saved byte
  offset: assistant text and `tool_use` blocks as `source: supervisor, type: message`. A
  monitor attached to an already-running session starts at the transcript's end. Codex
  and Grok supervisors are not tailed; their tool calls still arrive through the MCP
  wrapper.
- `set_shared_context`, amendment proposals and resolutions, `report_pr_feedback`
  decisions, PR-fix run start and finish, and ops actions that target a session.
- A `denial` row beside any failed tool result whose preview matches sandbox or permission
  denial text (`isSandboxDenial`).

Nothing is recorded for the monitor's own runs.

**Passes.** The runner polls for events after its read position (`session_feed_cursors`,
name `monitor`). New events wait for a 10-second quiet window; the wait is capped at a
minute and passes are at least a minute apart. A pass runs the monitor's runtime
directly, not through `runAgent`: cwd `context/<session>/monitor`, `readOnly`,
`disallowShell`, `agentSandbox`, only the `tack` coordination server, the persona
description plus fixed monitor instructions as context, and `resume_ref` to continue its
own conversation. The prompt names the event-id range. The read position advances only
after a successful pass; cost and usage accrue on the monitor row. The process exits when
the session is archived or deleted or when the row's pid is no longer its own.

**Tools.** Only the monitor gets `list_session_events({afterId?, agentId?, types?, limit?})`,
`read_event({id})` (body capped at about 50 KB; other sessions' events are refused),
`list_sandbox_denials({afterId?})` and `flag_run({agentId | "supervisor", reason,
severity})`. Flagging an agent stops it and marks it `flagged`; flagging the supervisor
stops nothing. Each flag stores a short excerpt of the run's recent events.

**Inbox.** Each pending flag is its own inbox item, independent of the session's awaiting
slot, so a plan or question never hides it. `y` approves: the run resumes its own
conversation through the `continue_agent` continuation path with "A human reviewed the
monitor's flag and approved; continue your task." (a run that never started a
conversation restarts; a PR-fix run is left `stopped` for the PR watcher). `x` stops it
(`failed`). A supervisor flag offers only `d` dismiss.

**Exclusions.** The supervisor cannot spawn, continue, review, fix or open a PR for the
monitor. It is left out of `wait_for_agents` without ids, `check_conflicts`, touch
overlap, `dependsOn` targets, PR-fix lineage, archive's interrupted-agent resume and
restart's revive set. `check_agents` still lists it.

### Jira watch

Each open session with linked tickets can run a detached Jira watcher (`tack __watch-jira <session>`, `src/jirawatch/watch.ts`, pid in `sessions.jira_watch_pid`, log at `logs/<ses>/jira-watch.log`). `jira.watch.mode` defaults to `off`; `evaluate` records local verdicts and `update` permits Jira writes. Linking a ticket or opening a PR starts or wakes the watcher; the dashboard restarts a missing watcher, and PR watch wakes it when a PR merges or closes and before PR watch exits. SIGUSR1 requests an early pass; requests during a pass coalesce and passes never overlap. Stop, archive and delete signal the watcher; stale code or config causes refresh or restart to replace it.

Each pass claims the session atomically, refreshes ticket status, then runs registered checks. Manual `tack session jira-check <id>` uses the same claim, so it cannot overlap the watcher. A claim older than 15 minutes can be taken over. `--force` ignores the settled-PR gate and marker latch, while `--dry-run` suppresses Jira writes; manual checks also work with mode off. The dashboard's `t` → `c` ("Check tickets now") first refreshes Jira statuses for every listed session, then runs a pass in-process with `recheck` (reusing that refresh instead of fetching the session again), which ignores the marker latch but keeps the settled-PR gate, and reports each ticket's `KEY: result — reason` (or that PRs aren't settled, or a check is already running) in the notice line.

The start check runs first in update mode when `watch.start` is enabled (the default), except on dry runs. For each non-Done ticket it moves a To Do ticket to an available In Progress category and assigns the authenticated user only if unassigned. It records a result and reason per session and ticket; errors retry and other results latch.

The completion check runs when at least one PR has merged and none is open or draft. Closed unmerged PRs remain evidence. The latest merge timestamp is the evidence marker: each non-Done ticket is evaluated once at that marker and a later merge makes it due again. The model receives bounded ticket, contract, PR and diff-stat evidence in a read-only, shell-less run, with no Jira tools. A ticket's work can span several sessions, so the prompt also carries a separately capped section of PRs (session id, title, state, merge time, url, body) and latest shared contracts from every other session, archived included, that links the same key. Merged work from any listed session counts. Only a high-confidence positive verdict can qualify. Unmet requirements, any listed PR still open or draft (in any session), or unfinished subtasks mean not done; malformed output is an error. The settled gate, marker and watcher exit stay scoped to the current session's PRs. The supervisor's `check_prs` reports each linked ticket's status and latest verdict as `jiraTickets`. Full output lives in an artifact; the database stores its reference and a short reason.

The watcher exits when the session is gone or closed, watch is off, no tickets remain, every ticket is Done, or no start check is due, no PR is open or draft, and each non-Done ticket already has a result at the current marker. In update mode only, deterministic code selects a Done-category transition, preferring one named Done, and optionally posts one comment with the reason, merged PR links from this and the other linked sessions, and the session id. No available transition is recorded as `no_transition`. Jira writes are limited to the start transition and assignment, and the Done transition and comment.

### Release-gated PR dependencies

A downstream PR can declare upstream session PRs with `open_pr`'s `awaitsRelease`, or with `await_release` once it is already open. The latter is the common case, since a downstream CI failure often exposes the upstream bug. `await_release` accepts open, draft or merged upstreams in another project and refuses closed ones. Re-declaring a timed-out, failed or abandoned link resets it to `waiting_merge`; a live link is left unchanged. Both paths share one validation and inference helper. Tack infers a shared ecosystem and package from the agent worktrees (else the project checkouts), waits for each upstream merge and a containing stable GitHub release or tag, and queues a dependency-release feedback item for a PR fix. The fix uses the exact tagged version and the repository’s package tooling.

Many packages are published by CI straight to a registry without a tag (for example a gem stamped `6.0.<commit timestamp>`). When no release or tag contains the merge, the watcher probes the merge commit's GitHub CI. It reads check runs plus the combined commit status, which is where CircleCI reports, and a zero-count combined status contributes nothing. Success requires at least one signal, everything complete and passing, and the latest completion at least two minutes old, so late jobs can still post. If the repository has no version-shaped tags for the package, a settled green CI queues an unversioned item (`dep:<id>:ci:<sha7>`) at once. If it does tag, Tack waits 30 minutes after CI for a containing tag before assuming the tags are stale. The fix agent updates to the newest published non-prerelease version with the ecosystem's tooling, and confirms the version changed and postdates the merge. If the registry still serves only the old version, it declines. Failed merge-commit CI fails the link, since nothing was published. The signal is GitHub-only; no registry is queried. Dependency fixes honor the session auto-fix switch and one-fix-at-a-time guard but are exempt from the automatic daily cap. Unresolved dependencies keep the watcher alive and block draft promotion; closed upstream PRs, a 24-hour release timeout, and failed fixes are recorded for inspection.


## Projections

A **projection** takes a session's content and publishes it to a third-party location through a **connection**. A session can have many.

### Connections

`connections` holds unique named integrations: `claude-artifact`, `confluence`, `google-doc`, `local`, and `mcp`. Common fields are `description`, `runtime`, `model`, `mcpServers`, and `tools`; Confluence has `site`, `spaceKey`, `parentId`, and Google Docs has `folderId`. Servers are inline stdio or HTTP entries, or inherited `{ name }` references. Bare tool names require one server; otherwise use `mcp__<server>__<tool>`. Tool lists replace publish defaults.

A connection model drives both authoring and publishing; runtime alone chooses the first non-gateway model on it. Tool-running connections require non-gateway Claude. Local accepts a projection-capable runtime. Tool-free `mcp` connections mount inline servers in the supervisor; tool-bearing ones run through `use_connection`. Confluence defaults to inherited `Atlassian`; Google Docs to `claude_ai_Google_Drive`. Publish kinds get built-ins when neither their kind nor name is already declared. `projections.defaultConnection` selects the default, otherwise Claude Artifact when available or local, falling back to the first publish connection if the preferred kind is unavailable. Stored projections resolve by name, then kind. Tack holds no publisher credentials and makes no direct API calls. Confluence pages are created private (`isPrivate: true`), and Google Docs are never shared; unconfirmed privacy produces a warning.

### Data

`session_projections(id `prj_…`, session_id, connection, kind, format, title, source_ref, url, hand_edited, content_hash, error, generated_at, edited_at, published_at, created_at, updated_at)`. Content lives at `artifacts/<session>/projections/<id>/content.{html,md}` beside `digest.md`; `content_hash` is the sha256 of what Tack last wrote or published. Migration 40 copies each session's old `readme_ref` / `readme_url` into one row without moving files; the old columns remain, unused.

### Operations (`src/projection/`)

- **create** builds the digest, authors it with the `projection` role, writes it and publishes a new page. A failed publish keeps the row and records `error`.
- **refresh** regenerates and republishes, passing `existingUrl` only to a publisher that owns it.
- **edit** opens the content in the editor; if it changed, sets `hand_edited` and republishes it as-is to the existing URL with no model call.
- **publish** republishes the current file with no model call.
- **link** adopts an HTTP(S) page URL with no local content; linking a URL the session already has returns that projection. **unlink** removes only the row.

**Hand edits:** when `hand_edited` is set, or the file no longer matches `content_hash`, refresh refuses unless forced. Publishing an out-of-band edit marks it hand edited so the protection persists; a forced or ordinary successful refresh clears the flag.

Publishing only happens when a human triggers it: the CLI, the dashboard, or the supervisor's own Artifact publish.

### Surfaces

CLI `tack projection list|create|refresh|edit|publish|open|link|unlink|connections`; dashboard `S` → `D`; supervisor tools `list_projections`, `link_projection`, `unlink_projection` (local, neither plan- nor approval-gated). `tack session readme` remains as a deprecated alias acting on the most recent projection. With the claude runtime, a PostToolUse hook on Artifact records a `claude-artifact` projection for each page the supervisor publishes from its artifacts directory, once per URL.


## Supervisor connections

For inherited claude.ai connections, connect services to your account first and verify server and tool names using `/mcp` or `claude mcp list`. Tool-bearing `mcp` connections run via `use_connection`, with read/write mode, optional tool subset, files, model and timeout. Only tools marked `readOnly` are reads; writes require a plan naming the connection and approval. Output is quoted as untrusted data. Cost is session work and transcripts are stored at `<TACK_HOME>/artifacts/<session>/connectors/<runId>/transcript.log`. Change configuration through ops with confirmation or use `tack config edit`. Tool-free MCP connections mount inline servers directly in the supervisor.

## Global to-do list

To-dos are global plain-text items ordered independently of sessions. Their bodies
are artifacts; the database stores references, positions and completion history.
Completing an item is a soft operation. List reads reconcile promoted items lazily:
they complete when the linked session is deleted or archived, or all its PRs are
merged or closed with at least one merged. Promotion requires tmux and starts an
attended supervisor parked there with the full to-do as its first message. The
normal dashboard Inbox handles plan approval. `tack todo` and dashboard `l` expose
the list; no watcher or supervisor MCP tools are involved.


Review-only PR links use `link_pr` with `review: true`, including for fork PRs. The watcher skips these links and `fix_pr` refuses them. When the human explicitly requests specific comments or replies, `post_pr_comments` posts them after per-call approval; nothing is posted automatically for review-only links. `post_pr_comments` is available only on Claude supervisors because per-call approval cannot be enforced on Codex.

## Remote hosts

The laptop owns sessions, the database, supervisor, logs and artifacts. Eligible agents
run on the first entry in `hosts` by default; supervisor, monitor, verification and screenshot sessions,
manual workspaces, projections, connectors, summaries and ops remain local. Projects
without a GitHub repo are local. Persona placement is `auto`, `local`, or `remote`;
projects support `auto` and `local`. Agent rows record `placement`, `placement_host`,
`placement_reason` and `remote_worktree_path`; placement and fallback also record a
session status event.

The laptop launches `tack __agent-exec` over SSH stdio. The protocol (v5) is NDJSON, with
stdout reserved for frames. Laptop frames are `hello`, `ensure_project`, `prepare`,
`run`, `rpc_result`, `cancel` and `cleanup` (prepare also supports `scratch`, for the monitor). Box frames are `hello` (including runtime
versions), `project`, `prepared`, `phase`, `event`, `log`, `rpc`, `finished` and
`error`. Prepare supports fresh, PR, review PR, pushed branch and continuation. Each
agent gets a box worktree and branch. Run sends the model and pricing, DB-derived
context inputs, posture and sandbox overlay; the box resolves runtime binaries, computes
environment context, merges its own sandbox, and writes the context file. EOF aborts
the runtime; cancel aborts and parks before `finished`. Leftovers are parked as unsigned
WIP commits.

A 0600 Unix socket connects the box's `__agent-relay` and `__gate-relay` to the executor.
Coordination tools use shared schemas and an allowlist; `run_task` runs on the box in the
worktree under the merged sandbox, while other calls and gate checks reach the laptop
using the runner's own IDs. Gate relay errors fail closed. No TCP listener is opened.

The laptop holds the project primary lock throughout a remote run. It parks a checked-out
branch and detaches the primary before pushing its tip to the box. After completion or
best effort on failure, it fetches the box branch and uses compare-and-swap to update the
local branch; dirty checked-out branches and CAS misses fail. Diffs are computed locally,
and the agent's local worktree path points at the primary. PR fixes fast-forward the local
PR head before the existing push flow.

Auto placement falls back locally on pre-run failures, recording the stage and reason.
A known-down host is skipped for 60 seconds. A lost run reconnects twice with 5- and
10-second delays, then starts a fresh local conversation on the last synced branch or
base. `remote` placement never falls back; runtime task failure is not a placement
failure. Continuations stick to their placement when possible. Session archive and delete
send best-effort box cleanup. An approximately 60-second hello health ping updates
`remote_hosts`; dashboard badges, per-host counts and health read local state.

### Duties on the box (protocol v5)

`REMOTE_PROTOCOL_VERSION` is 4: the laptop and box must upgrade together, and `hello` uses
`incompatibility()` on both channels. `tack host check` and `list` report v4. Everything below is
opt-in; with the settings unset behavior is unchanged.

Config: `hosts[0].duties: { github?, monitor?, watch? }` (all default false; rejected at load on any other
entry) and `connections[].mcpServers[].host` (must name an entry in `hosts`; stdio servers only).

`tack __duty-exec` is a second hidden NDJSON-over-SSH command with the agent transport's options. Laptop
frames are `hello`, `ensure_project {id}`, `gh {id, project, args, stdin?}`, `push {id, project, ref,
expectSha, remoteBranch, sign}` and `close`; box frames are `hello` (with `gh` presence), `project`,
`gh_result`, `push_result` (`ok`, `pushedSha`, `error`, `signingError`, `refusal`) and `error`.
Requests multiplex by `id` over one lazily opened, reconnecting connection per laptop process. `gh`
runs as argv in the box checkout. `push` refuses unless `ref` resolves to `expectSha`, optionally runs
`ensureSignedCommits` with the box's signing config, then a non-force `git push origin
<ref>:refs/heads/<remoteBranch>`. A remote fixer's branch is pushed directly from the box; commits that
exist only on the laptop are first pushed to `refs/tack-push/<session>/<id>` on the box. After a
re-signed push the laptop ref is updated by compare-and-swap from the pushed tip. Signing failure keeps
the `awaiting_signature` retry semantics and names the box. All `gh` and push call sites go through
`src/projects/github-exec.ts`. `ghAvailable` is checked where the command runs.

Fallback: an unreachable box or a box not on v4 runs the command locally, with a dashboard warning and
a session status event; the 60-second known-down cache is shared with agent placement. A `gh` or push
that ran on the box and failed does not fall back.

Stdio servers: a server with `host` is mounted as `tack __stdio-forward <spec>`. The spec file (0600, in a
0700 `TACK_HOME/run/stdio`, named by content hash, swept after 7 days) carries the ssh command and the
`{command,args,env}` preamble; only its path is on a command line. The forwarder starts `ssh … tack
__stdio-exec`, writes the preamble as the first stdin line and pipes stdio; the box spawns the command as
argv (no shell) with env merged over its own and exits with the child's code. Env values never appear in
any argv. `resolveStdioServer`/`mountStdioServer` are used by the Jira client, supervisor and connector
mounting and `use_connection`. There is no fallback.

Monitor: with `hosts[0].duties.monitor`, `decidePlacement` places the monitor remotely (workspace rows and
a persona pinned local stay local). The pass uses prepare kind `scratch`: an empty per-agent directory,
no `ensure_project`, read-only, no shell, `network: none`, with the monitor instructions sent as context.
Its relay allowlist is `list_session_events`, `read_event`, `list_sandbox_denials` and `flag_run` only
(no `run_task`, gate or coordination tools), forwarded to the laptop and enforced on both sides.
Cost, usage and resume are recorded on the laptop; the cursor advances only on success. A pre-run failure
falls back to a local pass and records `placement_reason`; a pass that changes place starts a fresh
conversation. Nothing is pushed, fetched or CAS'd for `scratch`.

Cleanup: session archive and delete send the box `cleanup`, which also deletes
`refs/tack-push/<session>/*` in each box project repo. It also reaches `hosts[0]` when `duties.github` is
set. `tack host serve` on the box runs the base cache for its projects, and `prepare` fetches the
origin ref each time.

`tack host add` and `tack host check` use the v4 hello. `tack host list` (alias `ls`) sends it to every configured host in parallel, records the result in `remote_hosts` (`ok`, `version-mismatch` or `unreachable`) and exits 1 unless all are `ok`; `--cached` reads the recorded state and `--json` prints it as JSON. `tack host serve` is optional
and runs background duties; it is not needed for agent execution. The former box-owned
session commands, remote MCP server, attach flow, pending projects, dashboard host view
and replica tables have been removed. Access old box-owned sessions using SSH on the box.
