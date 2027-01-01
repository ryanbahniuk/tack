/** The config scaffold written by `tack init`. Kept as a template string so the
 * generated file is a clean, user-editable TS module. */
export const STARTER_CONFIG = `// Tack config. \`roles\` pins each function to a model by \`key\`; \`models\` maps a
// model key to its provider/name/version, runtime (claude | codex | grok), and the id
// passed to that CLI. Codex and grok models must carry \`pricing\` (USD per 1M
// tokens) to get a cost, since they report tokens only. grok is for headless use
// (personas and summary) only. Claude reports cost directly and
// ignores pricing.
export default ({
  projects: [
    // { name: "my-app", path: "~/Code/my-app", description: "What this repo is." },
  ],

  // Where \`tack projects add <github-url>\` clones; defaults to ~/.tack/repos/<owner>/<repo>.
  // projectsDir: "~/Code",

  // Background refresh of project default branches.
  baseCache: { enabled: true, intervalSeconds: 120, maxAgeSeconds: 600 },

  models: [
    { key: "opus-5", provider: "anthropic", name: "Opus", version: "5", runtime: "claude", id: "claude-opus-5", effort: "high" },
    { key: "sonnet-5", provider: "anthropic", name: "Sonnet", version: "5", runtime: "claude", id: "claude-sonnet-5" },
    {
      key: "gpt-6.1-sol",
      provider: "openai",
      name: "GPT-6.1 Sol",
      version: "6.1",
      runtime: "codex",
      id: "gpt-6.1-sol",
      effort: "medium",
      // UNVERIFIED placeholder rates — run \`tack models sync\` to fill from models.dev
      pricing: { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.4, cacheWritePer1M: 5 },
    },
  ],

  // Roles accept one key or a non-empty list.
  // Multiple distinct keys mean a uniform random pick per use; supervisor picks
  // persist for the session (including resume), worker picks for the agent.
  // Summary calls pick each time; a single key always uses that model.
  roles: {
    supervisor: "opus-5",
    summary: "sonnet-5",
    // projection: "opus-5", // authors session projections; defaults to supervisor
  },

  // Named destinations for session projections (\`tack projection\`, dashboard S → D).
  // Kinds: claude-artifact, confluence, google-doc, local, mcp. A publish kind
  // gets a built-in unless its kind or name is declared, so none of this is required.
  // Confluence and Google Docs use MCP servers or inherited connections (find names
  // with \`claude mcp list\`) and send the digest-derived page to that tenant only
  // when you explicitly publish. The default is claude-artifact when claude is
  // available, else local.
  // connections: [
  //   { name: "team-wiki", kind: "confluence", spaceKey: "ENG", mcpServers: [{ name: "Atlassian" }] }, // also site, parentId; default: personal space
  //   { name: "drive", kind: "google-doc", folderId: "1AbC…", mcpServers: [{ name: "claude_ai_Google_Drive" }] }, // default: My Drive
  //   { name: "jira", kind: "mcp", mcpServers: [{
  //     name: "Atlassian", command: "uvx",
  //     args: ["--refresh", "--from", "git+ssh://git@github.com/1debit/chime-atlassian-mcp@main", "chime-atlassian-mcp"],
  //     env: { CONFLUENCE_CLOUD_ID: "a40b7113-0103-4597-b693-76b66e0a4614", CONFLUENCE_SITE_URL: "https://chime.atlassian.net" },
  //   }] },
  //   { name: "glean", kind: "mcp", mcpServers: [{ name: "glean", url: "https://chime-prod-be.glean.com/mcp/default" }] },
  //   { name: "drive-tools", kind: "mcp", mcpServers: [{ name: "claude_ai_Google_Drive" }], tools: [{ name: "search", readOnly: true }] },
  // ],
  // projections: { defaultConnection: "team-wiki" },

  personas: [
    { name: "builder", description: "Implement the assigned task.", model: "opus-5", runtime: "claude", permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
    // Omit runtime to mix runtimes; each spawn picks one model: model: ["opus-5", "gpt-6.1-sol"]. Non-claude picks skip the pre-action gate.
    { name: "fixer", description: "Address PR feedback and CI failures.", model: "sonnet-5", runtime: "claude", permissions: { access: "write", canOpenPr: false, network: "sandbox" } },
    // { name: "verifier", description: "Verify UI changes in Chrome.", model: "sonnet-5", runtime: "claude", permissions: {} },
    { name: "monitor", description: "Look for security issues and misalignment.", model: "sonnet-5", runtime: "claude", permissions: {}, background: true },
  ],

  // Pin the CLI runtimes. \`bin\` points at a specific executable (defaults to the
  // runtime name on PATH); \`version\` is checked against \`<bin> --version\` before any
  // run. \`versionPolicy\` decides what a mismatch does: "warn" (default) logs once and
  // continues — so a self-updating CLI like claude never blocks a run; "strict" turns
  // it back into a hard failure for reproducible setups; "off" skips the check.
  // Pin with \`tack runtimes pin <runtime> <version>\`; \`tack runtimes sync\` re-pins to
  // whatever's installed now. \`tack runtimes install\` installs/upgrades an unpinned
  // runtime to its latest release (\`bun add -g\`), fetches a pinned one into
  // ~/.tack/runtimes/ (as \`tack init\` also does), never installs over a \`bin\`, then
  // syncs models; \`tack runtimes doctor\` reports resolution and drift without changing anything.
  runtimes: {
    // claude: { version: "2.1.261" },                                  // advisory pin (warn on drift)
    // codex: { bin: "~/.local/bin/codex", version: "0.147.0", versionPolicy: "strict" },
  },

  readAllowlist: [],

  // Extra MCP servers mounted for the SUPERVISOR only, on top of Tack's own tools.
  // The supervisor inherits none of your global/plugin MCP config, so add a server
  // here when it must read an external source to plan — e.g. a JIRA/Atlassian server
  // so it can open a ticket named in the problem. Copy the block verbatim from the
  // tool's own .mcp.json. Mounted tools are auto-allowed under the read-only posture,
  // so only add servers you're fine with it calling (including any write tools).
  //
  // AUTH: Tack launches these servers as subprocesses that inherit your environment
  // ($HOME, $PATH, …) — it passes no tokens. A server that caches its own credentials
  // in a user-global file therefore authenticates identically no matter who launches
  // it. The Jira example above mirrors Chime's chime-atlassian plugin: the proxy caches
  // OAuth tokens at ~/.cache/chime-atlassian-mcp/atlassian-mcp-tokens.json and
  // auto-refreshes them, so the supervisor rides the SAME cache as your normal Claude
  // session. Seed it once from an interactive client (the plugin, or an interactive
  // tack supervisor, which can answer the OAuth elicitation prompt); headless
  // supervisor runs then reuse the cached refresh token. Requires uvx on PATH (brew
  // install uv).
  //
  // HTTP servers take { name, url, headers? } instead of command/args/env. The
  // runtime CLI owns their OAuth sign-in: run /mcp once in an interactive claude
  // supervisor, or \`codex mcp login <name>\`. Never put tokens in headers.
  // PR watch: every session with open PRs polls them in the background. New review
  // comments (bots included), failing CI or a merge conflict spawn a fix agent that
  // fixes what's warranted — or merges the base branch to resolve the conflict — and
  // then Tack pushes (never force) and replies to each comment explaining what it did.
  // \`maxFixRunsPerDay\` caps automatic (watcher) fix runs per PR per rolling 24h;
  // supervisor fix_pr runs are exempt. All fields optional.
  // Continue eligible PR conversations in their existing worktree.
  // Board pane heights in percent: sessions over hold on the left, inbox over PRs on
  // the right. Set one side of a column and the other gets the rest of 100.
  dashboard: { shellAfterEdit: true, shellInTmux: true, panes: { sessions: 80, hold: 20, inbox: 80, prs: 20 } },
  agentReuse: { enabled: true, maxIdleHours: 24 },

  // Agent hosts use SSH aliases from ~/.ssh/config; no keys or passwords go here.
  // \`tack host add <name>\` adds one and checks it.
  // hosts: [
  //   { name: "devbox", ssh: "devbox", remoteTackHome: "~/.tack", remoteTackBin: "~/.local/bin/tack" },
  // ],
  // The first host runs agents. Optional, also on the first host only: move background duties' outside work
  // there (uses the box's own gh, signing key and logins; see GUARDRAILS "Credentials on the box"):
  //   { name: "devbox", ssh: "devbox", duties: { github: true, monitor: true } },
  // github = every gh call and push; monitor = the monitor's model passes. The laptop keeps the database,
  // watchers and duty timers, and both machines must run the same Tack version.
  // A stdio MCP server in connections[].mcpServers[] can run on a host too (no local fallback):
  //   { name: "atlassian", command: "uvx", args: ["mcp-atlassian"], host: "devbox" }

  prWatch: {
    // enabled: true,          // false = never start a watcher
    // intervalSeconds: 300,   // PR poll cadence for the watcher and tack dashboard (min 60)
    // autoReady: true,        // promote drafts once comments are addressed and CI is green
    // autoPush: true,         // push fix commits to the PR branch
    // reply: true,            // post a reply on each handled comment
    // fixCi: true, // also fix failing CI checks on the PR head
    // maxFixRunsPerDay: 5,
  },

  // When the work is done, the supervisor commits and opens one PR per unit of work
  // in every affected repo without asking (you still review and merge each). Set to
  // false to have it ask first and confirm each PR before it's opened.
  autoOpenPrs: true,
  // PR URLs you paste into a supervisor prompt are adopted into the session
  // automatically (read-only gh; follow-ups go onto that PR). false = leave it to
  // the supervisor's link_pr.
  autoLinkPrs: true,
  // Confluence and Google document URLs you paste into a supervisor prompt are
  // linked to the session as documents (references only; the supervisor fetches
  // them live). false = leave it to the supervisor's link_document.
  autoLinkDocuments: true,
  // Force drafts even if open_pr requests ready; PR watch promotes when ready.
  draftPrs: true,

  // Optional session Jira tracking. In update mode the watcher may transition a
  // ticket to Done and add one comment. The supervisor links tickets a session works on;
  // \`tack dashboard\` refreshes their status read-only through the server named by
  // \`connection\` (a connection with one inline stdio server), and
  // \`siteUrl\` builds the browse links. \`cloudId\` is optional: it falls back to
  // that server's CONFLUENCE_CLOUD_ID env, then to asking the server.
  // jira: { connection: "jira", siteUrl: "https://chime.atlassian.net", watch: { mode: "off", intervalSeconds: 300, comment: true } },
});
`;

