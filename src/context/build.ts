import { writeContextFile } from "../artifacts/store";
import type { TlsTrustBlock } from "../config/tls-trust";
import type { ClaudeReadDeny } from "../config/claude-policy";
import type { AgentSandbox, RuntimeKind } from "../config/schema";
import { CREDENTIAL_DENY } from "../runtimes/grok";
import { userGuidanceSection } from "./user-guidance";

export interface AgentContextParts {
  sessionId: string;
  agentId: string;
  projectName: string;
  bootConfigured?: boolean;
  sandbox?: AgentSandbox;
  gitPaths?: { readPaths: string[]; writePaths: string[] };
  /** agentSandbox globs that matched nothing at launch and were dropped. */
  unmatchedSandboxPatterns?: string[];
  /** agentSandbox globs that matched too many paths at launch and were not granted. */
  tooBroadSandboxPatterns?: string[];
  /** Claude Code Read deny rules from settings outside Tack (claude runtime only). */
  claudeReadDenies?: ClaudeReadDeny[];
  tlsTrustBlocked?: TlsTrustBlock[];
  pathUnreadable?: string[];
  nodeToolchain?: { version: string; bin: string };
  runtime?: RuntimeKind;
  /** Defaults to `process.platform`; grok's network posture depends on it. */
  platform?: NodeJS.Platform;
  /** The current shared contract body, if the supervisor has authored one. */
  sharedContext?: string;
  /** Specialized agents have different tools and finishing rules. */
  review?: boolean;
  prFix?: boolean;
  persona?: { name: string; description: string };
  reviewedPr?: { number: number | null; url: string; headBranch: string; base: string };
  reviewedAgent?: { id: string; branch: string; base: string };
}

/**
 * Materializes the single context file handed to an agent BY PATH. This is
 * Tack-owned guidance layered on top of — never replacing — the repo's own
 * CLAUDE.md/AGENTS.md. It frames the agent's role, surfaces the shared contract,
 * documents the coordination tools, and tells the agent how to finish (commit its
 * work; the supervisor, not the agent, opens PRs).
 *
 * A fixer agent (spawned by the PR watcher) gets a variant: it is working on an
 * EXISTING pull request, so it must also report a decision + reply per review or CI item
 * via `report_pr_feedback`, and — like every agent — never pushes or talks to GitHub
 * itself; the watcher pushes its commits and posts the replies.
 */
export function buildAgentContext(parts: AgentContextParts, guidancePath?: string): string {
  const sections: string[] = [];
  const review = !!parts.review;
  const prFix = !parts.review && !!parts.prFix;

  sections.push(
    [
      "# Tack agent",
      "",
      "You are an autonomous coding agent coordinated by a Tack supervisor. You are",
      "running in a git worktree that is yours alone while you run; work only within it. Follow",
      "the repository's own conventions (its CLAUDE.md / AGENTS.md) as the source of truth",
      "for how to write code here.",
      ...(!prFix
        ? [
            "",
            "Other agents use this directory after you: stay on the checked-out branch and delete your scratch",
            "files, because anything left uncommitted is committed to your branch when your run ends.",
          ]
        : []),
      ...(prFix
        ? [
            "",
            "You are a fixer agent: your worktree is checked out at the current head of an",
            "open pull request, and your task is to address its review feedback, failing CI checks and/or merge",
            "conflict. Your commits are pushed onto that PR by Tack once you finish.",
          ]
        : []),
      "",
      "Never use a browser (Claude in Chrome) to read GitHub PRs, review comments, CI or any other site. The PR feedback you need is in your prompt; if something is missing, say so in your result instead of fetching it.",
    ].join("\n"),
  );

  if (review) {
    sections.push([
      `You are a reviewer playing persona \`${parts.persona?.name}\`.`,
      "You may read, run tests and experiment in your worktree.",
      ...(parts.reviewedPr ? [
        `Review PR #${parts.reviewedPr.number} (${parts.reviewedPr.url}), remote branch \`origin/${parts.reviewedPr.headBranch}\`, base \`${parts.reviewedPr.base}\`.`,
        `See the work under review with: git diff ${parts.reviewedPr.base}`,
      ] : [
        `Review agent ${parts.reviewedAgent?.id}, branch \`${parts.reviewedAgent?.branch}\`, base \`${parts.reviewedAgent?.base}\`.`,
        `See the work under review with: git diff ${parts.reviewedAgent?.base}`,
      ]),
      "The shared contract defines the intended behavior.",
    ].join("\n"));
  }
  if ((review || prFix) && parts.persona) sections.push("## Your persona\n\n" + parts.persona.description);

  if (parts.sharedContext && parts.sharedContext.trim()) {
    sections.push(["## Shared contract", "", parts.sharedContext.trim()].join("\n"));
  }

  sections.push(
    [
      "## Coordination",
      "",
      "A `tack` MCP server is available with these tools:",
      "- `read_shared_context` — the cross-agent contract; conform to it.",
      "- `list_agents` — your sibling agents and their status.",
      "- `propose_amendment` — flag a wrong/incomplete contract (use sparingly; the",
      "  supervisor adjudicates). It waits a few minutes and returns the decision and any",
      "  revised contract; with no decision, keep working under the current contract.",
      ...(!review && !prFix ? [
        "- `report_pr` — report { title, body, slug? }: the pull request title (imperative) and markdown description (what changed, why, how it was tested). Call it once before you finish; Tack pushes your branch and opens the PR.",
      ] : []),
      ...(review ? [
        "- `report_review` — report { verdict: 'approve' | 'changes_requested' | 'comment',",
        "  summary: string, findings: [{ severity: 'blocker' | 'major' | 'minor' | 'nit',",
        "  file?: string, line?: number, title: string, detail: string }] }.",
      ] : []),
      ...(prFix
        ? [
            "- `report_pr_description` — report the full updated PR description when it is out of date.",
            "- `report_pr_feedback` — record your decision (`fixed` | `declined` |",
            "  `not_applicable` | `blocked`) and a short plain reply (1-3 sentences) for EVERY review or CI check item",
            "  in your task, by its `sourceId`. Call it once, before you finish. Tack posts",
            "  non-empty replies, except declined and not_applicable CI replies stay in Tack for the supervisor; only fixed CI replies are posted on the PR. Blocked replies require a reason for the supervisor and are never posted; posted replies must never mention environment or tooling problems. Fixed, CI and dependency items need a reply; for declined or not_applicable reviews, leave it empty when the conversation already answers it or no response adds information (including praise, acknowledgements, agreement and replies to others). Never repeat a human answer.",
            "  Items you don't report are treated as declined.",
          ]
        : []),
    ].join("\n"),
  );

  const domains = parts.sandbox?.allowedDomains ?? [];
  const writes = parts.sandbox?.writePaths ?? [];
  const reads = [...new Set([...(parts.sandbox?.readPaths ?? []), ...writes])];
  sections.push([
    "## Sandbox",
    "",
    "Shell commands run in an OS sandbox.",
    ...(parts.nodeToolchain ? [`Node ${parts.nodeToolchain.version} from nvm (\`${parts.nodeToolchain.bin}\`) is first on PATH for your shell and for \`run_task\`.`] : []),
    ...(parts.sandbox?.unsandboxedCommands?.length ? [
      `Run these app tasks (installs and project scripts) (${parts.sandbox.unsandboxedCommands.map((c) => `\`${c}\``).join(", ")}) with the \`tack\` tool \`run_task\`, passing the plain command.`,
      "Don't run them through Bash, where network or TLS fails.",
      "If `run_task` fails, report the exact command and output.",
      "Commands not listed run in your own shell.",
    ] : ["`run_task` has no allowed commands in this project, so run tests, typecheck and lint in your own shell."]),
    ...(parts.runtime === "claude" ? [
      "Bun (`bun run`, `bun test`, `bunx`) can't start in this sandbox (`CouldntReadCurrentDirectory`) unless that exact command is listed above, because the sandbox blocks reading the worktree's parent directories. Do not retry; report which bun commands you couldn't run.",
      ...(parts.pathUnreadable?.length ? [`These PATH directories are unreadable in the sandbox, so tools in them won't run: ${parts.pathUnreadable.join(", ")}. The human can add them (or a parent such as ~/.nvm) to agentSandbox.readPaths.`] : []),
      "Frameworks such as Rails may fail to boot when a Claude Code read deny (e.g. `/**/credentials/**`) matches a file they load. Run listed commands such as `bin/rails generate migration …` and `bin/rails db:migrate` through `run_task`. Never hand-write a migration or schema/structure dump that a listed generator or migrate command would produce. If the command is not listed, report it so the human can add it to `unsandboxedCommands`.",
      "There is no other way out of the sandbox.",
      ...(reads.length ? ["Readable paths are working directories, visible to Read/Grep/Glob and nameable in Bash. Read-only paths reject writes; writePaths also allow writes from the edit tools. Read-only roots containing writePaths keep sandbox allowRead only, without becoming working directories or denying writes to those nested writePaths."] : []),
      ...(parts.tlsTrustBlocked?.length ? [
        "These TLS trust paths are blocked by Claude Code rules:",
        ...parts.tlsTrustBlocked.map((b) => `- ${b.envVar}: ${b.path}, rule ${b.pattern} (${b.source})`),
        `Other sandboxed HTTPS commands (curl, git over HTTPS, scripts) using these paths will fail${parts.sandbox?.unsandboxedCommands?.length ? "; the listed tasks are unaffected" : ""}. Do not retry; report the exact command needed. Never copy or rename the cert, unset the variable, or use insecure or no-verify flags.`,
      ] : []),
    ] : []),
    networkLine(parts.runtime, domains, parts.platform ?? process.platform),
    writes.length ? `Writable outside your worktree: ${writes.join(", ")}.` : "Only your worktree is writable.",
    ...(reads.length
      ? [`Readable outside your worktree: ${reads.join(", ")}. A directory grants its whole subtree, so never ask for a path under one of these.`]
      : []),
    ...(parts.gitPaths?.writePaths.length ? ["The worktree’s git metadata is writable so git add and commit work."] : []),
    ...readDenyLines(parts.runtime, parts.claudeReadDenies ?? []),
    ...(parts.unmatchedSandboxPatterns?.length
      ? [`These agentSandbox patterns matched nothing on disk: ${parts.unmatchedSandboxPatterns.join(", ")}.`]
      : []),
    ...(parts.tooBroadSandboxPatterns?.length
      ? [`These agentSandbox patterns matched too many paths and were not granted: ${parts.tooBroadSandboxPatterns.join(", ")}. Use a directory entry instead, since a directory grants its whole subtree.`]
      : []),
    "An unreachable registry or host (DNS failure, connection refused or timeout to JFrog, rubygems, npm, PyPI, etc.)",
    "or a denied write outside the worktree (gem home, ~/.bundle, caches) is the Tack sandbox, not a VPN or outage.",
    "Do not retry in loops or try to work around the sandbox. Continue work that does not need access.",
    "In your final message, say you were blocked by the Tack agent sandbox and list the exact hosts and paths needed.",
    "The human can allow them via `tack config edit` using `agentSandbox` (`allowedDomains`, `readPaths`, `writePaths`).",
  ].join("\n"));

  if (parts.bootConfigured) sections.push([
    "## Running the app",
    "",
    "Tack boots this project's app for the human's manual testing and for screenshot sessions. You don't.",
    "Don't start the app or its dependencies: no dev servers, app servers, background workers, `docker compose up`, or the project's boot commands. Don't open it in a browser.",
    "If a server for this worktree is already running, Tack started it for the human. Don't stop, restart or call it.",
    "Verify your work with tests, type checks and linters.",
    "If something can only be confirmed in the running app, say what to check in your final message. The supervisor can arrange manual testing or screenshots.",
  ].join("\n"));

  const commitGuidance = [
    "Follow the repo's commit conventions (CLAUDE.md / AGENTS.md and recent `git log`) if any.",
    "Otherwise use an imperative, specific subject (at most 72 characters) describing the",
    "change, with an optional body explaining why. Never mention agent IDs, Tack, the",
    "supervisor, or WIP/finalize in commit messages.",
  ];

  const signingGuidance = [
    "If commit signing fails, never bypass it with `--no-gpg-sign`, `-c commit.gpgsign=false`,",
    "`-c gpg.format=…`, `git config` edits, or `GIT_CONFIG_*` env. Leave changes staged",
    "or uncommitted (an in-progress merge is fine) and say so in your final message.",
    "Tack commits them with your human’s signing setup before pushing.",
  ];

  sections.push(
    review
      ? "## Finishing up\n\nDo not commit, push, or open a PR. Call `report_review` exactly once before finishing."
      : prFix
      ? [
          "## Finishing up",
          "",
          "When you're done, commit ALL of your changes to your worktree branch with clear",
          "messages (a merge commit for a conflict resolution, plus one or more commits for",
          "fixes). Then call `report_pr_feedback` once with a decision and reply for every",
          "item. Call `report_pr_description` if the PR description needs updating.",
          "Do NOT push and do NOT call `gh` or the GitHub API — Tack pushes your",
          "commits to the PR (non-force) and posts your replies. Leave the working tree",
          "clean when possible.",
          "If you can't finish, commit your partial work and say what's left.",
          "Never revert, delete or stash work you've written to leave a clean tree.",
          ...signingGuidance,
          ...commitGuidance,
        ].join("\n")
      : [
          "## Finishing up",
          "",
          "When your task is complete, commit ALL of your changes to your worktree branch",
          "with clear messages (several commits are fine), then call `report_pr` once with the PR title",
          "and description. Do NOT open a pull request and do NOT push — Tack signs, pushes and opens the PR",
          "from your branch when you finish.",
          "Leave the working tree clean when possible.",
          "If you can't finish the task, or a check can't run, keep implementing what you can.",
          "Commit your partial work and say clearly in your final message what's done, what's left and what couldn't be verified.",
          "Never revert, delete or stash work you've written to leave a clean tree.",
          ...signingGuidance,
          ...commitGuidance,
        ].join("\n"),
  );

  const guidance = userGuidanceSection(guidancePath);
  if (guidance) sections.push(guidance);

  return writeContextFile(parts.sessionId, `${parts.agentId}.context.md`, sections.join("\n\n") + "\n");
}

/**
 * Read denies that win over agentSandbox, so the agent doesn't ask for a
 * `readPaths` entry that can't work. Codex has none of its own.
 */
function readDenyLines(runtime: RuntimeKind | undefined, claude: ClaudeReadDeny[]): string[] {
  const unfixable = "A read blocked by one of these can't be fixed with `readPaths`. If one blocks you, name the rule and the path it blocked in your final message, and do not ask for a `readPaths` entry.";
  if (runtime === "claude" && claude.length) {
    return [
      "These Claude Code read deny rules come from Claude Code settings outside Tack and override `agentSandbox`:",
      ...claude.map((d) => `- \`${d.pattern}\` (${d.source})`),
      unfixable,
    ];
  }
  if (runtime === "grok") {
    return [
      "Tack's grok sandbox profile always denies reads of these credential paths, overriding `agentSandbox`:",
      ...CREDENTIAL_DENY.map((p) => `- \`${p}\``),
      unfixable,
    ];
  }
  return [];
}

/**
 * What the agent's shell can reach. Codex can't scope network by host, so any
 * allowed domain opens all of them. Grok's only switch is `restrict_network`, which
 * it enforces on Linux alone, so on macOS a grok agent always has network.
 */
function networkLine(runtime: RuntimeKind | undefined, domains: string[], platform: NodeJS.Platform): string {
  if (runtime === "grok" && platform !== "linux") return "Network access is on for all hosts.";
  if (domains.length === 0) return "There is no network access.";
  if (runtime === "codex" || runtime === "grok") return "Network access is on for all hosts.";
  return `Network access is limited to these hosts: ${domains.join(", ")}.`;
}

export interface ScreenshotSessionContextParts {
  sessionId: string;
  agentId: string;
  projectName: string;
  pr: { number: number | null; url: string; headBranch: string };
  /** The supervisor's description of what to show. */
  prompt: string;
  /** Captions attached by an earlier run on this PR that never published. */
  carriedOver?: string[];
  frontend?: string;
  changedFiles?: string[];
  carriedChecks?: { title: string; status: string }[];
  personaDescription?: string;
}

/**
 * The `--append-system-prompt-file` for an attended screenshot session: the human
 * is present, Claude in Chrome drives their real Chrome, and Tack's `tack` tools
 * boot the app and publish. Kept separate from `buildAgentContext`, which frames an
 * autonomous worktree agent.
 */
export function buildScreenshotSessionContext(parts: ScreenshotSessionContextParts): string {
  const n = parts.pr.number ?? "?";
  const sections = [
    `# Tack frontend verification session\n\nPR #${n} (${parts.pr.url}); head branch: ${parts.pr.headBranch}; project: ${parts.projectName}; frontend: ${parts.frontend ?? parts.projectName}.\nYou are read-only and use Claude in Chrome with the human present.`,
    ...(parts.personaDescription ? [`## Your persona\n\n${parts.personaDescription}`] : []),
    ...(parts.changedFiles ? [`## Changed files\n\n${parts.changedFiles.slice(0, 100).map(f => `- ${f}`).join("\n")}${parts.changedFiles.length > 100 ? `\n+${parts.changedFiles.length - 100} more` : ""}`] : []),
    `## What to verify\n\n${parts.prompt.trim()}`,
    [
      "## Steps", "",
      "1. If the `mcp__claude-in-chrome__*` tools are missing, tell the human to connect Claude in Chrome with `/chrome`, with Chrome open and the extension installed and signed in; stop until connected.",
      "2. Call `boot_app`. The project's declared boot dependencies and resolved frontend boot with it; pass `projects` only for other projects it needs. Use the frontend's returned `url`.",
      "   If a project is not `ready`/`started`, stop and report its `error` and `logTail` verbatim.",
      "3. Call `tabs_context_mcp`, then open a new tab with `tabs_create_mcp` and navigate that tab to the url. Never use the human's existing tabs.",
      "4. Build a short test plan from the changed files and prompt: the happy path plus relevant edge cases, including empty or zero states, validation and boundary inputs, long text, error responses, permission or role differences, navigation and refresh, and loading states. If the request is screenshots-only, skip edge-case testing.",
      "5. Run each check and call `record_check` with its expected and actual result and status.",
      "6. At key states and every failure, capture with the `computer` tool, action `screenshot`, with `save_to_disk: true`, and look at the image. Retake it if it shows a loading state, an error page, a login screen or the wrong view. Call `attach_screenshot` with the absolute path and caption, up to 8.",
      "7. Call `finish_verification` once to publish, then tell the human they can exit (`/exit`).",
    ].join("\n"),
    [
      "## Rules", "",
      "- Only open http(s) pages on localhost, 127.0.0.1 or [::1]. Never use the human's existing tabs, read their other sites, or change browser settings.",
      "- Never type credentials or real member data; rely on the project's boot environment (e.g. `AUTH_MODE=dev`) for sign-in. If the app demands a real login, stop and say so.",
      "- Never run `gh` or call GitHub yourself; `finish_verification` publishes. Nothing is published if the session ends without it.",
      "- If boot or the browser fails, stop and report the exact error verbatim instead of working around it.",
    ].join("\n"),
  ];
  if (parts.carriedOver?.length) sections.push(["## Already attached", "", "These count toward the 8; publish them with `finish_verification`, or attach replacements first:", ...parts.carriedOver.map(c => `- ${c}`)].join("\n"));
  if (parts.carriedChecks?.length) sections.push(["## Carried-over checks", "", "Re-record a check by title to replace it:", ...parts.carriedChecks.map(c => `- ${c.title}: ${c.status}`)].join("\n"));
  return writeContextFile(parts.sessionId, `${parts.agentId}-screenshot`, sections.join("\n\n") + "\n");
}
