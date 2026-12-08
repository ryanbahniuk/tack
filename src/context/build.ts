import { writeContextFile } from "../artifacts/store";
import type { AgentKind } from "../db";
import type { TlsTrustBlock } from "../config/tls-trust";
import type { ClaudeReadDeny } from "../config/claude-policy";
import type { AgentSandbox, RuntimeKind } from "../config/schema";
import { CREDENTIAL_DENY } from "../runtimes/grok";
import { userGuidanceSection } from "./user-guidance";

export interface AgentContextParts {
  sessionId: string;
  agentId: string;
  projectName: string;
  sandbox?: AgentSandbox;
  gitPaths?: { readPaths: string[]; writePaths: string[] };
  /** agentSandbox globs that matched nothing at launch and were dropped. */
  unmatchedSandboxPatterns?: string[];
  /** agentSandbox globs that matched too many paths at launch and were not granted. */
  tooBroadSandboxPatterns?: string[];
  /** Claude Code Read deny rules from settings outside Tack (claude runtime only). */
  claudeReadDenies?: ClaudeReadDeny[];
  tlsTrustBlocked?: TlsTrustBlock[];
  runtime?: RuntimeKind;
  /** Defaults to `process.platform`; grok's network posture depends on it. */
  platform?: NodeJS.Platform;
  /** The current shared contract body, if the supervisor has authored one. */
  sharedContext?: string;
  /** Specialized agents have different tools and finishing rules. */
  kind?: AgentKind | null;
  persona?: { name: string; description: string };
  reviewedPr?: { number: number | null; url: string; headBranch: string; base: string };
  reviewedAgent?: { id: string; branch: string; base: string };
  /** The PR a screenshot agent captures. */
  screenshotPr?: { number: number | null; url: string; headBranch: string };
}

/**
 * Materializes the single context file handed to an agent BY PATH. This is
 * Tack-owned guidance layered on top of — never replacing — the repo's own
 * CLAUDE.md/AGENTS.md. It frames the agent's role, surfaces the shared contract,
 * documents the coordination tools, and tells the agent how to finish (commit its
 * work; the supervisor, not the agent, opens PRs).
 *
 * A `pr_fix` agent (spawned by the PR watcher) gets a variant: it is working on an
 * EXISTING pull request, so it must also report a decision + reply per review or CI item
 * via `report_pr_feedback`, and — like every agent — never pushes or talks to GitHub
 * itself; the watcher pushes its commits and posts the replies.
 */
export function buildAgentContext(parts: AgentContextParts, guidancePath?: string): string {
  const sections: string[] = [];
  const review = parts.kind === "review";
  const prFix = parts.kind === "pr_fix";
  const screenshot = parts.kind === "screenshot";

  sections.push(
    [
      "# Tack agent",
      "",
      "You are an autonomous coding agent coordinated by a Tack supervisor. You are",
      "running in an isolated git worktree dedicated to you; work only within it. Follow",
      "the repository's own conventions (its CLAUDE.md / AGENTS.md) as the source of truth",
      "for how to write code here.",
      ...(prFix
        ? [
            "",
            "You are a PR-fix agent: your worktree is checked out at the current head of an",
            "open pull request, and your task is to address its review feedback, failing CI checks and/or merge",
            "conflict. Your commits are pushed onto that PR by Tack once you finish.",
          ]
        : []),
      ...(screenshot
        ? [
            "",
            `You are a screenshot agent for PR #${parts.screenshotPr?.number ?? "?"}${parts.screenshotPr ? ` (${parts.screenshotPr.url})` : ""}: your worktree is`,
            "checked out at the PR's head. Your task is to show what the PR looks like in the running app:",
            "boot it, browse to what your task describes, and attach 1–3 clear screenshots. Tack boots",
            "the app and drives a headless Chrome for you through `tack` MCP tools, outside your",
            "sandbox; you do not run the app, node or a browser yourself.",
          ]
        : []),
    ].join("\n"),
  );

  if (screenshot) {
    sections.push([
      "## How to capture",
      "",
      "1. `boot_app` — boots this PR's app (pass `projects` for other session projects it needs, e.g. an API).",
      "   Use the returned `url`. If a project is not `ready`/`started`, stop and report its `error` and `logTail` verbatim.",
      "2. `browser_navigate` to that url (only localhost, 127.0.0.1 and [::1] are allowed), then `browser_snapshot`",
      "   to read the page and find selectors; use `browser_click`, `browser_type`, `browser_wait_for` and",
      "   `browser_set_viewport` to reach the state to show. `browser_eval` is for setup only.",
      "3. `browser_screenshot` with a short descriptive `name` (a `selector` or `fullPage` when that frames it better).",
      "4. Look at the returned image. Retake it if it shows a loading state, an error page, a login screen or the wrong view.",
      "5. `attach_screenshot` with its `path` and a one-sentence caption of what it shows (at most 5; 1–3 is best).",
      "",
      "Rules:",
      "- Do not edit files, commit or push. Never run `gh` or call GitHub; Tack uploads attached screenshots",
      "  to the PR description after you finish.",
      "- Never enter credentials. Rely on the project's boot environment (e.g. `AUTH_MODE=dev`) for sign-in;",
      "  if the app demands a real login, stop and say so.",
      "- If boot or the browser fails, stop and report the exact error (and log tail) instead of working around it.",
      "- Tack relaunches its headless Chrome itself if it stops; `boot_app` does not restart the browser. After a",
      "  restart, page state is lost: call `browser_navigate` again. If the browser keeps failing, stop and report",
      "  the error verbatim, including the chrome.log path it names.",
      "- If a browser tool says Chrome's enterprise policy disallows DevTools remote debugging, stop immediately",
      "  and report that error verbatim. Don't retry, don't call `boot_app` again, and don't try other browsers or",
      "  workarounds.",
    ].join("\n"));
  }

  if (review) {
    sections.push([
      `You are a reviewer playing persona \`${parts.persona?.name}\`.`,
      "You may read, run tests and experiment in your isolated worktree.",
      ...(parts.reviewedPr ? [
        `Review PR #${parts.reviewedPr.number} (${parts.reviewedPr.url}), remote branch \`origin/${parts.reviewedPr.headBranch}\`, base \`${parts.reviewedPr.base}\`.`,
        `See the work under review with: git diff ${parts.reviewedPr.base}`,
      ] : [
        `Review agent ${parts.reviewedAgent?.id}, branch \`${parts.reviewedAgent?.branch}\`, base \`${parts.reviewedAgent?.base}\`.`,
        `See the work under review with: git diff ${parts.reviewedAgent?.base}`,
      ]),
      "The shared contract defines the intended behavior.",
    ].join("\n"));
    sections.push("## Your persona\n\n" + parts.persona?.description);
  }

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
      "  supervisor adjudicates). Keep working under the current contract meanwhile.",
      ...(review ? [
        "- `report_review` — report { verdict: 'approve' | 'changes_requested' | 'comment',",
        "  summary: string, findings: [{ severity: 'blocker' | 'major' | 'minor' | 'nit',",
        "  file?: string, line?: number, title: string, detail: string }] }.",
      ] : []),
      ...(prFix
        ? [
            "- `report_pr_description` — report the full updated PR description when it is out of date.",
            "- `report_pr_feedback` — record your decision (`fixed` | `declined` |",
            "  `not_applicable`) and a short plain reply (1-3 sentences) for EVERY review or CI check item",
            "  in your task, by its `sourceId`. Call it once, before you finish. Tack posts",
            "  each reply on GitHub for you; items you don't report are treated as declined.",
          ]
        : []),
      ...(screenshot
        ? [
            "- `boot_app`, `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`,",
            "  `browser_wait_for`, `browser_eval`, `browser_set_viewport`, `browser_screenshot` and",
            "  `attach_screenshot` — see How to capture above.",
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
    ...(parts.runtime === "claude" ? [
      ...(parts.sandbox?.unsandboxedCommands?.length ? [`These commands run outside the sandbox: ${parts.sandbox.unsandboxedCommands.map((c) => `\`${c}\``).join(", ")}. Use them for dependency installs and resolution.`] : []),
      "There is no other way out of the sandbox.",
      ...(reads.length ? ["Read/Grep/Glob only see the worktree; read the outside paths with shell commands such as cat, rg, and ls."] : []),
      ...(parts.tlsTrustBlocked?.length ? [
        "These TLS trust paths are blocked by Claude Code rules:",
        ...parts.tlsTrustBlocked.map((b) => `- ${b.envVar}: ${b.path}, rule ${b.pattern} (${b.source})`),
        `Other sandboxed HTTPS commands (curl, git over HTTPS, scripts) using these paths will fail${parts.sandbox?.unsandboxedCommands?.length ? "; the listed installers are unaffected" : ""}. Do not retry; report the exact command needed. Never copy or rename the cert, unset the variable, or use insecure or no-verify flags.`,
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
    screenshot
      ? "## Finishing up\n\nDo not commit, push, or open a PR. Finish with a short summary listing each attached screenshot's caption, or the exact error that stopped you."
      : review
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
          ...signingGuidance,
          ...commitGuidance,
        ].join("\n")
      : [
          "## Finishing up",
          "",
          "When your task is complete, commit ALL of your changes to your worktree branch",
          "with clear messages (several commits are fine). Do NOT open a pull request and do",
          "NOT push — the supervisor reviews every agent's work and opens the PRs itself.",
          "Leave the working tree clean when possible.",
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
