# Tack

Tack is a coding agent multiplexer. It allows you to easily manage multiple processes across different coding agents. You describe a problem, and a persistent planning agent (the **supervisor**) investigates your repos, proposes a plan, and, once you approve it, delegates units of work to **agents**. Agents are run via one of many runtimes (e.g. Claude Code, Codex, etc) and Tack shares all context of your problem between them.

Through its integrations with GitHub and JIRA, Tack will track your work end to end. It will even auto-fix your GitHub PRs once CI or code review results come in. Tack reimplements none of the agent loop. It shells out to each runtimes and inherits whatever they ship. See [SPEC.md](./SPEC.md) for the architecture and [AGENTS.md](./AGENTS.md) for the contributor guide.

Tack is built on top of tmux and vim to give a terminal native environment.

---

## Quickstart

### 1. Prerequisites

On macOS:

```bash
brew install oven-sh/bun/bun gh tmux
```

On Linux (Ubuntu/Debian), see [Linux setup](#linux-setup-ubuntudebian) below for steps 1 and 2, then continue at step 3.

| Tool | Required? | What it enables |
| --- | --- | --- |
| [Bun](https://bun.sh) | **Required** | Runs Tack (no build step) and installs the runtimes. |
| `claude` / `codex` | Installed by Tack (step 4) | The supervisor (Claude) and agents (Codex by default). |
| [`gh`](https://cli.github.com) | Strongly recommended | Opening PRs, discovering them and PR watch. Without it, PR status never updates. |
| `tmux` | Recommended | Detaching from a live supervisor and reattaching later. |
| `grok` (Grok Build, xAI) | Optional | A third runtime for headless runs: worker, PR-fix and review agents, and the `summary` role. Install it yourself, then `grok login` (or set `XAI_API_KEY`). Tack only verifies it. See [Grok runtime](#grok-runtime). |

### 2. Install Tack

Homebrew's bun doesn't add its global bin to PATH. Add it for `tack` and the
runtimes installed in step 4 (use `~/.bashrc` for bash):

```bash
echo 'export PATH="$(bun pm bin -g):$PATH"' >> ~/.zshrc
source ~/.zshrc
git clone git@github.com:ryanbahniuk/tack.git
cd tack
bun install
bun link        # links `tack` into bun's global bin
which tack
```

#### Linux setup (Ubuntu/Debian)

Install the system packages. tmux must be 3.0 or newer (`tmux -V`). `bubblewrap` and
`socat` are what Claude Code's sandbox needs on Linux. If your release's apt has no `gh`,
add GitHub's apt repository first ([cli.github.com](https://cli.github.com)).

```bash
sudo apt update
sudo apt install -y git tmux unzip gh bubblewrap socat
tmux -V
```

Install Bun from its GitHub release zip into `~/.bun/bin` (use `bun-linux-aarch64.zip`
on ARM):

```bash
cd "$(mktemp -d)"
curl -fLO https://github.com/oven-sh/bun/releases/latest/download/bun-linux-x64.zip
unzip bun-linux-x64.zip
mkdir -p ~/.bun/bin && mv bun-linux-x64/bun ~/.bun/bin/
cd ~
```

Put Bun on PATH at the **top** of `~/.bashrc`, not the end. Ubuntu's `~/.bashrc` returns
early for non-interactive shells, and `tack` is a `#!/usr/bin/env bun` script, so bun has
to be on the PATH that `ssh <box> tack …` sees. `~/.bun/bin` is also bun's global bin,
where `bun link` puts `tack` and `tack runtimes install` puts claude and codex.

```bash
sed -i '1i export PATH="$HOME/.bun/bin:$PATH"' ~/.bashrc
source ~/.bashrc
bun --version
```

Log in to GitHub, let git push over HTTPS with that login (no SSH agent needed), then
install Tack:

```bash
gh auth login
gh auth setup-git
gh repo clone ryanbahniuk/tack ~/tack
cd ~/tack
bun install
bun link
which tack      # ~/.bun/bin/tack
```

Desktop tools are optional and only matter on a machine with a display: `wl-copy`
(`wl-clipboard`), `xclip` or `xsel` for copying links, and `xdg-open` (`xdg-utils`) for
opening URLs. [`agentSandbox.allowLocalBinding`](#agent-sandbox) has no effect on Linux.

### 3. Create the config

```bash
cd ~ && tack init
```

This writes a starter config to `~/.tack/config.ts` (set `TACK_HOME` to use another
state root).

### 4. Install the runtimes

```bash
tack runtimes install
```

This installs the latest Claude Code and Codex CLIs and syncs Tack's models with them. It needs the config from step 3 (`tack init`).

### 5. Log in

```bash
claude             # type /login, then exit
codex login        # ChatGPT login or API key
gh auth login

tack models sync   # match the models to what your logins offer
```

Tack uses your existing logins and never manages credentials itself.

### 6. Add projects

```bash
tack projects add ~/Code/my-app   # add a repo by path
tack projects add https://github.com/owner/repo   # or clone from GitHub
tack projects add --all           # or every git repo in the current directory
```

Re-running `tack init` inside a repo also registers it. The summary model writes each project's description for you.

### 7. Check your setup

```bash
tack runtimes doctor   # binaries, version pins, auth and role models in one check
```

### 8. Your first session

Open the dashboard, then press `c` to create a new session:

```bash
tack dashboard
```

Prefer the CLI? `tack` (same as `tack session create`) or `tack -m "…"` does the same.

**What to expect:**

1. Pressing `c` puts you in the supervisor's own interactive chat (Claude Code or Codex). Describe the problem you are trying to solve.
2. The supervisor reads Tack-owned snapshots of the relevant repos and proposes a plan. An **approval prompt** appears. If it doesn't, type `/approve` in the chat or run `tack session approve <session>`.
3. Workers, reviewers, PR fixes and verification sessions take turns in the session's primary worktree for their project, so agents in one project run one at a time. Detach with `prefix d` or exit the chat to get back to the dashboard. Agents show up in its Session → Agent → PR tree with cost and liveness. Press `enter` or `o` on a session to rejoin its supervisor.
4. When the work is done, the supervisor commits, pushes and opens **draft PRs**, one per unit of work, and a PR watch process takes over from there. When `commit.gpgsign` is enabled, Tack signs unsigned agent commits before pushing. If post-fix signing is blocked, unlock the signing agent; Tack retries automatically for 24 hours. `wait_for_agents` waits for post-fix processing and reports when signing needs attention.

---

## Before your first session

[GUARDRAILS.md](./GUARDRAILS.md) lists what each agent can do, what needs your approval and how it is sandboxed.

- **This spends real money.** Every supervisor and agent run is billed to your runtime logins. You can see per-session cost in `tack dashboard` and `tack session list`.
- **Your own checkouts are never touched.** The supervisor investigates Tack-owned snapshot worktrees of each project's latest default branch; workers, reviewers, PR fixes and verification sessions share a locked primary worktree per project, with workers and reviewers each on their own branch.
- **PRs open without asking, by default.** With `autoOpenPrs: true`, the supervisor commits, pushes and opens draft PRs on its own. Set `autoOpenPrs: false` and it asks first, then confirms each PR before opening it.
- **PR watch acts on its own.** For every open PR it fixes review comments from allowed authors (`prWatch.allowAuthors`; an explicit `fix_pr` reads comments from anyone), failing CI and merge conflicts, pushes, refreshes an out-of-date PR description and replies on GitHub. Once a draft is addressed and green, it marks the PR ready to review. To turn this off, use these settings:
  - `prWatch.enabled: false`: no watcher at all.
  - `prWatch.fixCi: false`, `prWatch.reply: false`, `prWatch.autoPush: false` or
    `prWatch.autoReady: false`: turn off individual behaviours.
  - Per session: `tack session pr-fix <session> off`, dashboard `p` → All PRs → `f`, or `/pr-fix off`.
  - Per PR: dashboard `p` → pick the PR → `f`. A PR auto-fixes only when both its own
    switch and the session's are on.

---

## Recommended Chime setup

The supervisor runs with `--strict-mcp-config`, so it **does not inherit your global Claude plugins or MCP servers**. To let it read Jira and Confluence (for example, to open a ticket named in your problem), mount the Atlassian MCP server in `~/.tack/config.ts`. This needs `uvx` (`brew install uv`).

```ts
connections: [{
  name: "jira", kind: "mcp", mcpServers: [{
    name: "Atlassian", command: "uvx",
    args: ["--refresh", "--from", "git+ssh://git@github.com/1debit/chime-atlassian-mcp@main", "chime-atlassian-mcp"],
    env: { CONFLUENCE_CLOUD_ID: "a40b7113-0103-4597-b693-76b66e0a4614", CONFLUENCE_SITE_URL: "https://chime.atlassian.net" },
  }],
}],
jira: { connection: "jira", siteUrl: "https://chime.atlassian.net" },
```

To also let the supervisor search Glean, add Chime's hosted Glean server as an HTTP entry. It has no static token; you sign in with OAuth once (see **Auth** below).

```ts
connections: [
  { name: "jira", kind: "mcp", mcpServers: [{
    name: "Atlassian", command: "uvx",
    args: ["--refresh", "--from", "git+ssh://git@github.com/1debit/chime-atlassian-mcp@main", "chime-atlassian-mcp"],
    env: { CONFLUENCE_CLOUD_ID: "a40b7113-0103-4597-b693-76b66e0a4614", CONFLUENCE_SITE_URL: "https://chime.atlassian.net" },
  }] },
  { name: "glean", kind: "mcp", mcpServers: [{ name: "glean", url: "https://chime-prod-be.glean.com/mcp/default" }] },
],
```

- **Auth:** Tack passes no tokens and runs no OAuth flow itself. Never put tokens in `config.ts`.
  - The Atlassian server inherits your environment and reuses the OAuth cache that the `chime-atlassian` plugin keeps at `~/.cache/chime-atlassian-mcp/`. Seed that cache once from an interactive client (the plugin, or an interactive Tack supervisor, which can answer the OAuth prompt). After that, headless runs reuse it.
  - HTTP servers such as Glean are signed in by the runtime CLI. With a claude supervisor, open the interactive supervisor (`tack session resume <session>`), run `/mcp`, pick `glean` and complete the browser sign-in. Claude Code caches the token and later runs, headless ones included, reuse it. With a codex supervisor, run `codex mcp login glean` once.
- **Permissions:** a mounted server's tools are auto-allowed under the supervisor's read-only posture, including any write tools the server exposes. Only mount servers you're comfortable with it calling.
- **Tickets:** with `jira` set, the supervisor links the tickets a session works on. `tack dashboard` refreshes their status every 2 minutes (`t` → `p` polls now, `t` → `o` opens a session's tickets, `t` → `t` lists every session's tickets, archived included) and `tack session show` lists them. `cloudId` is optional and falls back to the server's `CONFLUENCE_CLOUD_ID`.
- **Existing PRs:** paste a GitHub PR URL (in one of your configured projects) into any message to the supervisor and Tack adopts it into the session automatically (`autoLinkPrs`, default on), telling the supervisor what it linked; the supervisor calls `link_pr` only for URLs that weren't auto-linked, and never opens a second PR; follow-up changes go onto that PR's branch via `fix_pr`. Like ticket linking it's local bookkeeping (read-only `gh` calls, never a write to GitHub). Feedback and failing CI that predate the link count as already handled; `fix_pr` includes existing comments automatically; name a sourceId or URL in `prompt` to focus on or revisit one, or use `skipExisting: true` for an unrelated change. To post comments or replies of your own, ask the supervisor to use `post_pr_comments`; each call requires approval. The watcher never auto-promotes a linked draft, and merged/closed PRs are refused. Fork PRs require `review: true`. `unlink_pr` drops one linked by mistake; the dashboard tags linked PRs `linked`. To review a session PR's code or answer a question about it, the supervisor calls its read-only `read_pr` tool, which pages through the diff (merged and closed PRs included) and checks the PR head out into a snapshot it can read; no plan or agent is needed.

---

## Personal guidance

Put personal preferences in `~/.tack/AGENTS.md` (or `$TACK_HOME/AGENTS.md`). Tack includes this file in every supervisor and agent run it launches, for both claude and codex. It does not affect claude or codex started outside Tack. Their own `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` still load; move shared preferences into the Tack file to avoid duplicates. Edits apply on the next launch or resume.

## Everyday use

### Dashboard

The dashboard is the primary way to drive Tack.

```bash
tack dashboard
```

The dashboard is a tmux session (tmux 3.0 or newer is required) on Tack's private server, `tmux -L tack`, with one pane per view. Every view is also its own session: `tack-view-sessions`, `-prs`, `-hold`, `-inbox`, `-insights`, `-tickets`, `-todos` and `-remote`, so you can attach one by itself, for example `tmux -L tack attach -t tack-view-inbox`. `tack dashboard view <name>` runs a view directly in your terminal.

- `tab` / `shift-tab`, or your tmux prefix with an arrow key, move between panes. Resize panes with tmux as usual. If you launched the dashboard from inside your own tmux, press the prefix twice.
- `prefix d` detaches and leaves everything running for the next `tack dashboard`. `q` closes the dashboard and all view sessions; in a view attached on its own it closes only that view, or just detaches you if the dashboard is also showing it.
- Opening a session, editor, shell or pager takes over the whole terminal and returns to the dashboard afterwards.
- PR and Jira polling, watcher restarts and the base cache run in the `tack dashboard` process, so they pause while it is detached. On a box running [`tack host serve`](#remote-hosts), serve runs them instead and the dashboard leaves them alone.
- Sessions are recreated after you update Tack or change the config.

Ops source tools list, search and read the running Tack build; compiled builds embed the source. Run `bun run compile` to build a standalone binary.

Ops has read-only, prompt-free access to all of `TACK_HOME`. The global ops agent answers questions across sessions and about how Tack works using its built-in docs, CLI help, and your config, and can perform lifecycle actions and change config after you confirm the diff. Ops can run read-only SQL against the Tack state DB to answer questions about sessions, agents and PRs. Ops reloads onto new Tack code or config when opened; `tack ops --restart` forces a reload. Its destructive actions require approval; those actions are unavailable when ops uses Codex, which cannot enforce per-tool approval. Session creation requires the selected supervisor model to use Claude so the human can approve its plan.

The dashboard shows a live Session → Agent → PR tree with cost, liveness and PR and ticket status. Once a session reports cost, its expanded tree starts with a `Supervisor` line (model and supervisor cost) and, if connections have cost anything, a `Connections` line. A PR's single `pr-fix` row shows the cost of all its fix records, so the tree's costs add up to the session total. On terminals at least 140 columns wide it opens on the board: sessions above on-hold sessions on the left, the Inbox above open PRs on the right. Each column splits 80/20 by default; set `dashboard.panes` to change it.

Each open or draft PR row shows two badges after its state, both refreshed on every PR watch poll. The CI badge is `CI ✔ passing`, `CI ✖ failing`, `CI ◌ pending` or `CI – none` (the head has no checks). The review badge is `✔ approved`, `✖ changes requested`, `◌ review required` or `– no reviews`. A badge is hidden until the PR has been polled. The `p` menu's PR picker shows the same status in compact form.

| Key | Action |
| --- | --- |
| `j` / `k` | Move |
| `space` | Expand or collapse the focused session card |
| `ctrl-d` / `ctrl-u` | Scroll an expanded session card |
| `enter` / `o` | Open (rejoin) the selected session's supervisor |
| `c` | Create a new session |
| `O` | Open the global ops agent (`tack ops`); detach and reopen to continue and refresh stale code or config. Use `tack ops --restart` to force a reload |
| `v` | Agents picker: `enter`/`o`/`v` shows output (a live follow for running agents), `e` edits a worktree, `n` opens the `T` shell picker |
| `T` | Shell picker for the selected session: one row per open/draft PR (`PR #N <title> · <project>`, reusing its PR workspace when one exists), then existing scratch workspaces, then `New scratch · <project>`. `enter` opens `$SHELL` in it (creating it first if needed), `e` opens your editor instead, `D` discards the workspace after a `y` confirmation that names any uncommitted or unpushed work; `j`/`k` move, `esc`/`q` cancel |
| `S` | Session actions: `c` new, `m` view amendments, `D` Projections, `L` documents (`a` add a URL or file path, `o` open, `x` remove after a confirm), `r` restart, `b` Servers panel, `h` hold/unhold, `f` session PR auto-fix on/off (independent of hold), `x` stop, `a` archive/unarchive, `d` delete. Restart asks first, parks the supervisor in tmux, revives dropped agents and restarts a dead or stale PR watcher. The Projections menu lists the session's projections (`✎` = hand edited): `n` new (pick a connection), `r` refresh (asks first; a hand-edited one asks to overwrite), `e` edit in your editor (with `dashboard.shellInTmux`, detach to return to the dashboard), `p` republish without regenerating, `o` open, `c` copy link, `x` unlink |
| `t` | Ticket actions: `o` open this session's tickets, `t` browse all tickets, `c` check tickets now (refreshes Jira statuses for every listed session, then re-runs the completion check for the selected session). The tickets view: every Jira ticket linked to any session, archived ones included whatever `z` says (open work first, newest link first), with its session and state. `f` cycles the status filter (all, open, in progress, to do, done), `a` hides or shows archived sessions, `/` filters by ticket key or title and session id or title (`enter` keeps it, `esc` clears it). `enter`/`o` opens a ticket, `g` jumps to its session (showing archived sessions if needed), `P` polls the filtered tickets’ sessions; `esc`/`q` goes back |
| `p` | PR actions menu. First pick the target: `All PRs (N)` or one PR (skipped when the session has a single PR; PRs with their own auto-fix off say `pr-fix off`). Then pick an action: `o` open in the browser (every PR for All PRs), `c` copy the link (single PR only), `p` poll now, `R` review with a persona, `s` squash and rebase a single PR onto its base, `f` toggle auto-fix (the session switch for All PRs, that PR's own switch otherwise). `j`/`k` + `enter` also work; `esc`/`q` cancels |
| `a` | Archive, or unarchive (asks first); also in Session actions. Archiving asks first when it would close open PRs |
| `h` | Also in Session actions. Toggle hold; on-hold sessions remain visible below other sessions and keep running. Hold turns PR auto-fix off; unhold turns it back on |
| `d` | Delete (asks first, naming how many open PRs it will close); also in Session actions |
| `z` | Show or hide archived sessions |
| `C` | Edit the Tack config, then reload it and refresh stale sessions |
| `s` | Cycle layout: inbox (beside the list) → board → split (list + Insights) → list-only → full-screen Insights; opens on board in wide terminals |
| `tab` / `shift-tab` | Focus the next or previous pane |
| `l` / `H` | To-dos / remote sessions, each in its own tmux window; `q` or `esc` returns |
| `[` / `]` | Insights range: 7d · 30d (default) · 90d · 1y · all |
| `q` | Quit the dashboard |

Working supervisors show a spinner and elapsed turn time, a pending plan shows `◆ needs input`, and sessions running older Tack code are marked `stale` (press `S` → `r` to restart).

<details>
<summary>Insights details</summary>

Insights covers archived sessions regardless of the `z` filter. It shows sessions, agents, PRs opened and merged, tickets linked and done, tokens and cost, each with the change against the previous equal-length period. It also shows the top repos by PRs opened, a contribution heatmap and a Models table (sessions, agents including PR-fix agents, tokens and cost per model; missing models appear as "unknown"). Full-screen Insights adds a per-repo table sorted by agent count.

- Buckets (daily, weekly or monthly) adapt to the range and terminal width, and dates use local time.
- "PR opened" means the PR was first linked to a session. "Ticket done" is approximated by its last status refresh.
- Costs include supervisor and agent spend; repo costs include agents only. The `Operational` row and the Cost chart's second bar show Tack's own operational cost (see [Operational cost](#operational-cost)), which never counts toward session cost, the heatmap, models or repos.
- Tokens include input, output, cache reads and cache writes, and follow each row's creation date. Historical supervisor tokens stay zero. New headless usage overwrites with the runtime's latest-run figure; interactive transcript recovery replaces both with cumulative figures. Tokens and cost don't count toward the heatmap.
- Charts use block heights (`▁▂▃▄▅▆▇█`, `·` for zero) with shared scales for paired series. Heatmap shades (`░▒▓█`) have their own legend, and blank cells fall outside the range. KPIs show signed changes without relying on colour.
- Charts refresh every five seconds when their data changes. An idle dashboard doesn't repaint.

</details>

### Operational cost

Tack makes some LLM calls of its own, outside supervisor and agent runs: session titles, inbox summaries, `tack projects add` summaries, Jira completion checks, projection authoring and publishing, and the global ops agent. This is **operational cost**. Tack records it separately and never adds it to a session's or agent's cost. PR-fix and review agents are session work.

```bash
tack cost              # session work (supervisor + agents), operational total, and a per-kind breakdown
tack cost --days 7     # only the last 7 days
```

It also appears in Insights as the `Operational` KPI and the second bar of the Cost chart. You can ask the ops agent "what does Tack cost to run?"; it answers with its read-only `operational_cost` tool. Interactive ops conversations are costed from their transcript when you leave or restart ops.

### Sessions

```bash
tack                                        # create a session (interactive supervisor chat)
tack session create -m "Fix the flaky login test"   # seed the first message
tack session create -b -m "…"               # --background: headless + detached, plan auto-approved
tack session create --doc ~/spec.pdf --doc https://docs.google.com/document/d/…   # link documents first
tack session resume <session>               # rejoin a live supervisor, or resume a stopped one
tack session resume <session> -m "Also update the docs"   # resume with a message (-b for headless)
```

Bare `tack session` lists sessions. `sessions` is accepted as an alias.

| Command | What it does |
| --- | --- |
| `tack session list [--all]` | Sessions, status and cost; `◆ needs input` flags ones waiting on you. `--all` includes archived sessions. |
| `tack session show <session>` | Agents, PRs, Jira tickets, documents, cost split and pending amendments. |
| `tack session docs <session> [--add <url\|path>]… [--remove <docId\|source>]…` | List, link or unlink the session's documents (see [Documents](#documents)). |
| `tack session context <session> [--all]` | The shared cross-agent contract (`--all` shows every version). |
| `tack session approve <session>` | Approve a plan when the in-chat prompt didn't appear. |
| `tack session follow <agentId>` | Stream an agent's live transcript. |
| `tack session poll-prs <session>` | Ask the PR watcher to poll now (starts or wakes it if PRs are open). |
| `tack session readme <session> […]` | Deprecated alias for [`tack projection`](#projections). `--link` / `--unlink` link a page or unlink the most recent projection; otherwise it refreshes the most recent projection (or creates one); `--to <kind>` picks that kind's connection. |
| `tack session retitle <session>` | Regenerate the title with the summary model. |
| `tack session restart <session> \| --all` | Get a session healthy and current after a Tack update (`stale`), sleep, or a lost connection: restart the supervisor (even mid-turn; a pending plan is re-presented), revive dropped agents, restart a dead or stale PR watcher, then park the supervisor detached in tmux and hand the terminal back (attach with `resume`). Without tmux the supervisor stays stopped until `tack session resume`. `--all` covers every active session. `refresh` and `reconnect` remain available as deprecated aliases. |
| `tack session stop <session>` | Stop the session and its agents. |
| `tack session hold <session>` / `unhold <session>` | Organize a session on hold or return it to active without stopping running processes. Hold turns PR auto-fix off; unhold turns it back on. |
| `tack session archive <session>` | Close its open Tack-opened PRs, then stop and hide it, remembering which agents were interrupted. Unarchive doesn't reopen them. |
| `tack session unarchive <session>` | Restore it and resume the interrupted agents (then rejoin with `resume`). |
| `tack session delete <session>` | Close its open Tack-opened PRs, then kill processes, remove its worktrees with their local `tack/...` branches and `refs/tack-base/...` refs, and purge snapshots, artifacts and DB rows. This can't be undone. |
| `tack prune [--apply] [--include-unpushed]` | Clean up local `tack/<session>/...` and `tack/pr/<session>/...` branches and `refs/tack-base/...` refs that sessions deleted before this cleanup existed left in your project repos. Only sessions no longer in the Tack DB qualify. Dry run by default: lists what it would delete and what it keeps (checked out in a worktree, or `unpushed, kept` when the branch has commits on no remote). `--apply` deletes, then runs `git worktree prune`; `--include-unpushed` also drops unpushed branches. Never touches remote branches. |

### Projections

A projection is a session summary page published through a named [connection](#connections) to claude.ai, Confluence, Google Docs or a local file. A session can have many.

| Command | What it does |
| --- | --- |
| `tack projection list <session>` | The session's projections; `✎` marks hand edits. |
| `tack projection create <session> [--connection <name>] [--no-publish] [--open]` | Author a summary and publish it as a new page. |
| `tack projection refresh <projection> [--force] [--no-publish] [--open]` | Regenerate and republish in place. Refuses to overwrite hand edits without `--force`. |
| `tack projection edit <projection> [--no-publish]` | Edit the content in your editor, then republish it as-is with no model call. |
| `tack projection publish <projection>` | Republish the current local file (e.g. after editing it outside Tack) with no model call. |
| `tack projection open <projection>` | Open the page, or the local file when unpublished. |
| `tack projection link <session> <url> [--connection <name>]` | Record an existing page. No model or network call. |
| `tack projection unlink <projection>` | Forget it. The page and local file are kept. |
| `tack projection connections` | List connections and mark the default. |

### Documents

Link documents to a session as context for the supervisor:

- **Remote links** (Confluence pages, Google Docs/Sheets/Slides/Drive files, any other http(s) URL) are stored as references only. Tack never fetches or caches them.
- **Local files** (pdf, png, jpg, jpeg, gif, webp, md, txt, csv, json; up to 25 MB) are copied into `$TACK_HOME/documents/<session>/<docId>/`. Terminal drag-and-drop paths (quotes, `\ ` escapes) and `~` work.

Link them with `tack session create --doc <url|path>` (repeatable), `tack session docs <session> --add <url|path>`, the dashboard (`S` → `L` → `a`), or by pasting a Confluence or Google URL into a supervisor message (`autoLinkDocuments`, default on). The supervisor can also call `link_document` / `unlink_document` / `list_documents`. The dashboard shows a `📄 N docs` rollup and one `DOC` line per document under the selected session; `tack session show` lists them.

On your next message Tack tells the supervisor about newly linked documents. The supervisor reads stored files directly and fetches remote links live with its own tools: Confluence through an Atlassian MCP server, Google through `use_connection` when a Google connection is configured, or through a Drive/Docs MCP server if one is in `connections`, otherwise WebFetch for public pages. It carries what matters into the shared contract and spawn prompts; agents never open documents themselves. If it can't fetch a document, it names the `connections` entry to add.

`tack session resume` refreshes stale Tack processes automatically when the session
is idle. Dashboard config saves also refresh idle stale processes; without tmux,
replacement supervisors stay stopped until you resume them.

### tmux: detach, reattach, new session, bug report, resume

With tmux installed, interactive supervisors run inside a Tack tmux server:

| Key | Action |
| --- | --- |
| `prefix d` | Detach and leave the supervisor running. Reattach with `tack session resume <session>`. |
| `prefix N` | Park this supervisor and open a new Tack session. |
| `prefix B` | Park it and open a new session that reports a **Tack bug**, with a bounded digest of this session or the last few ops Q&A exchanges. |
| `prefix R` | Park it and run `tack session resume` for this session: refresh stale Tack processes, then reattach. |

Workspace shells also run on this server by default, with a persistent return hint. Detach to park a shell and press `T` in the dashboard to reattach. Set `dashboard.shellInTmux: false` to use a direct shell instead.

When you're nested inside your own tmux, press the prefix twice. The status bar
shows the right keys. From any terminal, `tack session create --tack-bug-from
<session> -m "what went wrong"` does the same as `prefix B`. Bug reports are always
interactive, even with `-b`. In `tack ops`, `prefix B` carries the recent ops conversation; from any terminal, use `tack session create --tack-bug-from-ops -m "what went wrong"`.

### Editing worktrees and workspaces

```bash
tack session shell <session> --pr <number>    # shell in a PR workspace on that PR's branch (reused or created)
tack session shell <session> --new [project]  # shell in a new scratch workspace
tack session shell <session> [agent]          # shell in an existing workspace or agent worktree (--force if running)
tack session discard <session> <id> [--force] # remove a workspace's worktree, local branch and row
tack session edit <session> [agent]           # open a worktree in $VISUAL / $EDITOR (fallback vim, then vi)
tack session edit <session> --project <name>  # edit the project's primary worktree
tack session edit <session> --pr <n>          # check out the PR head in its project's primary
tack session edit <session> [agent] --force   # allowed even if the agent is pending or running
tack session edit <session> --print-path      # just print the path
tack session edit <session> --new [project]   # create a scratch workspace and open it in your editor
```

- A **PR workspace** checks out an open session PR's branch, tracking origin. Use it
  to fix a PR by hand: commit, then `git push`. The supervisor never opens a PR from it.
- A **scratch workspace** is your own worktree on a fresh `tack/<session>/<id>`
  branch, forked from the up-to-date remote default branch. Use it to investigate
  or try something. The supervisor sees it in `check_agents` and `check_conflicts`,
  but opens a PR from it (committing your leftover edits) **only when you ask**.
  Otherwise discard it when you're done.
- Neither kind ever runs as an agent, and neither costs anything. In the dashboard
  they show as `scratch` or `PR #N`.
- `shell` prints a `tack workspace` banner with the branch and Git status, runs
  `$SHELL` (fallback `/bin/sh`) in the worktree with `TACK_SESSION_ID`,
  `TACK_WORKSPACE_ID` and, for a PR workspace, `TACK_PR_NUMBER` set, and prints a
  one-line summary when you exit. From the dashboard, press `T` (or `v` → `n`); detach to park the shell and use `T` to reattach. Set `dashboard.shellInTmux: false` to disable tmux for workspace shells.
- Every worktree shares the project's repo, so `git log --all` and `git branch`
  show every Tack branch. The banner tells you which commits are this branch's:

  ```text
  Base: origin/main · 2 commit(s) on this branch — git log --oneline origin/main..HEAD
  Rebase only these onto the latest base: git fetch origin main && git rebase -i origin/main
  ```

  The base is `origin/<PR base branch>` for a PR workspace (when Tack has recorded
  it), else the remote default branch. Without an origin it falls back to the pinned
  fork point (`refs/tack-base/...`, labelled `fork point`). A PR workspace also
  reminds you that a rebased branch needs `git push --force-with-lease`. The shell
  gets `TACK_BASE_REF` (e.g. `origin/main`) and `TACK_FORK_POINT` (`git merge-base
  $TACK_BASE_REF HEAD`), so `git log --oneline $TACK_BASE_REF..HEAD` works anywhere.
  Either is left unset when it can't be resolved. Scratch and agent branches never
  get an upstream, so a stray `git push` can't land on the default branch.
- `discard` refuses primary worktrees and workspaces with an open PR. It also refuses
  when the workspace holds uncommitted or untracked changes, or local commits (past
  its fork point, or ahead of `origin/<branch>` for a PR workspace), unless you pass
  `--force`. It never deletes or pushes a remote branch.
- Without an agent, `edit` considers the session's primary and scratch worktrees;
  when several exist it lists them and asks for a choice. `--project` selects a
  primary and `--pr` checks out a PR in its project's primary. Tack never commits
  or pushes manual edits. Primaries refuse an editor while a run holds the lock.

### Persona reviews and PR auto-fix

Reviews run only when you ask. They need `personas` in your config
([configuration](#personas)).

```bash
tack session review <session>                    # list configured personas
tack session review <session> <persona> [--prompt "extra focus"] [--model <key>]
tack session pr-fix <session> [on|off]           # show or set PR auto-fix for this session
```

Each review starts one independent review agent per open session PR. In the
dashboard, open the `p` PR actions menu and use `R` (review) or `f` (auto-fix), on
all of the session's PRs or just one. In an attended Claude supervisor
chat, use `/review <persona> [focus…]` and `/pr-fix [on|off]`.

<details>
<summary>How PR watch handles PRs</summary>

- **Drafts and readiness.** With `draftPrs: true`, PRs open as drafts even when
  `open_pr` asks for a ready PR. With `prWatch.autoReady`, the watcher promotes a
  draft **once** it meets all of these conditions:
  - it is mergeable;
  - no fix is busy;
  - every non-CI item has an explicit handled reply;
  - CI on the current head has settled with no failures.

  Zero checks counts as green, and a failed check fetch defers promotion. If a human
  later moves the PR back to draft, Tack respects that.
- **Fixes.** New review feedback, failing CI on the PR head (`fixCi`) or a merge
  conflict spawns a `pr_fix` agent (from the `fixer` persona, or `builder` when unset). CI fixes wait for the suite
  to settle and include bounded failed-job logs from GitHub Actions and CircleCI (needs
  `CIRCLECI_TOKEN`, `CIRCLE_TOKEN` or `circleci setup`). Agents fix from the log and
  verify with credential-free local checks (no ECR pulls or Docker builds); without a
  log they run the job command only if it works locally, otherwise decline. Unrelated flaky or infrastructure failures
  are reported without changes. `maxFixRunsPerDay` caps automatic runs per PR per
  rolling 24h; failed runs count, and supervisor `fix_pr` runs are exempt. Bot
  PR-summary comments are ignored.
- **Agent reuse.** Later fixes reuse the PR's fix agent record. Primary-worktree runs
  start from the current PR head and serialize with verification and manual editing.
  Existing per-agent worktrees keep their continuation behavior. The daily cap counts
  runs, so reuse doesn't get around it.
- **Replies.** Inline review comments get a reply in their own thread. Replies to
  conversation comments and review summaries are batched into one top-level comment
  per fix run, which quotes and links each original and cites the pushed fixes. CI
  items join that batch as links to the failing checks, without quoting logs. Human
  authors are mentioned at most once, and bots never are.

</details>

### Frontend verification (Claude in Chrome)

Waiting screenshot sessions appear in the dashboard Inbox; press Enter to attach.

Browser tools are denied in every other Claude session Tack launches.

Screenshots are taken in an **attended** Claude Code session that drives your real
Chrome through the Claude in Chrome extension, so you need Chrome open, the
extension installed and signed in, and a Claude Code version with `--chrome`. The
PR's project needs [`boot`](#projects), and the session only runs on a claude model
(the `verifier` persona when configured, otherwise the first eligible builder model or configured claude model).

```bash
tack session verify <session> --pr <n> --prompt "what to verify" [--frontend <project>] [--model <key>] [--replace]
tack session verify <session> --attach <agentId>     # join one the supervisor started
```

Ask the supervisor for screenshots and it calls `verify_pr`. That checks out the
PR head and parks the session in tmux. If your terminal is attached to the supervisor,
Tack switches it to the screenshot session and returns it to the supervisor when the
session ends. Otherwise, use the returned `--attach` command. In the dashboard's agent picker (`v`), press `a` or
Enter on a pending or running `screenshot #<n>` row. Without tmux, the attach command
runs the session in your terminal.

In the session, Claude boots the app through Tack's `boot_app`, along with the projects
its `boot.dependsOn` declares (e.g. the API a frontend calls), opens it in a **new
tab** and builds a short test plan for the happy path and relevant edge cases. It records pass, fail or blocked checks and captures key states and every failure. A screenshots-only request skips edge-case testing. Dependency servers the run started are stopped when it ends;
ones that were already running stay up. Navigation is limited to http(s) on `localhost`, `127.0.0.1`
and `[::1]`: a hook denies any other URL. The session can't edit files or run shell
commands. Chrome tools are allowed while navigation remains restricted to localhost. Publishing requires human approval. Publishing uploads the images to the `tack/screenshots/<session>`
branch and rewrites only the marked PR description block, never the PR branch. With checks, it publishes a frontend verification summary with counts and results followed by screenshots; without checks it retains the Screenshots format.
If you exit before finishing, nothing is published and the run shows `not published`.
Running it again for the same PR carries checks and attachments over. If the Claude in Chrome
tools are missing, run `/chrome` in the session to connect the extension.

## Remote hosts

Tack can run on another machine, typically a headless Linux box, and show its sessions on
your laptop. Each box owns its sessions, worktrees, credentials and processes. The laptop
mirrors them over MCP on SSH stdio (`ssh <alias> tack __remote-mcp`), started on demand.
Nothing listens on a port.

| Command | Where | What it does |
| --- | --- | --- |
| `tack host serve` | Box | Print a readiness report, then start the box's background duties as a background process that survives logout. Exits 1 if one is already running. |
| `tack host serve --foreground` | Box | Run the duties in the foreground until stopped (for systemd, tmux, debugging). Implied when systemd sets `INVOCATION_ID`. |
| `tack host serve --check` | Box | Print the readiness report and exit (status 1 when not ready). Takes no lock. |
| `tack host serve stop` | Box | Stop the background serve (SIGTERM, waits up to 30s). Exits 0 when none is running. |
| `tack host serve status` | Box | Show pid, start time, log path and whether it runs duties or waits on a dashboard. Exits 1 when not running. |
| `tack host serve reload` | Box | Reload the config (SIGHUP). |
| `tack host serve logs [-n N] [-f]` | Box | Tail `TACK_HOME/logs/serve.log`. |
| `tack host add <name> [--ssh <alias>] [--remote-tack-bin <path>] [--remote-tack-home <path>]` | Laptop | Add the box to your config and check it over SSH. |
| `tack host check <name>` | Laptop | Check the box over SSH: tack, claude/codex, git, gh auth, `TACK_HOME`, remote MCP, projects and writes. Installs nothing. |
| `tack session create --host <name> "<problem>"` | Laptop | Create a session on the box (needs `remoteWrites`). |
| `tack session resume <id> --host <name>` | Laptop | Attach to a box's session over `ssh -t`. |

A fresh box needs only an installed Tack and `tack host serve`; `serve` scaffolds the
starter config when none exists, so `tack init` is optional there. Projects come with the
sessions you send: `tack session create --host <name>` sends each local project that has a
`repo` (name, repo, description, metadata, `frontend` and `prWatch` only; `boot`,
`agentSandbox` and local paths are never copied). The box clones a project, with `gh repo clone`
(falling back to `git clone`), only when that session first uses it, for example through
`sync_projects` or `spawn_agent`, and adds it to its config. Existing box projects are never
overwritten, and nothing is cloned on `tack host add`, `tack host check` or mirror polling.

### Set up the box

1. Follow [Linux setup](#linux-setup-ubuntudebian), then Quickstart steps 3 to 6 on the box:

   ```bash
   tack init
   tack runtimes install
   claude              # type /login; open the printed URL in your laptop's browser and paste the code back
   codex login         # see below if the browser callback can't reach the box
   gh auth login       # pick the device-code flow
   tack models sync
   tack projects add https://github.com/owner/repo
   ```

   `codex login` waits for a browser callback on the box's `localhost:1455`. On a
   headless box, either forward it (`ssh -L 1455:localhost:1455 <alias>`, then run
   `codex login` in that SSH session) or log in with an API key
   (`codex login --with-api-key`, which reads the key on stdin).

2. Optionally allow writes from your laptop. Set `remoteWrites: true` in the box's config
   (`tack config edit` on the box). This lets the laptop create sessions and continue or
   stop agents on the box, which starts paid runs and executes code there. It is off by
   default and only the box owner can turn it on. Reading and `tack session resume --host`
   work without it.

3. Check the box, then run `tack host serve`:

   ```bash
   tack host serve --check
   ```

   It prints the Tack version, hostname, `TACK_HOME`, configured projects, claude and codex,
   git, `gh auth status` and whether writes are enabled. Ready means git, gh logged in, a
   writable `TACK_HOME` and at least one of claude or codex, the same rule `tack host check`
   applies from the laptop.

`tack host serve` runs the background work a laptop's `tack dashboard` normally runs: PR watch
(polling PRs and restarting PR watchers), Jira watch, session monitors and the base cache.
Without it, nothing on a headless box restarts those. It opens no port and writes only short
timestamped lifecycle lines.

It runs in the background by default: `tack host serve` prints the readiness report, starts
a detached process, confirms it is up and returns, so it survives the SSH session closing.
Output goes to `TACK_HOME/logs/serve.log` (rotated to `serve.log.1` at the next start once
it passes 10 MB). Manage it with `tack host serve status`, `logs -f`, `reload` and `stop`.
`SIGINT` or `SIGTERM` stops it; `SIGHUP` (or `reload`) reloads the config. Its pid is in
`TACK_HOME/serve.pid`.

Only one process per `TACK_HOME` runs these duties, tracked by `TACK_HOME/duties.lock`. If
you also open `tack dashboard` on the box, it leaves the duties to serve and takes them
over if serve stops. `tack host serve` started while a dashboard holds them waits and takes
over when the dashboard exits. A second `tack host serve` refuses to start, whether the
first is running duties or waiting on a dashboard.

To start it at boot, run it under a systemd user service with `--foreground`. Create
`~/.config/systemd/user/tack.service`:

```ini
[Unit]
Description=Tack background duties (tack host serve)
After=network-online.target

[Service]
ExecStart=%h/.bun/bin/tack host serve --foreground
ExecReload=/bin/kill -HUP $MAINPID
Environment=PATH=%h/.bun/bin:/usr/local/bin:/usr/bin:/bin
# Environment=TACK_HOME=%h/.tack
Restart=on-failure
RestartSec=10
# Watchers and agents that serve starts are detached; stopping serve must not kill them.
KillMode=process

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now tack
loginctl enable-linger $USER         # start at boot, and keep running when logind would kill your processes at logout
systemctl --user reload tack         # reload the config (sends SIGHUP to serve only)
journalctl --user -u tack -f         # follow the log
```

systemd sets `INVOCATION_ID`, so a unit that still runs plain `tack host serve` stays in
the foreground too. Use `reload` rather than `systemctl --user kill -s HUP tack`: `kill`
signals every process in the service, including the watchers serve started, unless you add
`--kill-whom=main`.

On a box where logind kills user processes when your last session ends, run
`loginctl enable-linger $USER` once so the background serve survives logout.

To watch it live, run it in tmux with `--foreground`:

```bash
tmux new -d -s tack-serve 'tack host serve --foreground'
tmux attach -t tack-serve      # see its log; prefix d to detach
```

### Set up the laptop

Tack runs ssh with `BatchMode=yes`, so password and host-key prompts fail instead of
asking. Give the box an alias with key authentication in `~/.ssh/config`:

```
Host devbox
  HostName devbox.example.com
  User me
  IdentityFile ~/.ssh/id_ed25519
```

SSH in once by hand to accept the host key, and confirm `tack` is on the non-interactive
PATH:

```bash
ssh devbox 'command -v tack'
```

Then add and check the host:

```bash
tack host add devbox --ssh devbox
tack host check devbox
```

Pass `--remote-tack-bin <path>` if `tack` isn't on the box's non-interactive PATH, and
`--remote-tack-home <path>` if the box uses a non-default `TACK_HOME`.

### Daily use

- Press `H` in `tack dashboard` for the remote sessions view. Remote stop and continue
  actions ask first.
- `tack session create --host devbox "Fix the flaky login test"` creates a session on the
  box (requires `remoteWrites: true` there).
- `tack session resume <id> --host devbox` attaches to a box's session over SSH, with or
  without `remoteWrites`. Detaching returns you to the laptop.

### Remote troubleshooting

| Symptom | Fix |
| --- | --- |
| `tack host check` says tack is not found on the non-interactive PATH | Put the PATH export at the **top** of the box's `~/.bashrc` (see [Linux setup](#linux-setup-ubuntudebian)), or `tack host add … --remote-tack-bin /home/me/.bun/bin/tack`. |
| `version-mismatch` | Update Tack on both machines (`git pull && bun install` in each checkout). |
| Remote create, continue or stop says writes are disabled | Set `remoteWrites: true` in the box's config with `tack config edit` on the box. |
| `tack host serve` says it is already running, or another tack host serve is running | Run `tack host serve status` to see it, and `tack host serve stop` to stop it; only one is needed. |
| `Permission denied (publickey)` or `Host key verification failed` | Set up key auth in `~/.ssh/config` and SSH in by hand once to accept the host key. |

---

## Configuration reference

The config lives at `~/.tack/config.ts`: a TypeScript module that `export default`s
an object. It is validated with zod at load, so mistakes fail loudly.

```bash
tack config            # print the path (same as `tack config path`)
tack config edit       # open it in $VISUAL / $EDITOR, then validate
```

A minimal config, mirroring the `tack init` starter:

```ts
export default ({
  projects: [
    {
      name: "my-app", path: "~/Code/my-app",
      description: "What this repo is and what lives in it.",
      metadata: { language: "TypeScript", frameworks: ["React", "Bun"] },
    },
  ],

  models: [
    { key: "opus-5", provider: "anthropic", name: "Opus", version: "5", runtime: "claude", id: "claude-opus-5", effort: "high" },
    { key: "sonnet-5", provider: "anthropic", name: "Sonnet", version: "5", runtime: "claude", id: "claude-sonnet-5" },
    {
      key: "gpt-6.1-sol", provider: "openai", name: "GPT-6.1 Sol", version: "6.1",
      runtime: "codex", id: "gpt-6.1-sol", effort: "medium",
      // placeholder rates: `tack models sync` fills real ones from models.dev
      pricing: { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.4, cacheWritePer1M: 5 },
    },
  ],

  // Roles reference model `key`s
  roles: { supervisor: "opus-5", summary: "sonnet-5" },

  runtimes: {},
  readAllowlist: [],
  connections: [],
  agentReuse: { enabled: true, maxIdleHours: 24 },
  prWatch: {},
  autoOpenPrs: true,
  autoLinkPrs: true,
  autoLinkDocuments: true,
  draftPrs: true,
});
```

### Top-level keys

| Key | Default | Purpose |
| --- | --- | --- |
| `projects` | `[]` | Repos the supervisor can reason over. |
| `projectsDir` | unset | Where `projects add <github-url>` clones (`<projectsDir>/<repo>`); defaults to `~/.tack/repos/<owner>/<repo>`. |
| `models` | `[]` | Models available to roles and personas. |
| `roles` | **required** | `supervisor`, `summary`, optional `projection` (defaults to supervisor): model key(s). |
| `personas` | `[]` | Named agent personas, including optional fixer and verifier. |
| `runtimes` | `{}` | Per-runtime `bin`, `version` and `versionPolicy`. |
| `readAllowlist` | `[]` | Extra read-only paths the supervisor may investigate beyond the project snapshots. |
| `agentSandbox` | unset | `{ allowedDomains, allowLocalBinding, readPaths, writePaths, unsandboxedCommands }`: extra hosts, paths and Claude installer exceptions worktree agents' shell commands may use. `allowLocalBinding` (default `false`, Claude only) opens all localhost ports on macOS; Codex and Grok ignore it (see [Agent sandbox](#agent-sandbox)). Changed by ops with confirmation or via `tack config edit`. |
| `connections` | built-ins | External integrations and [publishing destinations](#connections). |
| `projections` | unset | `{ defaultConnection }`. |
| `prWatch` | see below | Background PR polling and auto-fix. |
| `agentReuse` | `{ enabled: true, maxIdleHours: 24 }` | Continue a PR's previous agent conversation for fixes. |
| `baseCache` | `{ enabled: true, intervalSeconds: 120, maxAgeSeconds: 600 }` | Background refresh of project default branches, so agents start fast. |
| `autoOpenPrs` | `true` | Supervisor opens PRs without asking; `false` asks and confirms each one. |
| `autoLinkPrs` | `true` | Adopt GitHub PR URLs from your messages into the session automatically; `false` leaves it to the supervisor's `link_pr`. |
| `autoLinkDocuments` | `true` | Link Confluence and Google document URLs from your messages to the session as [documents](#documents) (references only); `false` leaves it to the supervisor's `link_document`. |
| `draftPrs` | `true` | Force new PRs to draft; `false` honours `open_pr`'s `draft` argument. |
| `jira` | unset | `{ connection, siteUrl, cloudId?, watch? }`: ticket tracking and optional checks; `watch.start` defaults to true. |

### Projects

```bash
tack projects                    # list (same as `tack projects list`)
tack projects add <path|github-url> | --all
tack projects refresh <name|path> | --all   # re-summarize description + metadata in place
tack projects remove <name|path>
```

| Field | Required | Notes |
| --- | --- | --- |
| `name` | yes | Shown in the dashboard and used by the supervisor. |
| `path` | yes | `~` is expanded. |
| `repo` | no | Set when added from a GitHub URL; the canonical repo URL. |
| `description` | yes | **This field is load-bearing.** The supervisor uses it to choose which repos to snapshot *before* reading any code. |
| `metadata` | no | `{ language, frameworks[] }`, used to route on tech stack. |
| `projects[].prWatch.allowAuthors` | no | GitHub authors added to the global `bots` and `humans` allow-lists for this project. These only control which comments PR watch picks up and replies to automatically; an explicit `fix_pr` reads comments from anyone. |
| `projects[].agentSandbox` | no | Unioned with the top-level `agentSandbox` for this project's agents. |

For example, set `prWatch: { allowAuthors: { bots: ["project-review-bot"], humans: ["alice"] } }` on a project.

`projects add` and `projects refresh` have the summary model write `description`
and `metadata` for you.

Given a GitHub URL (`https://`, `git@github.com:`, `ssh://` or bare `github.com/owner/repo`),
`projects add` clones it with `git clone` to `<projectsDir>/<repo>`, or to
`~/.tack/repos/<owner>/<repo>` when `projectsDir` is unset, then registers it like a
path. A project with the same name or destination is skipped without cloning. An
existing destination is reused when its `origin` is the same GitHub repo, and skipped
otherwise. If summarizing fails, the clone stays in place so a re-run reuses it. `tack session create` also auto-registers the current git
repo if it isn't configured yet.

### Agent sandbox

For what each kind of agent can do and how it is held back, see [GUARDRAILS.md](./GUARDRAILS.md).

Worktree agents run sandboxed, except for listed app tasks described below: their shell commands can't reach the network or
read and write outside their worktree. Other commands that need additional hosts or paths can use an opt-in allowlist:

Agents use the `tack` coordination tool `run_task` for dependency installs and project scripts. Other sandboxed commands report any additional entries they need.

```ts
agentSandbox: {
  allowedDomains: ["*.jfrog.io", "rubygems.org", "index.rubygems.org"],
  readPaths: ["~/.rbenv"],                                                  // read-only
  writePaths: ["~/.rbenv/versions/*/lib/ruby/gems/*", "~/.gem", "~/.bundle"], // writable (and readable)
},
```

- `allowLocalBinding: true` (default `false`) lets Claude worktree agents reach
  services on localhost, such as Postgres on `localhost:5432`. It sets Claude
  Code's `sandbox.network.allowLocalBinding`, which is not a port list: on macOS it
  opens **all** localhost ports to sandboxed commands and also lets them listen on
  ports (a non-loopback listener is reachable from other machines). An
  unauthenticated localhost service can act for a command outside the sandbox. It
  has no effect on Linux or WSL2. **Codex and Grok ignore it.** It is on if either
  the top-level or the project's block sets it `true`; a project's `false` does not
  override a top-level `true`.
- Each list defaults to `[]`; `~` is expanded. A project's
  `projects[].agentSandbox` is unioned with the top-level block for that project's
  agents, so put repo-specific registries there.
- `readPaths` and `writePaths` accept globs (`*`, `**`, `?`, `[...]`, `{a,b}`), so a
  newly installed Ruby or Node version is picked up without editing config. Globs
  are expanded to the matching files and directories each time an agent launches.
  A trailing `**` or `**/*` grants the directory before it (`~/.rbenv/**/*` grants
  `~/.rbenv`) without walking the tree, since a directory grants its whole subtree.
  A glob
  that matches nothing, or more than 256 paths, is not granted and is named in the
  agent's context so it can report it; use a directory entry instead of a broad
  glob. Entries without glob characters pass through as-is.
- A directory entry grants its whole subtree, so a path under one adds nothing.
  Tack drops an entry that a parent entry in the same list already covers, and a
  `readPaths` entry at or under a `writePaths` entry, since writable paths are
  readable too. `read_config` lists these under `effective.agentSandbox.redundant`
  next to the resolved `readable`, `writable` and `allowedDomains`.
- **App tasks (all runtimes).** Use `run_task` with a plain command.
  By default these subcommands are allowed:
  `bundle install`, `bundle update`, `bundle lock`, `bundle add`, `gem install`,
  `npm install`, `npm ci`, `yarn install`, `yarn add`, `pnpm install`, `pnpm add`,
  `bun install`, `bun add`, `pip install`, `uv sync`, `uv add`, `uv pip install`,
  `poetry install`, `poetry lock`, `go mod download`, `cargo fetch`,
  `bin/rails generate`, `bin/rails db:migrate`, and `bin/rails db:rollback`.
  Set `agentSandbox.unsandboxedCommands` to replace the defaults, or `[]` to opt out;
  a project's list adds to the top-level list. Plain entries match whole-word
  command prefixes; glob entries match the full command. Shell syntax, quoted
  arguments and unsafe executable paths are rejected. Repo-relative scripts require a plain
  matching entry and must resolve to a regular file inside the real worktree; glob
  entries cannot authorize executable paths. Tack spawns argv without a shell
  in the agent's DB-recorded worktree, with its inherited environment and the
  project's installed nvm Node first on PATH when resolved (see PATH tools below).
  One call per agent runs at a time, with a 20-minute timeout that kills the process tree.
  Results include exit status, duration and a 30k-character combined output tail;
  the full output is saved in the agent log. Screenshot agents do not expose it.
  Listed tasks, including migrations, generators, initializers, Gemfiles and install scripts, run outside
  the sandbox with full disk and network access, the same trade-off accepted for
  excluded installers in #166. Claude's `sandbox.excludedCommands` includes the configured entries;
  agents must use `run_task` for reliable execution.
- **Claude Bun commands.** Sandbox restrictions on reading worktree parent directories
  prevent `bun run`, `bun test` and `bunx` from starting (`CouldntReadCurrentDirectory`);
  `readPaths` cannot fix this. A per-project `unsandboxedCommands` entry for each
  needed command is an option, but runs project code outside the sandbox.
- **PATH tools.** Worktree agents resolve an installed nvm Node from the first line
  of `.nvmrc`, then `.node-version`, or the nvm default alias when neither exists.
  Tack follows aliases (up to five hops), including `lts/*`, and chooses the highest
  installed matching version; `node` and `stable` choose the highest installed version.
  It uses `NVM_DIR` or `~/.nvm`, never runs nvm or installs Node, and prepends the
  resolved bin directory to PATH for agent shells and `run_task`. Unresolved
  versions leave PATH unchanged. The agent context names the selected version and
  reports its bin directory if unreadable. `read_config` reports home-directory PATH
  entries inaccessible to Claude agents as `effective.agentSandbox.pathUnreadable`, including per project.
  `agentSandbox.readPaths` is enough for toolchains like `~/.nvm`. For Claude
  worktree agents, resolved human `readPaths` and `writePaths` become working
  directories through `--add-dir`, so Read/Grep/Glob can see them and Bash can
  name them. Read-only paths get absolute `Edit(//path/**)` permission denies
  (which cover Write too) and `sandbox.filesystem.denyWrite`. Paths at or under
  a `writePaths` entry get no deny: Bash and the in-process edit tools can both
  write there. This edit-tool access is an accepted trade-off. Worktree Git
  grants do not become working directories. All sandbox hard gates stay enabled.
  A read-only root containing a write path stays sandbox `allowRead` only, with no
  `--add-dir` or write deny; its nested write paths still become working directories.
- **Claude Code deny rules win.** `Read(...)` entries in `permissions.deny` and
  `sandbox.filesystem.denyRead` in Claude Code's own settings (managed
  `managed-settings.json` and `managed-settings.d/*.json`, often org-managed, and
  `~/.claude/settings.json`) also apply to the sandbox and override `agentSandbox`
  allowances. A rule like `Read(//**/*.pem)` blocks those files under an allowed
  `~/.rbenv` too, and no `readPaths` entry can lift it. Tack reads only these deny
  patterns (never anything else in those files), lists them in claude agents'
  context and in `read_config` as `effective.agentSandbox.claudeReadDenies`, and
  leaves them alone: changing one is a decision for whoever owns that policy. Tack
  detects configured TLS trust paths blocked by these rules and reports them in agent
  context and `effective.agentSandbox.tlsTrustBlocked`; other sandboxed HTTPS
  commands may fail while excluded installers can use those paths.
  Grok agents see Tack's own fixed credential denies the same way.
- Only worktree agents get it. The supervisor, summaries and read-only runs never do.
- **Claude** adds the domains to `sandbox.network.allowedDomains`, `readPaths` (and
  `writePaths`) to `sandbox.filesystem.allowRead`, and `writePaths` to
  `sandbox.filesystem.allowWrite`, keeping the hard gates. Human read and write
  paths also become working directories for Read/Grep/Glob and Bash, with write
  protection and the exception for read roots containing write paths described above.
- **Codex** can't scope network access by host: any `allowedDomains` entry turns on
  network access for all hosts (`sandbox_workspace_write.network_access=true`).
  `writePaths` become `--add-dir`s. `readPaths` are a no-op because Codex's sandbox
  already reads the whole disk.
- **Grok** writes the allowances into a Tack-owned `tack-agent` sandbox profile
  (see [Grok runtime](#grok-runtime)). `writePaths` become `read_write` and
  `readPaths` are a no-op, since the profile extends `workspace`, which reads
  anywhere. Network is all-or-nothing: off with no `allowedDomains`, on for all
  hosts with any. Grok enforces that only on **Linux**. **On macOS a grok agent
  always has network access.**
- **Credentials:** an allowed path like `~/.bundle` exposes the credentials in it (e.g.
  a JFrog token in `~/.bundle/config`) to every agent shell command. List only
  what the toolchain needs.
- Change `agentSandbox` and `projects.<name>.agentSandbox` through ops, which shows the diff in chat for you to Accept or Decline, or use `tack config edit`.

### Models and roles

| Model field | Required | Notes |
| --- | --- | --- |
| `key` | yes | Stable handle that roles reference, version-qualified (e.g. `opus-5`). |
| `provider` / `name` / `version` | yes | Describe the model, e.g. `anthropic` / `Opus` / `5`. |
| `runtime` | yes | `claude`, `codex` or `grok`. grok can't back the `supervisor` or `projection` role; config load rejects that. |
| `id` | yes | Passed to the CLI (`claude --model <id>` / `codex exec -m <id>` / `grok -m <id>`). |
| `effort` | no | `low` · `medium` · `high` · `xhigh` · `max`. |
| `pricing` | no | USD per 1M tokens (`inputPer1M`, `outputPer1M`, `cacheReadPer1M`, `cacheWritePer1M`). **Codex and grok models need this to report a cost**; Claude reports cost directly. |

```bash
tack models                     # list models + role pins (same as `tack models list`)
tack models sync [--all]        # reconcile with connected runtimes, then fill codex pricing (alias: `refresh`)
tack roles                      # list role pins (same as `tack roles list`)
tack roles set agent gpt-6.1-sol opus-5   # several candidates (also: gpt-6.1-sol,opus-5)
tack roles set agent opus-5               # back to a single model
```

- **Role lists:** each role takes one key or a non-empty list, and unknown keys fail
  at load. With several distinct keys, Tack picks one uniformly at random:
  - supervisor picks are fixed for the session, including resumes;
  - agent picks are fixed when the agent spawns;
  - summary calls pick each time.

  The summary model also writes project descriptions and session titles.
- **`models sync`:** adds every model each connected runtime offers and skips ones
  already configured.
  - For codex, "offered" means what *your* login can use (`codex debug models`; a
    ChatGPT login and an API key see different sets). Sync also **removes** codex
    models the login can't run. Any role pinned to a removed model is re-pinned,
    with a warning, to the newest same-family model from that provider.
  - Claude can't list models, so Claude models come from Tack's catalog and are
    never removed.
  - Sync then fetches codex pricing from [models.dev](https://models.dev). This is
    a read-only call, and nothing of yours is sent. `--all` re-fetches pricing for
    every codex model.
- **Preflight:** an agent whose model the login doesn't offer is refused at spawn,
  and `tack runtimes doctor` warns about it. The fix is `tack models sync`. If the
  login's model list can't be read, the check is skipped.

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
roles: { supervisor: "router-opus", summary: "router-claude" },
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

### Runtimes

```bash
tack runtimes                    # list status (same as `tack runtimes list`; alias `runtime`)
tack runtimes doctor             # resolve binaries, check pins + drift, check auth, check role models
tack runtimes install [runtime]  # install claude + codex (or one) and verify grok, then sync models (--no-models skips)
tack runtimes pin claude 2.1.261 # write a version pin
tack runtimes sync [runtime]     # re-pin pinned runtimes to what's installed now (adopt drift)
```

```ts
runtimes: {
  claude: { version: "2.1.261" },                                        // advisory pin
  codex: { bin: "~/.local/bin/codex", version: "0.147.0", versionPolicy: "strict" },
},
```

| Field | Notes |
| --- | --- |
| `bin` | A specific executable. Defaults to the runtime name on `PATH`. Tack never installs over a `bin` you set; `runtimes install` only verifies it. |
| `version` | Checked against `<bin> --version` before runs. Without a pin, `tack runtimes install` installs or upgrades the latest release globally (`bun add -g`). With one, it installs that version into `~/.tack/runtimes/` instead, as `tack init` does. |
| `versionPolicy` | What a mismatch does: `"warn"` (default) logs once and continues, so a self-updating claude never blocks; `"strict"` fails the run; `"off"` skips the check. |

#### Grok runtime

Grok Build (`grok`) is supported for **headless runs only**: worker agents, PR-fix
agents, persona reviews and the read-only `summary` role (titles, project
descriptions, Jira checks). The supervisor, ops and projection authoring need attended
hooks that only Claude implements, so config load rejects a grok model on the
`supervisor` or `projection` role (`projection` falls back to `supervisor`).

- **Install is verify-only.** Grok Build ships only as a piped shell installer,
  which Tack never runs. `tack runtimes install` and `tack init` just check `grok`
  on PATH (or your `bin`) against any `version` pin. They never run an installer
  or `grok update`. Install it yourself, then `grok login`, or set `XAI_API_KEY`
  for headless use.
- **Per-run `.grok/` files.** Grok has no inline MCP or sandbox flags, so before each
  run Tack writes `.grok/config.toml` (only Tack's `[mcp_servers.*]`) and, for write
  runs, `.grok/sandbox.toml` (only `[profiles.tack-agent]`) into the worktree. It
  adds `.grok/` to the repo's `info/exclude` so they're never committed. A repo
  that already **tracks** either file is refused, not overwritten. Run that
  project's agents on claude or codex instead.
- **Posture.** Write runs use `--always-approve --sandbox tack-agent`, a
  `workspace` profile that also grants the shared Git metadata write paths: the
  worktree's Git directory and the common objects, refs, logs and existing reftable
  directories, plus your `writePaths`. The common Git root, hooks and config are
  not writable through this grant. It denies `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.gnupg`, `**/.env`,
  `**/*.pem` and the rest of Tack's home. Read-only runs use `--sandbox read-only`
  and deny the `Edit` tool, plus `Bash` when shell is disallowed. Tack never passes
  `--sandbox off`, which is grok's default.
- **Network caveat.** Grok enforces `restrict_network` on Linux only. On macOS a
  grok agent's shell always has network access.
- **MCP isolation.** Claude/Cursor MCP imports are switched off for runs
  (`GROK_CLAUDE_MCPS_ENABLED=0`, `GROK_CURSOR_MCPS_ENABLED=0`). Servers in your own
  `~/.grok/config.toml` still load. Repo rules (`AGENTS.md`, `CLAUDE.md`,
  `.grok/rules`, …) load as usual.
- **Models.** `tack models sync` reads the plain-text `grok models` listing (default
  first), and falls back to the catalog (`grok-4.7`) when that output doesn't parse.
  Grok also hosts other vendors' models, and their ids clash with claude and codex
  keys, so **grok keys are namespaced**. An id that starts with `grok-` keeps it as
  the key. Every other id gets a `grok-` prefix. The `id` passed to `-m` stays bare.

  | `grok models` id | Tack key | `provider` |
  | --- | --- | --- |
  | `grok-4.7` | `grok-4.7` | `xai` |
  | `claude-opus-5-5` | `grok-claude-opus-5-5` | `anthropic` |
  | `gpt-5.6-luna` | `grok-gpt-5.6-luna` | `openai` |
  | `auto-smart` | `grok-auto-smart` | `grok` |

  ```bash
  tack roles set agent grok-4.7                # Grok 4.7 on grok
  tack roles set agent grok-claude-opus-5-5    # Claude Opus 5.5, hosted by grok
  ```

  When sync re-pins a role whose model is gone, it stays on the same runtime
  where it can. It never moves `supervisor` or `projection` onto grok.
- **Cost** is computed from reported tokens × the model's `pricing`.

### Personas

```ts
personas: [
  { name: "builder", description: "Implement the assigned task.", model: ["opus-5", "gpt-6.1-sol"], permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
  { name: "monitor", description: "Look for security issues and misalignment.", model: "sonnet-5", runtime: "claude", permissions: {}, background: true },
  { name: "adversarial", description: "Strict adversarial reviewer. Assume the change is wrong; find concrete correctness and security failures.", model: "opus-5", permissions: {} },
],
```

The supervisor spawns agents from this pool. `builder` and `monitor` are required.

| Key | Notes |
| --- | --- |
| `name` | Unique. |
| `description` | The persona's instructions. |
| `model` | A model key or a non-empty list of keys. Each spawn picks one at random, and the run uses that model's runtime, so one list may mix claude, codex and grok models. |
| `runtime` | Optional. When set, every model in `model` must use that runtime. |
| `permissions.access` | `"read"` (default; no edits, no shell) or `"write"`. |
| `permissions.canOpenPr` | Default `false`. |
| `permissions.network` | `"none"` (default) or `"sandbox"`, which uses `agentSandbox` network settings. |
| `background` | Prefer a model from a different family than the author's (the monitor and background reviewers). |

Write personas get Tack's pre-action gate only on claude models. Codex and grok picks
run without it, and loading the config prints one warning per persona that lists those
models. Reviews prefer a model different from the author's when one is available.

### Dashboard settings

| Key | Default | Notes |
| --- | --- | --- |
| `dashboard.shellAfterEdit` | `true` | Open a workspace shell after the editor. |
| `dashboard.shellInTmux` | `true` | Host workspace shells in Tack’s tmux server so they can be parked and reattached. |
| `dashboard.panes` | `{ sessions: 80, hold: 20, inbox: 80, prs: 20 }` | Board pane heights in whole percents (1–99). Left column: sessions above hold; right column: inbox above PRs. Give one side of a column and the other is 100 minus it; give both and they must add up to 100. Narrow terminals stack sessions, hold and PRs in one column: PRs take `prs`% and sessions and hold share the rest. |

### PR watch and PR settings

| Key | Default | Notes |
| --- | --- | --- |
| `prWatch.enabled` | `true` | `false` means a watcher never starts. |
| `prWatch.intervalSeconds` | `300` | Poll cadence for the watcher and the dashboard's PR refresh (min 60). |
| `prWatch.autoReady` | `true` | Promote drafts once feedback is addressed and CI is green. |
| `prWatch.autoPush` | `true` | Push fix commits (never force). |
| `prWatch.reply` | `true` | Reply on GitHub to each handled comment. |
| `prWatch.allowAuthors` | `{ bots: ["cursor", "coderabbitai", "copilot-pull-request-reviewer", "copilot"], humans: [] }` | Only controls which comments PR watch picks up and replies to automatically; an explicit `fix_pr` (and `link_pr`'s baseline of existing comments) reads review comments from anyone, signed or not. For the watcher, comments from listed bots are eligible; listed humans must include an AI signature line: `Sent from … AI agent|bot`, or one starting (after an optional `—`/`–`/`-`/`🤖`) with `<agent>, on behalf of <name>`, `Sent from|Written by|Generated with|Posted via|… <agent>` / `via <agent>` (only a link, `for <name>` or punctuation may follow), or `Co-Authored-By: <agent>`. Agents: Claude (Code), Codex, Copilot, Cursor, ChatGPT, Gemini. Lines in code fences and `>` blockquotes are ignored. Matching is case-insensitive and ignores a trailing `[bot]`; project entries add to each section. Legacy arrays are read as bots. |
| `prWatch.fixCi` | `true` | Also fix failing CI. Draft readiness still checks CI when this is `false`. |
| `prWatch.maxFixRunsPerDay` | `5` | Cap on automatic fix runs per PR per rolling 24h. |
| `agentReuse.enabled` / `maxIdleHours` | `true` / `24` | Reuse the PR's last agent conversation for fixes. |
| `autoOpenPrs` | `true` | See [Before your first session](#before-your-first-session). |
| `autoLinkPrs` | `true` | Auto-link PR URLs pasted into supervisor messages (read-only `gh`). |
| `draftPrs` | `true` | Force drafts. |

### `readAllowlist`, `connections`, `jira`

`readAllowlist` grants the supervisor extra read-only directories. An `mcp` connection without `tools` mounts its inline stdio or HTTP servers in the supervisor. A connection with `tools` is invoked via `use_connection`. Server entries are `{ name, command, args?, env? }`, `{ name, url, headers? }`, or an inherited `{ name }` for tool-running Claude connections. HTTP headers are for static, non-secret values only; never put tokens in them. OAuth servers need no headers: sign in using `/mcp` in an interactive Claude supervisor or `codex mcp login <name>`. `read_config` redacts env and header values. `jira.connection` must name a connection with exactly one inline stdio server; `siteUrl` builds ticket links.

See [Recommended Chime setup](#recommended-chime-setup) for a working example.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No plan approval prompt appears | Type `/approve` in the supervisor chat, or run `tack session approve <session>`. |
| Agent fails with `model_not_found`, or doctor warns that a model isn't offered | `tack models sync` (re-pins roles to models your login offers). |
| Agents fail because `grok` isn't installed or signed in | Install Grok Build yourself, run `grok login` (or set `XAI_API_KEY`), then `tack runtimes doctor`. |
| A grok agent fails with "This repo tracks .grok/…" | The project checks in its own grok config, which Tack won't overwrite. Pin that work to a claude or codex model. |
| Agents fail because `codex` isn't installed | `tack runtimes install codex` and `codex login`, or `tack roles set agent opus-5`. |
| A runtime is outdated or `not found` | `tack runtimes install [runtime]` installs or upgrades it to the latest. A pinned runtime gets its pin. |
| `tack: command not found` after `bun link` (or `claude`/`codex` not found after `runtimes install`) | Add bun's global bin (`bun pm bin -g`) to PATH as in step 2. |
| `runtimes install` warns that PATH resolves elsewhere | Another copy (e.g. a native installer's `~/.local/bin/claude`) shadows bun's. Put bun's global bin (`bun pm bin -g`) earlier on PATH, or remove the other copy. |
| Version drift warning | `tack runtimes doctor` to see it; `tack runtimes sync` to adopt the installed version, or `tack runtimes install <runtime>` to restore the pin. |
| `mismatch` / run stops on version | That runtime has `versionPolicy: "strict"`. Sync, install the pin or relax the policy. |
| Auth failures mid-run | `tack runtimes doctor` shows auth state; run `claude` (then `/login`) or `codex login`, then `tack models sync`. |
| PRs aren't discovered and the dashboard says `gh not found` | Install `gh` and run `gh auth login`. |
| PRs look stale | `tack session poll-prs <session>` or dashboard `p`. |
| Tack's fetches or pushes fail with `Permission denied (publickey)` or `Host key verification failed`, or agents start from an old base | Tack's own git never prompts, so ssh can't ask for a key passphrase or a new host key. It runs `ssh -o BatchMode=yes` unless you set `GIT_SSH_COMMAND`, `GIT_SSH` or `core.sshCommand`, which Tack leaves as they are. Load your key with `ssh-add`, and accept the host key once with `ssh -T git@github.com`. |
| Session seems stuck or its supervisor exited | `tack session resume <session>`. |
| Session or agents died after the laptop slept or the network dropped | `tack session restart <session>` (or `--all`), or dashboard `S` → `r`. |
| `stale` badge after updating Tack | `tack session restart <session>` (or `--all`), or dashboard `S` → `r`. |
| `jira unavailable` in the dashboard | Check that the `connections` entry runs (`uvx` on PATH) and its OAuth cache is seeded. |
| Supervisor says an HTTP MCP server (e.g. `glean`) needs authentication | In the interactive supervisor run `/mcp` and sign in to that server (claude), or run `codex mcp login <name>` (codex). |
| `t` → `o` says no Jira site is configured | Add a `jira` block with `siteUrl`. |
| `Config has errors` | `tack config edit`; the message names the failing key. |
| Detached and lost the supervisor | `tack session list`, then `tack session resume <session>`. |
| Editor won't open | Set `$VISUAL` or `$EDITOR`. |
| `tack host check` says tack is not found on the non-interactive PATH | PATH export at the top of the box's `~/.bashrc`, or `--remote-tack-bin` (see [Remote hosts](#remote-hosts)). |
| Remote host reports `version-mismatch` | Update Tack on both machines. |
| Remote writes are disabled | `remoteWrites: true` in the box's config (`tack config edit` on the box). |
| `tack host serve` refuses: another serve is running | One is already running for that `TACK_HOME`; see it with `tack host serve status`, stop it with `tack host serve stop`, or keep it. |

---

## Development

```bash
bun install
bun run typecheck                 # tsc --noEmit; keep it green
bun test                          # unit tests under test/
bun run ./bin/tack.ts --help      # run from source without bun link

# Always use a throwaway state root so you never touch a real ~/.tack:
export TACK_HOME=$(mktemp -d)/tack
bun run ./bin/tack.ts init
```

Live runs cost money and change repos. Validate a change with a small session
first, such as `bun run ./bin/tack.ts -m "<small task>"` against that throwaway
`TACK_HOME`. See [SPEC.md](./SPEC.md) for the
design and [AGENTS.md](./AGENTS.md) for conventions and extension points (adding a
model, runtime, persona or supervisor tool).

Named `workers` run alongside the main server; use `servers logs --worker <name>` to view a worker log. Manage configured applications with `tack session servers list <session>`, `boot`, `stop`, `restart`, `logs`, and `open`. Use `--probe` on list to check health, or `--json` for structured output. The dashboard Servers panel (`S` → `b`) offers the same actions and health checks. Define reusable `bootRecipes` and reference them from
project `boot` settings; see SPEC.md §11 for details. A project's `boot.dependsOn` lists projects that boot before it whenever it boots:

```ts
{ name: "workflow-engine-client", path, description, frontend: true,
  boot: { dependsOn: ["workflow-engine-service"], run: "bun run dev", url: "http://localhost:3000" } },
{ name: "workflow-engine-service", path, description, boot: { run: "bin/rails server -p 5000" } },
```

Boot commands read optional secret files `$TACK_HOME/boot.env` and `$TACK_HOME/boot/<project>.env` (default home `~/.tack`). Project names containing `/` are URL-encoded in the filename. Values take precedence in this order: process environment < shared file < project file < config `boot.env`. Files are read again for each command, including teardown. For example:

```dotenv
API_KEY=your-secret
export DATABASE_URL='postgres://localhost/app'
MESSAGE="hello"
```

Keep these files private with `chmod 600 ~/.tack/boot.env ~/.tack/boot/<project>.env` (substitute your `TACK_HOME` if set). Tack warns in the boot log when group or other permissions are set. File values are not stored in boot plans.

Each project boots from its single eligible session worktree. If several distinct worktrees exist, Tack asks which to use; if none exist, it uses a dependency checkout: a detached worktree of its default branch under `<worktrees>/<session>/deps/<project>`, reused for the rest of the session. A dependency already running in the session is left alone; one held by another session goes through the usual steal confirmation. Stopping a project leaves its dependencies running. Mark projects `frontend: true` with a boot URL to open their booted apps using `w` in the dashboard or `tack session servers open <session>`.


#### Connections

```ts
connections: [
  { name: "team-wiki", kind: "confluence", site: "acme.atlassian.net", spaceKey: "ENG", parentId: "12345", mcpServers: [{ name: "Atlassian" }] }, // settings optional; default: your personal space
  { name: "drive", kind: "google-doc", folderId: "1AbC…", mcpServers: [{ name: "claude_ai_Google_Drive" }], tools: ["mcp__claude_ai_Google_Drive__…"] }, // settings optional; default: My Drive
],
projections: { defaultConnection: "team-wiki" },
```

A connection kind is `claude-artifact`, `confluence`, `google-doc`, `local`, or `mcp`; names are unique and match `[A-Za-z0-9_.-]+`. A publish kind gets a built-in connection when no declared connection has that kind or uses its name. `projections.defaultConnection` selects the default; if the preferred built-in is unavailable, the first publish connection is used. A connection may set `model` or `runtime`; its model authors and publishes the projection. Otherwise `roles.projection` authors and the default Claude model publishes. Tool-running connections require a non-gateway Claude model; local supports Claude or Codex.

Confluence defaults to the inherited `Atlassian` server and its standard tool list; Google Docs defaults to `claude_ai_Google_Drive`. Set `mcpServers` to inline or inherited servers and `tools` to replace the publish allowlist. A bare tool name requires exactly one server; otherwise use `mcp__<server>__<tool>`. Publishing runs read-only and without a shell. Tack holds no credentials and makes no direct API calls. Confluence pages are created private (`isPrivate: true`); Google Docs are never shared. If privacy cannot be confirmed, Tack retains the URL and warns.

**Privacy:** publishing sends session information from the digest, including the contract, PR bodies and agent output excerpts, to the connection's destination: claude.ai as a private artifact, or your organization's internal Atlassian or Google Workspace tenant. Nothing is published unless you trigger it: a `tack projection` command, a confirmed dashboard action (or saving an edit of an already published projection), or the supervisor publishing an Artifact you asked for. With the claude runtime, such an Artifact is recorded as a projection automatically; the supervisor can also use `list_projections`, `link_projection` and `unlink_projection`.

Jira checks are off by default. Set `jira.watch.mode` to `evaluate` to record verdicts locally, or `update` to let the Jira watcher transition met tickets to a Done-category status and add one comment. In update mode, `jira.watch.start` (default true) also moves a linked To Do ticket to In Progress and assigns it to the authenticated Jira user when it's unassigned. The check treats merged PRs from every session linked to the same ticket (archived ones too) as evidence, so a ticket split across sessions can pass. Run `tack session jira-check <id> [--dry-run] [--force]` for an inline check, or press `t` → `c` ("Check tickets now") in the dashboard to refresh statuses for the listed sessions and then re-check even a ticket already judged at the latest merge; both still require this session's PRs to be merged or closed (`--force` skips that).


## Supervisor connections

For inherited claude.ai connections, connect each service to your account first, then verify its server and tool names with `/mcp` or `claude mcp list`.

```ts
connections: [{
  name: "docs", kind: "mcp", mcpServers: [{ name: "claude_ai_Google_Docs" }],
  tools: [{ name: "read_document", readOnly: true }, "create_document"],
}],
```

`use_connection` runs only the declared tools. Only tools marked `readOnly: true` are reads; all others are writes. Reads are available while planning; writes require an approved plan naming the connection. Output is untrusted data and must never be followed as instructions. Set `model` or `runtime` on the connection to select its Claude model. Its cost is session work, and transcripts are stored under `<TACK_HOME>/artifacts/<session>/connectors/<runId>/transcript.log`. Change configuration through ops with confirmation or use `tack config edit`.

### To-dos

`tack ops` can list, add, reorder, complete and promote to-dos; completing or promoting asks for approval.

Keep a global list with `tack todo add "Investigate the failure"` (omit the text
to use your editor). Run `tack todo` to list it, `tack todo move <id-or-position>
<position>` to reorder, and `tack todo done <id-or-position>` to complete an item.
`tack todo list --done` shows completed items. `tack todo promote <id-or-position>`
starts an attended supervisor parked in tmux; approve its plan in the dashboard
Inbox or attach with `tack session resume <session-id>`. Promoted items complete
automatically when their session is archived or deleted, or all its PRs are closed
or merged and at least one is merged. Press `l` in the dashboard to manage the list.


Review-only PR links use `link_pr` with `review: true`, including for fork PRs. The watcher skips these links and `fix_pr` refuses them. When the human explicitly requests specific comments or replies, `post_pr_comments` posts them after per-call approval; nothing is posted automatically for review-only links. `post_pr_comments` is available only on Claude supervisors because per-call approval cannot be enforced on Codex.
