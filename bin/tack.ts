#!/usr/bin/env bun
import "../src/runtimes/restore-gateway-env";
import { isManualWorkspace } from "../src/db";
import { gatewayAuth, preGatewayEnv } from "../src/runtimes/gateway";
import { openUrl } from "../src/cli/open-url";
import { projectionPublishedDecision } from "../src/supervisor/projection-hook";
import { parseAwaitingDetail, turnErrorMessage } from "../src/session/inbox";
import { launchOps, recoverOpsCost } from "../src/ops/launch";
import { runOpsServer } from "../src/mcp/ops-server";
import { bootSession, unbootSession, bootStatus, bootedFrontends, listSessionServers, restartServers } from "../src/boot";
import { restoreDisplaced } from "../src/screenshot/boot";
import { screenshotUrlGuardDecision } from "../src/screenshot/url";
import { attachScreenshotSession, runScreenshotSession } from "../src/screenshot/session";
import { startScreenshot, stopScreenshot } from "../src/session/screenshot";
import { bootLogPath } from "../src/boot/exec";
import { decodePreflight } from "../src/agent/preflight";
import { followAgent } from "../src/cli/follow";
import { startRemoteReview } from "../src/session/review";
import { setPrFix } from "../src/session/pr-fix";
import { parseSupervisorCommand } from "../src/supervisor/command-prompt";
import { writeGuardDecision } from "../src/supervisor/write-guard";
import { gateCheck } from "../src/gate/check";
import { defineCommand, runMain } from "citty";
import pc from "picocolors";
import { createInterface } from "node:readline/promises";
import { tackBugSeed, writeTackBugReport, resolveTackBugSource, readOpsReportState, tackOpsBugSeed, writeOpsBugReport } from "../src/session/bug-report";
import { existsSync, readdirSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { CONFIG_PATH, SERVE_LOG, collapseHome, expandHome } from "../src/paths";
import { ensureConfigExists, ensureStarterConfig } from "../src/config/ensure";
import { ConfigError, loadConfig, modelForRole, modelForPersona, resolvePersona, resolveModel, roleModelKeys } from "../src/config/load";
import { formatConfigFile } from "../src/config/format";
import { currentConfigVersion } from "../src/process/version";
import {
  addModelsToConfig,
  addProjectsToConfig,
  pinRuntimeInConfig,
  removeModelsFromConfig,
  removeProjectFromConfig,
  setModelsPricingInConfig,
  setRoleInConfig,
  addHostToConfig,
  updateProjectInConfig,
} from "../src/config/edit";
import {
  approveSessionPlan,
  createTodo,
  listTodos,
  moveTodo,
  completeTodo,
  createSession,
  getSession,
  getAgent,
  listAgents,
  listPendingAmendments,
  listSessionJiraTickets,
  listSessionDocuments,
  listConnectorRuns,
  listSessionPrs,
  listSessions,
  listSharedContext,
  sessionTotalCost,
  clearSessionAwaitingInputFor,
  setSessionAwaitingInput,
  setSessionAwaitingInputIfFree,
  setSupervisorTurnStartedAt,
  markSessionFirstPrompt,
  getPrimaryLock,
  releasePrimaryLock,
} from "../src/db";
import { resolveTodoRef, reconcileTodos, promoteTodo } from "../src/todo/todos";
import { todoSessionStatus } from "../src/todo/status";
import { endsWithQuestion, finalAssistantText } from "../src/cli/question";
import { readArtifact } from "../src/artifacts/store";
import { sessionAgentsRunning, sessionLive, sessionNeedsInput, sessionUnread } from "../src/cli/liveness";
import { executeAgent } from "../src/agent/execute";
import { runAgentToCompletion, spawnSupervisorRunner } from "../src/agent/detached";
import { checkModelOffered } from "../src/runtimes/availability";
import {
  superviseInteractive,
  attachSupervisor,
  createSupervisorSession,
  writeSupervisorPrompt,
  runSupervisorToCompletion,
  recoverAttachedSessionCost,
} from "../src/supervisor/supervise";
import { describeRestart, parkRestartedSupervisor, restartAllSessions, restartSession } from "../src/session/restart";
import { RESTART_MESSAGE, isSessionStale, refreshBlockedReason, refreshSession } from "../src/session/refresh";
import { editWorkspaceCandidates, resolveEditTarget, resolvePrimaryEditChoice, worktreeEditSummary } from "../src/session/edit";
import { primaryWorktreePath } from "../src/worktree/worktree";
import { createManualWorkspace, describeWorkspaceRisk, discardManualWorkspace, openManualPrimary, resolveManualProject } from "../src/session/manual";
import { resolveShellTarget, runWorkspaceShell, shellExitNotice, workspaceLabel } from "../src/session/shell";
import { isApprovePrompt } from "../src/supervisor/approve-prompt";
import { PERMISSION_REASON, clearPermissionPrompt, markPermissionPrompt } from "../src/supervisor/permission-prompt";
import { checkDocumentInput, documentLabel, documentLocation, linkSessionDocument, promptDocumentsNote, runSessionDocs } from "../src/session/documents";
import { repeatedStringArg } from "../src/cli/args";
import { AUTO_LINK_BUDGET_MS, autoLinkNote, autoLinkPromptPrs, autoLinkablePrompt, extractPrUrls } from "../src/session/auto-link-prs";
import { summarizeProject } from "../src/projects/summarize";
import { cloneDestination, materializeRepo, parseGitHubRepo, type GitHubRepoRef } from "../src/projects/clone";
import {
  archiveSession,
  closeSessionPrs,
  holdSession,
  unholdSession,
  deleteSession,
  discardEmptySessionOnDetach,
  stopSession,
  unarchiveSession,
} from "../src/session/lifecycle";
import { createProjection, editProjection, linkProjection, listProjections, publishProjection, refreshProjection, requireProjection, unlinkProjection, type ProjectionResult } from "../src/projection";
import { planSessionReadme, readmeArgsConflict, SESSION_README_DEPRECATION } from "../src/projection/legacy";
import { executeProjectionRun } from "../src/projection/runner";
import { hasHandEdits } from "../src/projection/content";
import { connectionsOf, defaultConnection, PUBLISHER_KINDS } from "../src/publish";
import { generateInboxSummary, spawnInboxSummarizer } from "../src/session/inbox-summary";
import { generateSessionTitle, spawnSessionTitler, titleFromFirstPrompt } from "../src/session/title";
import { RolesSchema } from "../src/config/schema";
import type { HostConfig, Model, Project, Roles } from "../src/config/schema";
import { runDashboard, runDashboardView } from "../src/cli/dashboard";
import { adoptDashboardClient } from "../src/dashboard/attached-env";
import { formatPruneReport, pruneProjects } from "../src/worktree/prune";
import { startSpinner } from "../src/cli/spinner";
import { renderStreamEvent, type Pending } from "../src/cli/render";
import { captureViaEditor, openInEditor, openWorktreeInEditor } from "../src/util/editor";
import { runCoordinationServer } from "../src/mcp/coordination-server";
import { RemoteMirror } from "../src/remote/mirror";
import { attachRemote } from "../src/remote/attach";
import { randomUUID } from "node:crypto";
import { runRemoteServer } from "../src/remote/mcp-server";
import { projectSources } from "../src/remote/project-sources";
import { preflightHost } from "../src/remote/preflight";
import { serveCommand } from "../src/serve";
import { reloadServe, serveStatus, stopServe } from "../src/serve/daemon";
import { TACK_VERSION } from "../src/remote/protocol";
import { runSupervisorServer } from "../src/mcp/supervisor-server";
import { closeJiraClient } from "../src/projects/jira";
import { runJiraWatcher, jiraWatchPass } from "../src/jirawatch/watch";
import { runMonitor } from "../src/monitor/runner";
import { runPrWatcher, triggerPrWatch } from "../src/prwatch/watch";
import {
  ensureRuntimeInstalled,
  installPlanFor,
  isVerifyOnlyRuntime,
  installRuntime,
  fetchPricingCatalog,
  pricingForModel,
  resolveRuntime,
  runtimeAuth,
  DEFAULT_VERSION_POLICY,
  MODEL_CATALOG,
  pricingFillTargets,
  repairStaleClaudePricing,
  MODELS_DEV_URL,
  replacementFor,
  selectRuntime,
  syncRuntimePins,
  type EnsureResult,
} from "../src/runtimes";
import { fetchAndCachePricing } from "../src/runtimes/routed-pricing";
import type { Pricing } from "../src/config/schema";
import { costReport } from "../src/ops/cost";
import { renderCostReport } from "../src/cli/cost";
import { RuntimeKind as RuntimeKindSchema, type RuntimeKind, type TackConfig } from "../src/config/schema";

const usd = (n: number) => pc.green(`$${n.toFixed(4)}`);

const RUNTIME_KINDS: RuntimeKind[] = [...RuntimeKindSchema.options];

/** `ensureConfigExists` + `loadConfig`, the opening move of most commands. */
async function requireConfig(): Promise<TackConfig> {
  ensureConfigExists();
  return loadConfig();
}

/** Validates a runtime name from the CLI, exiting with a clear error if unknown. */
function asRuntimeKind(name: string): RuntimeKind {
  if ((RUNTIME_KINDS as string[]).includes(name)) return name as RuntimeKind;
  console.error(pc.red(`Unknown runtime "${name}". Known: ${RUNTIME_KINDS.join(", ")}.`));
  process.exit(1);
}

/** Ensures the given runtimes are available, installing pinned versions
 * transparently. With `latest`, unpinned runtimes are also installed/upgraded to
 * their latest release (`tack runtimes install`); without it they're only
 * reported (`tack init`). Prints a status line per runtime and returns the
 * results. Defaults to all runtimes. */
function ensureRuntimes(
  config: TackConfig,
  kinds: RuntimeKind[] = RUNTIME_KINDS,
  opts: { latest?: boolean } = {},
): EnsureResult[] {
  const results: EnsureResult[] = [];
  for (const kind of kinds) {
    const plan = installPlanFor(config.runtimes[kind]);
    const pin = config.runtimes[kind]?.version;
    if (plan === "pinned" && pin && !isPresentAtManagedOrPath(config, kind, pin)) {
      console.log(pc.dim(`Installing ${kind} ${pin}…`));
    } else if (plan === "latest" && opts.latest && !isVerifyOnlyRuntime(kind)) {
      console.log(pc.dim(`Installing latest ${kind} (bun add -g)…`));
    }
    const res = opts.latest ? installRuntime(config, kind) : ensureRuntimeInstalled(config, kind);
    printEnsure(res);
    results.push(res);
  }
  return results;
}

/** True if any ensure result is a hard failure (a failed install or a `bin` that
 * doesn't satisfy its pin). */
const ensureFailed = (results: EnsureResult[]) =>
  results.some((r) => r.action === "failed" || r.action === "mismatch");

/** Cheap pre-check so we only print "Installing…" when an install will actually run. */
function isPresentAtManagedOrPath(config: TackConfig, kind: RuntimeKind, pin: string): boolean {
  try {
    return resolveRuntime(config, kind).version.includes(pin);
  } catch {
    return false;
  }
}

function printEnsure(res: EnsureResult): void {
  console.log(ensureLine(res));
  if (res.warning) console.log(pc.yellow(`${" ".padEnd(7)} ! ${res.warning}`));
}

function ensureLine(res: EnsureResult): string {
  const label = pc.cyan(res.kind.padEnd(7));
  // A latest-install carries its before/after label (`upgraded A → B`) in `message`.
  const found = `${pc.bold(res.bin ?? "")} ${pc.dim(res.version ?? "")}${res.message ? `  ${pc.dim(res.message)}` : ""}`;
  switch (res.action) {
    case "present":
      return `${label} ${pc.green("ready")}    ${found}`;
    case "installed":
      return `${label} ${pc.green("installed")} ${found}`;
    case "upgraded":
      return `${label} ${pc.green("upgraded")}  ${found}`;
    case "unpinned-missing":
      return isVerifyOnlyRuntime(res.kind)
        ? `${label} ${pc.yellow("not found")} — ${res.message ?? `install ${res.kind} yourself`}`
        : `${label} ${pc.yellow("not found")} — run \`tack runtimes install ${res.kind}\` to install the latest`;
    case "mismatch":
      return `${label} ${pc.red("mismatch")} ${res.bin} ${pc.dim(res.version ?? "")} (${res.message})`;
    case "failed":
      return `${label} ${pc.red("failed")}   ${res.message ?? ""}`;
  }
}

const init = defineCommand({
  meta: { name: "init", description: "Scaffold config and ensure the pinned runtimes are installed" },
  async run() {
    if (ensureStarterConfig()) console.log(`Wrote starter config to ${pc.cyan(CONFIG_PATH)}`);
    else console.log(pc.yellow(`Config already exists at ${CONFIG_PATH}`));
    const config = await loadConfig();
    console.log(pc.bold("\nRuntimes"));
    // Pinned-only here: init never fetches "latest" behind the user's back — that's
    // what `tack runtimes install` is for, so point at it when something's missing.
    const results = ensureRuntimes(config);

    // If we're inside a git repo, register it as a project so running `tack init`
    // in a repo is all it takes to start working on it.
    const root = gitRootOf(process.cwd());
    if (root) {
      console.log(pc.bold("\nProject"));
      await addProjects(config, [root]);
    }

    // Always end on the explicit next step: setup is `tack init` → `tack runtimes
    // install` → log in. Target only the missing runtimes when that's a subset.
    const installable = RUNTIME_KINDS.filter((k) => !isVerifyOnlyRuntime(k));
    const missing = results.filter((r) => r.action === "unpinned-missing" && !isVerifyOnlyRuntime(r.kind)).map((r) => r.kind);
    const target = missing.length > 0 && missing.length < installable.length ? ` ${missing.join(" ")}` : "";
    const what = missing.length > 0 ? missing.join(" + ") : installable.join(" + ");
    console.log(pc.dim(`\nNext: run \`tack runtimes install${target}\` to install the latest ${what} and sync models.`));
  },
});

const runtimeInstall = defineCommand({
  meta: {
    name: "install",
    description:
      "Install the runtimes (default: all) — latest release unless pinned, pins into ~/.tack/runtimes; grok is verify-only — then sync models",
  },
  args: {
    runtime: { type: "positional", required: false, description: "Runtime to install (claude | codex | grok); defaults to all. grok is only verified, never installed" },
    all: { type: "boolean", description: "Install every runtime (the default; kept for back-compat)" },
    models: { type: "boolean", default: true, description: "Sync models afterwards (--no-models to skip)" },
  },
  async run({ args }) {
    // Requires a config and never scaffolds one: the first-run path is
    // `tack init` → `tack runtimes install` → log in.
    const config = await requireConfig();
    const kinds = args.runtime && !args.all ? [asRuntimeKind(String(args.runtime))] : RUNTIME_KINDS;

    console.log(pc.bold("Runtimes"));
    const results = ensureRuntimes(config, kinds, { latest: true });
    const failed = ensureFailed(results);

    // Models reflect whatever login each CLI has right now; a runtime with no stored
    // credentials still syncs (catalog / whatever it offers), but the user is told to
    // re-sync after logging in.
    const unauthed = kinds.filter((k) => runtimeAuth(k).state === "unknown");
    if (args.models) {
      console.log(pc.bold("\nModels"));
      await syncModels({ allPricing: false });
    }

    if (unauthed.length > 0) {
      const login: Record<RuntimeKind, string> = {
        claude: "`claude`, then `/login` (exit when done)",
        codex: "`codex login`",
        grok: "`grok login` (or set XAI_API_KEY)",
      };
      console.log(pc.bold("\nNext steps"));
      for (const k of unauthed) console.log(`  Log in to ${pc.cyan(k)}: ${login[k]}`);
      console.log(`  Then run ${pc.bold("`tack models sync`")} so models match the login.`);
    }
    if (failed) process.exit(1);
  },
});

const runtimePin = defineCommand({
  meta: { name: "pin", description: "Pin a runtime to a version in the config file" },
  args: {
    runtime: { type: "positional", required: true, description: "Runtime to pin (claude | codex | grok)" },
    version: { type: "positional", required: true, description: "Version to pin" },
  },
  async run({ args }) {
    ensureConfigExists();
    const kind = asRuntimeKind(String(args.runtime));
    const version = String(args.version);
    await pinRuntimeInConfig(CONFIG_PATH, kind, version);
    console.log(`Pinned ${pc.cyan(kind)} to ${pc.bold(version)} in ${pc.dim(CONFIG_PATH)}`);
    console.log(pc.dim(isVerifyOnlyRuntime(kind) ? `Tack doesn't install ${kind}: update it yourself, then run \`tack runtimes doctor\`.` : `Run \`tack runtimes install ${kind}\` to fetch it.`));
  },
});

const runtimeSync = defineCommand({
  meta: {
    name: "sync",
    description: "Re-pin runtimes to the versions currently installed (adopt drift)",
  },
  args: {
    runtime: { type: "positional", required: false, description: "Runtime to sync (defaults to all)" },
  },
  async run({ args }) {
    const config = await requireConfig();
    const kinds = args.runtime ? [asRuntimeKind(String(args.runtime))] : RUNTIME_KINDS;

    const { results, changed } = await syncRuntimePins(config, CONFIG_PATH, kinds);
    for (const result of results) {
      const { kind } = result;
      if (result.status === "unpinned") {
        console.log(`${pc.cyan(kind.padEnd(7))} ${pc.dim("unpinned — nothing to sync")}`);
      } else if (result.status === "unavailable") {
        console.log(`${pc.cyan(kind.padEnd(7))} ${pc.red("unavailable")}  ${pc.dim(result.error)}`);
      } else {
        const label = result.status === "pinned" ? pc.green(`pinned → ${result.version}`) : pc.dim(`already ${result.version}`);
        console.log(`${pc.cyan(kind.padEnd(7))} ${label}`);
      }
    }
    if (changed) console.log(pc.dim(`\nUpdated ${CONFIG_PATH}`));
  },
});

/** `pin X (policy)` / `unpinned`, the shared pin descriptor for list & doctor. */
function pinLabelFor(config: TackConfig, kind: RuntimeKind): string {
  const pin = config.runtimes[kind]?.version;
  if (!pin) return pc.dim("unpinned");
  const policy = config.runtimes[kind]?.versionPolicy ?? DEFAULT_VERSION_POLICY;
  return pc.dim(`pin ${pin} (${policy})`);
}

const runtimeList = defineCommand({
  meta: { name: "list", description: "List all runtimes and their status" },
  async run() {
    const config = await loadConfig();
    for (const kind of RUNTIME_KINDS) {
      const pinLabel = pinLabelFor(config, kind);
      try {
        const r = resolveRuntime(config, kind);
        // A pin can be present-but-unsatisfied now that drift is advisory (warn/off);
        // call that out distinctly from a clean "ready".
        const status = r.satisfied ? pc.green("ready")  : pc.yellow("drifted");
        console.log(`${pc.cyan(kind.padEnd(7))} ${status}   ${pinLabel}  ${pc.bold(r.bin)} ${pc.dim(r.version)}`);
      } catch (err) {
        const status = config.runtimes[kind]?.version ? pc.red("unavailable") : pc.yellow("not found");
        console.log(`${pc.cyan(kind.padEnd(7))} ${status}  ${pinLabel}  ${pc.dim((err as Error).message)}`);
      }
    }
  },
});

const doctor = defineCommand({
  meta: { name: "doctor", description: "Resolve runtime binaries and verify version pins" },
  async run() {
    const config = await loadConfig();
    for (const kind of RUNTIME_KINDS) {
      const pin = config.runtimes[kind]?.version;
      try {
        const r = resolveRuntime(config, kind);
        const ok = !pin
          ? pc.dim("unpinned")
          : r.satisfied
            ? pc.green(`pinned ${pin} ✓`)
            : pc.yellow(`drifted from ${pin} (policy: ${r.policy}) — \`tack runtimes sync\` to adopt ${r.version}`);
        console.log(`${pc.cyan(kind.padEnd(7))} ${pc.bold(r.bin)}  ${pc.dim(r.version)}  ${ok}`);
        // Resolving only proves the binary runs at the pinned version — not that it's
        // logged in. A quick credential-presence check turns a confusing mid-run auth
        // failure into an up-front nudge.
        const auth = runtimeAuth(kind);
        const authLabel =
          auth.state === "signed-in" ? pc.green(`✓ ${auth.detail}`) : pc.yellow(`? ${auth.detail}`);
        console.log(`${" ".padEnd(7)} ${pc.dim("auth")}  ${authLabel}`);
      } catch (err) {
        console.log(`${pc.cyan(kind.padEnd(7))} ${pc.red((err as Error).message)}`);
      }
    }

    if (config.gateways?.openrouter || config.models.some(m => m.gateway === "openrouter")) console.log(`openrouter auth  ${gatewayAuth()}`);

    // Role pins vs. what each login actually offers. A connected binary at the right
    // version can still reject a pinned model (a ChatGPT codex login doesn't offer
    // `gpt-5.6-sol`), and every agent on that role would then die with
    // `model_not_found`. Read-only: report, and point at `tack models sync` to fix.
    // Runtimes that can't list models (or a lookup that fails) are skipped silently.
    for (const role of ROLE_KEYS) {
      for (const key of roleModelKeys(config, role)) {
        const model = resolveModel(config, key);
        const r = checkModelOffered(config, model, { role });
        if (r.ok === false) console.log(pc.yellow(`! ${r.message}`));
      }
    }
  },
});

const sessionFollow = defineCommand({
  meta: { name: "follow", description: "Follow an agent's live transcript" },
  args: { agentId: { type: "positional", description: "Agent id", required: true } },
  async run({ args }) { await followAgent(args.agentId); },
});

// `default: "list"` makes bare `tack runtimes` run the list subcommand without
// double-printing (see the note on `projects`). `alias: "runtime"` accepts the
// singular spelling.
const runtimes = defineCommand({
  meta: { name: "runtimes", alias: "runtime", description: "Manage runtime CLIs: install (latest, or pinned) + sync models, list, doctor, pin, sync" },
  subCommands: { list: runtimeList, doctor, install: runtimeInstall, pin: runtimePin, sync: runtimeSync },
  default: "list",
});

/** Immediate subdirectories of `dir` that are git repositories. */
function gitReposIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, ".git")))
    .map((e) => join(dir, e.name))
    .sort();
}

/** The git repository root containing `dir`, or null if `dir` is not in a repo.
 * Uses `git rev-parse` so it works from a subdirectory and with worktrees. */
function gitRootOf(dir: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** Summarizes each candidate repo and adds the not-yet-configured ones to the
 * config, skipping anything already present (by name or path). Prints per-repo
 * progress with a spinner and a final summary; returns the projects added. */
async function addProjects(config: TackConfig, candidates: (string | { path: string; repo?: string })[]): Promise<Project[]> {
  const knownNames = new Set(config.projects.map((p) => p.name));
  const knownPaths = new Set(config.projects.map((p) => p.path));
  const entries: Project[] = [];
  for (const candidate of candidates) {
    const { path, repo } = typeof candidate === "string" ? { path: candidate, repo: undefined } : candidate;
    const name = basename(path);
    if (knownNames.has(name) || knownPaths.has(path) || knownPaths.has(collapseHome(path))) {
      console.log(pc.dim(`skipped ${name}: already configured`));
      continue;
    }
    if (!existsSync(path)) {
      console.log(pc.dim(`skipped ${name}: ${path} does not exist`));
      continue;
    }
    const spin = startSpinner(`Scoping ${name}`);
    try {
      const { description, metadata } = await summarizeProject(config, path);
      spin.succeed("done");
      console.log(`  ${description}`);
      console.log(pc.dim(`  ${metadata.language} · ${metadata.frameworks.join(", ")}`));
      entries.push({ name, path: collapseHome(path), ...(repo ? { repo } : {}), description, metadata });
      knownNames.add(name);
    } catch (err) {
      spin.fail("failed");
      console.log(pc.dim(`  ${(err as Error).message}`));
    }
  }

  if (entries.length === 0) {
    console.log(pc.dim("No projects added."));
    return [];
  }
  const added = await addProjectsToConfig(CONFIG_PATH, entries);
  console.log(`\nAdded ${pc.bold(String(added.length))} project(s) to ${pc.dim(CONFIG_PATH)}:`);
  for (const p of added) console.log(`  ${pc.bold(p.name)}  ${pc.dim(p.path)}`);
  return added;
}

/** If the current directory is inside a git repo that isn't configured yet,
 * summarize and register it, then return a config reflecting the addition — so
 * `tack session create`/`tack agent` work in a fresh repo without a separate `projects add`.
 * Already-configured repos (and non-repo directories) return the config as-is
 * with no output. */
async function ensureCwdProject(config: TackConfig): Promise<TackConfig> {
  const root = gitRootOf(process.cwd());
  if (!root) return config;
  const configured = config.projects.some(
    (p) => p.name === basename(root) || p.path === root || p.path === collapseHome(root),
  );
  if (configured) return config;
  console.log(pc.bold("Project"));
  const added = await addProjects(config, [root]);
  if (added.length === 0) return config;
  // Reload so the caller sees the freshly written project.
  return await loadConfig();
}

async function addProjectFromGitHub(config: TackConfig, input: string, ref: GitHubRepoRef): Promise<void> {
  const dest = cloneDestination(ref, config.projectsDir);
  if (config.projects.some((p) => p.name === ref.repo || p.path === dest)) {
    console.log(pc.dim(`skipped ${ref.repo}: already configured`));
    return;
  }
  const spin = startSpinner(`Cloning ${ref.owner}/${ref.repo}`);
  const result = materializeRepo(input, ref, dest);
  if (result.status === "skipped") {
    spin.fail("skipped");
    console.log(pc.dim(`  ${result.reason}`));
    return;
  }
  spin.succeed(result.status === "reused" ? `reusing ${collapseHome(dest)}` : `cloned to ${collapseHome(dest)}`);
  const added = await addProjects(config, [{ path: dest, repo: ref.canonicalUrl }]);
  if (added.length === 0) console.log(pc.dim(`The clone stays at ${collapseHome(dest)}; re-run to reuse it.`));
}

const projectsAdd = defineCommand({
  meta: { name: "add", description: "Add a project by path or GitHub URL (cloned locally), auto-describing it with a summary model" },
  args: {
    path: { type: "positional", required: false, description: "Path or GitHub URL of the repo to add" },
    all: { type: "boolean", description: "Add every git repo in the current directory" },
  },
  async run({ args }) {
    const config = await requireConfig();
    const ref = args.path ? parseGitHubRepo(String(args.path)) : null;
    if (ref && args.all) {
      console.error(pc.red("--all can't be combined with a GitHub URL."));
      return process.exit(1);
    }
    if (ref) return addProjectFromGitHub(config, String(args.path), ref);

    // Resolve the candidate repo paths: every git repo under the current directory
    // with `--all`, otherwise the single path the user named.
    let candidates: string[];
    if (args.all) {
      candidates = gitReposIn(process.cwd());
      if (candidates.length === 0) return console.log(pc.dim(`No git repos found in ${process.cwd()}.`));
    } else if (args.path) {
      candidates = [resolve(expandHome(String(args.path)))];
    } else {
      console.error(pc.red("Specify a path to add, or --all to add every git repo here."));
      return process.exit(1);
    }

    await addProjects(config, candidates);
  },
});

const projectsList = defineCommand({
  meta: { name: "list", description: "List configured projects" },
  async run() {
    const config = await loadConfig();
    if (config.projects.length === 0) return console.log(pc.dim("No projects configured."));
    for (const p of config.projects) {
      console.log(`${pc.bold(p.name)}  ${pc.dim(p.path)}`);
      console.log(`  ${p.description}`);
      if (p.metadata) console.log(pc.dim(`  ${p.metadata.language} · ${p.metadata.frameworks.join(", ")}`));
    }
  },
});

const projectsRefresh = defineCommand({
  meta: {
    name: "refresh",
    description: "Re-summarize configured project(s), updating description and metadata in place",
  },
  args: {
    project: { type: "positional", required: false, description: "Project name or path to refresh" },
    all: { type: "boolean", description: "Refresh every configured project" },
  },
  async run({ args }) {
    const config = await requireConfig();
    if (config.projects.length === 0) return console.log(pc.dim("No projects configured."));

    // Resolve which configured projects to refresh: all of them, or the single one
    // the user named (matched by name or home-expanded path).
    let targets: Project[];
    if (args.all) {
      targets = config.projects;
    } else if (args.project) {
      const key = String(args.project);
      const expanded = resolve(expandHome(key));
      const match = config.projects.find((p) => p.name === key || p.path === expanded);
      if (!match) {
        console.error(pc.red(`No configured project matches "${key}" (by name or path).`));
        return process.exit(1);
      }
      targets = [match];
    } else {
      console.error(pc.red("Specify a project name or path to refresh, or --all."));
      return process.exit(1);
    }

    let refreshed = 0;
    for (const project of targets) {
      if (!existsSync(project.path)) {
        console.log(pc.dim(`skipped ${project.name}: ${project.path} does not exist`));
        continue;
      }
      const spin = startSpinner(`Scoping ${project.name}`);
      try {
        const { description, metadata } = await summarizeProject(config, project.path);
        // Preserve name and the config's stored (home-collapsed) path; swap in the
        // freshly generated description + metadata.
        const updated: Project = { name: project.name, path: collapseHome(project.path), description, metadata };
        const previous = await updateProjectInConfig(CONFIG_PATH, updated);
        if (!previous) {
          spin.fail("failed");
          console.log(pc.dim(`  ${project.name} is no longer in the config`));
          continue;
        }
        spin.succeed("done");
        console.log(`  ${description}`);
        console.log(pc.dim(`  ${metadata.language} · ${metadata.frameworks.join(", ")}`));
        refreshed++;
      } catch (err) {
        spin.fail("failed");
        console.log(pc.dim(`  ${(err as Error).message}`));
      }
    }
    console.log(`\nRefreshed ${pc.bold(String(refreshed))} project(s) in ${pc.dim(CONFIG_PATH)}.`);
  },
});

const projectsRemove = defineCommand({
  meta: { name: "remove", description: "Remove a configured project by name or path" },
  args: {
    project: { type: "positional", required: true, description: "Project name or path to remove" },
  },
  async run({ args }) {
    ensureConfigExists();
    const removed = await removeProjectFromConfig(CONFIG_PATH, String(args.project));
    if (!removed) {
      console.error(pc.red(`No configured project matches "${args.project}" (by name or path).`));
      return process.exit(1);
    }
    console.log(`Removed ${pc.bold(removed.name)}  ${pc.dim(removed.path)} from ${pc.dim(CONFIG_PATH)}.`);
  },
});

// `default: "list"` makes bare `tack projects` run the list subcommand. citty
// runs a parent's own `run` even after dispatching to a subcommand, so listing
// here via `run` would double-print on `tack projects list`; a default avoids that.
const projects = defineCommand({
  meta: { name: "projects", alias: "project", description: "List, add, refresh, and remove configured projects" },
  subCommands: { list: projectsList, add: projectsAdd, refresh: projectsRefresh, remove: projectsRemove },
  default: "list",
});

/** The functional roles, in schema order — the set `tack roles set` accepts. */
const ROLE_KEYS = Object.keys(RolesSchema.shape).filter((key) => key !== "readme") as Exclude<keyof Roles, "readme">[];

/** Prints the `Roles` section: each role → its candidate model keys. Shared by
 * `tack models list` and `tack roles list` so the two stay in lockstep. */
function printRoles(roles: TackConfig["roles"]): void {
  console.log(pc.bold("Roles"));
  for (const [role, keys] of Object.entries(roles)) {
    console.log(`  ${role.padEnd(11)} → ${pc.cyan(keys.join(" | "))}${keys.length > 1 ? pc.dim(" (random)") : ""}`);
  }
}

const modelsList = defineCommand({
  meta: { name: "list", description: "List configured models and role pins" },
  async run() {
    const config = await loadConfig();
    console.log(pc.bold("Models"));
    for (const m of config.models) {
      const price = m.pricing ? pc.dim(" (priced)") : m.runtime !== "claude" ? pc.red(" (no pricing!)") : "";
      console.log(`  ${pc.cyan(m.key)}  ${pc.dim(`${m.runtime}:${m.id}`)}${m.effort ? pc.dim(` @${m.effort}`) : ""}${price}`);
    }
    printRoles(config.roles);
  },
});

const rolesList = defineCommand({
  meta: { name: "list", description: "List role pins (which model each role uses)" },
  async run() {
    const config = await loadConfig();
    printRoles(config.roles);
  },
});

const rolesSet = defineCommand({
  meta: { name: "set", description: "Set one or more candidate models for a role in the config file" },
  args: {
    role: { type: "positional", required: true, description: `Role to pin (${ROLE_KEYS.join(" | ")})` },
    model: { type: "positional", required: true, description: "Model key(s) from config, space- or comma-separated" },
  },
  async run({ args }) {
    const role = String(args.role);
    // Citty keeps ALL positional values in `_`, including the named role/model.
    const models = [...new Set(args._.slice(1).flatMap((value) => String(value).split(",")))];
    if (!(ROLE_KEYS as string[]).includes(role)) {
      console.error(pc.red(`Unknown role "${role}".`) + pc.dim(` Known roles: ${ROLE_KEYS.join(", ")}.`));
      process.exit(1);
    }
    const config = await loadConfig();
    for (const model of models) {
      if (!config.models.some((m) => m.key === model)) {
        const keys = config.models.map((m) => m.key).join(", ");
        console.error(pc.red(`Unknown model "${model}".`) + pc.dim(` Configured models: ${keys || "none"}.`));
        process.exit(1);
      }
    }
    const previous = await setRoleInConfig(CONFIG_PATH, role as keyof Roles, models.length === 1 ? models[0]! : models);
    const previousKeys = Array.isArray(previous) ? previous : [previous];
    const label = models.join(" | ");
    if (JSON.stringify(previousKeys) === JSON.stringify(models)) {
      console.log(pc.dim(`${role} already → ${label}`));
    } else {
      console.log(`${role.padEnd(11)} ${pc.dim(previousKeys.join(" | "))} → ${pc.cyan(label)}`);
    }
  },
});

const roles = defineCommand({
  meta: { name: "roles", alias: "role", description: "List role candidates; set one or more models for a role" },
  subCommands: { list: rolesList, set: rolesSet },
  default: "list",
});

/**
 * Fill missing codex/grok pricing (or refresh all with `all`, which also covers
 * non-gateway claude models) and cache rates for gateways. Shared by models sync and runtime install. Fetch failures propagate
 * when models need pricing; a gateway-only cache refresh warns instead.
 */
async function fillModelPricing(config: TackConfig, all: boolean): Promise<void> {
  const targets = pricingFillTargets(config.models, all);
  if (targets.length === 0 && !config.models.some(m => m.gateway)) {
    console.log(
      pc.dim("No codex or grok models need pricing and no gateways are configured. Pass --all to refresh model pricing."),
    );
    return;
  }

  console.log(pc.dim(`Fetching pricing from ${MODELS_DEV_URL} …`));
  let catalog: Awaited<ReturnType<typeof fetchPricingCatalog>>;
  try {
    catalog = await fetchAndCachePricing();
  } catch (err) {
    if (targets.length) throw err;
    console.warn(pc.yellow(`Could not fetch models.dev pricing: ${(err as Error).message}`));
    return;
  }
  console.log(pc.dim("Cached models.dev pricing for gateway runs."));
  if (!targets.length) return;

  const updates = new Map<string, Pricing>();
  const misses: string[] = [];
  for (const m of targets) {
    const p = pricingForModel(m, catalog);
    if (p) updates.set(m.key, p);
    else misses.push(`${m.key} (${m.id})`);
  }

  if (updates.size === 0) {
    console.log(pc.yellow(`No pricing found on models.dev for: ${misses.join(", ")}.`));
    console.log(pc.dim("Set pricing by hand in the config, or check the model id."));
    return;
  }

  const applied = await setModelsPricingInConfig(CONFIG_PATH, updates);
  console.log(`\nUpdated pricing for ${pc.bold(String(applied.length))} model(s) in ${pc.dim(CONFIG_PATH)}:`);
  for (const key of applied) {
    const p = updates.get(key)!;
    const fmt = (n: number | undefined) => (n === undefined ? "–" : String(n));
    console.log(
      `  ${pc.cyan(key)}  ${pc.dim(`in ${fmt(p.inputPer1M)} · out ${fmt(p.outputPer1M)} · cacheR ${fmt(p.cacheReadPer1M)} (USD per 1M)`)}`,
    );
  }
  if (misses.length) console.log(pc.dim(`\nNo match on models.dev for: ${misses.join(", ")} — set those by hand.`));
}

const modelsSync = defineCommand({
  meta: {
    name: "sync",
    // `refresh` is the historical name; keep it working as an alias so muscle memory
    // and scripts don't break, but `sync` is the one we surface — it matches
    // `runtimes sync` and now also folds in the pricing step.
    alias: "refresh",
    description:
      "Reconcile models with what the connected runtime CLIs offer (adding new ones, pruning ones the login can't use and re-pinning their roles), repair stale claude pricing, then fill codex/grok pricing from models.dev",
  },
  args: {
    all: { type: "boolean", description: "Also re-fetch pricing from models.dev for models that already have it, including claude models" },
  },
  async run({ args }) {
    await syncModels({ allPricing: Boolean(args.all) });
  },
});

/**
 * The body of `tack models sync`, shared with `tack runtimes install`: reconcile the
 * configured models with what the connected runtime CLIs offer (add new ones, prune
 * ones the login can't use and re-pin their roles), then fill codex/grok pricing from
 * models.dev. `allPricing` re-fetches pricing for models that already have it,
 * claude models included.
 * A pricing failure is a printed warning, never a throw.
 */
async function syncModels(opts: { allPricing: boolean }): Promise<void> {
  const config = await requireConfig();

  // 1) Gather the models each runtime that resolves to a working binary (honoring
  // any version pin) offers — an unavailable CLI contributes no models. A runtime
  // that can list models for the signed-in account is authoritative: that live
  // list is what "the models the connected CLIs allow" means, borrowing curated
  // catalog fields for ids the catalog knows. Otherwise fall back to the catalog.
  const candidates: Model[] = [];
  const offered = new Map<RuntimeKind, Model[]>();
  for (const kind of RUNTIME_KINDS) {
    let version: string;
    let bin: string;
    try {
      ({ version, bin } = resolveRuntime(config, kind));
    } catch (err) {
      console.log(`${pc.cyan(kind.padEnd(7))} ${pc.yellow("not connected")} ${pc.dim((err as Error).message)}`);
      continue;
    }
    const live = selectRuntime(kind).listModels?.(bin) ?? null;
    if (live) {
      const merged = live.map((m) => MODEL_CATALOG[kind].find((c) => c.id === m.id) ?? m);
      offered.set(kind, merged);
      candidates.push(...merged);
      console.log(
        `${pc.cyan(kind.padEnd(7))} ${pc.green("connected")} ${pc.dim(`${version} · ${merged.length} model(s) offered to this login`)}`,
      );
    } else {
      candidates.push(...MODEL_CATALOG[kind]);
      console.log(`${pc.cyan(kind.padEnd(7))} ${pc.green("connected")} ${pc.dim(`${version} · using Tack's catalog`)}`);
    }
  }

  // Skip candidates whose id is already configured under another key (e.g. a
  // hand-added `gpt-6.1-sol-high`) so sync doesn't duplicate them.
  // Identity is (runtime, id): grok hosts ids that other runtimes also use, so a
  // grok `gpt-5.6-luna` is a different model from codex's. Keys must stay unique,
  // and a key already taken by another model is skipped rather than overwritten.
  const configuredIds = new Set(config.models.map((m) => `${m.runtime}:${m.id}`));
  const newCandidates = candidates.filter((c) => !configuredIds.has(`${c.runtime}:${c.id}`));
  for (const c of newCandidates) {
    const taken = config.models.find((m) => m.key === c.key);
    if (taken) {
      console.log(
        pc.yellow(`! Skipped ${c.runtime}:${c.id}: key ${c.key} is already ${taken.runtime}:${taken.id}.`) +
          pc.dim(" Add it by hand under another key."),
      );
    }
  }
  const added = await addModelsToConfig(CONFIG_PATH, newCandidates);
  if (added.length === 0) {
    console.log(pc.dim("\nNo new models to add — every offered model is already configured."));
  } else {
    console.log(`\nAdded ${pc.bold(String(added.length))} model(s) to ${pc.dim(CONFIG_PATH)}:`);
    for (const m of added) console.log(`  ${pc.cyan(m.key)}  ${pc.dim(`${m.runtime}:${m.id}`)}`);
  }

  // 2) Prune configured models an authoritative runtime no longer offers — the
  // login would reject them at run time (`model_not_found`). Any role pinned to one
  // is re-pinned first (the config must stay loadable between writes) to the best
  // replacement from the same provider; if there is none, the model is kept and
  // the user is told to re-pin by hand rather than leaving the role dangling.
  let current = await requireConfig();
  const stale = current.models.filter(
    (m) => !m.gateway && offered.has(m.runtime) && !offered.get(m.runtime)!.some((o) => o.id === m.id),
  );
  const staleKeys = new Set(stale.map((m) => m.key));
  // Retained stale keys still cannot serve as replacements for other candidates.
  const allStaleKeys = new Set(staleKeys);
  for (const role of ROLE_KEYS) {
    let changed = false;
    const next = roleModelKeys(current, role).map((key) => {
      const pinned = stale.find((m) => m.key === key);
      if (!pinned) return key;
      // Rank the runtime's own offering (best-first) ahead of other configured models.
      const rank = (m: Model) => {
        const i = (offered.get(m.runtime) ?? []).findIndex((o) => o.id === m.id);
        return i < 0 ? Number.MAX_SAFE_INTEGER : i;
      };
      const replacement = replacementFor(pinned, role, current.models.filter((m) => !allStaleKeys.has(m.key)), rank);
      if (!replacement) {
        staleKeys.delete(pinned.key);
        console.log(
          pc.red(`\n! roles.${role} includes ${pinned.key}, which ${pinned.runtime} no longer offers, and no other ${pinned.provider} model that can serve ${role} is configured.`) +
            pc.dim(`\n  Kept ${pinned.key}; re-pin with \`tack roles set ${role} <model>\`.`),
        );
        return key;
      }
      changed = true;
      console.log(
        pc.yellow(`\n! roles.${role} included ${pinned.key}, which ${pinned.runtime} no longer offers to this login.`) +
          `\n  Re-pinned ${role} ${pc.dim(pinned.key)} → ${pc.cyan(replacement.key)}` +
          pc.dim(` (change with \`tack roles set ${role} <model>\`)`),
      );
      return replacement.key;
    });
    if (changed) {
      const keys = [...new Set(next)];
      await setRoleInConfig(CONFIG_PATH, role, keys.length === 1 ? keys[0]! : keys);
      current = await requireConfig();
    }
  }
  const removed = await removeModelsFromConfig(CONFIG_PATH, staleKeys);
  if (removed.length > 0) {
    console.log(`\nRemoved ${pc.bold(String(removed.length))} model(s) no longer offered:`);
    for (const m of removed) console.log(`  ${pc.cyan(m.key)}  ${pc.dim(`${m.runtime}:${m.id}`)}`);
  }

  // 3) Repair claude pricing that older Tack versions seeded at stale rates.
  const repairs = repairStaleClaudePricing((await requireConfig()).models);
  if (repairs.size > 0) {
    const repaired = await setModelsPricingInConfig(CONFIG_PATH, repairs);
    console.log(`\nCorrected stale claude pricing for ${pc.bold(String(repaired.length))} model(s):`);
    for (const key of repaired) {
      const p = repairs.get(key)!;
      console.log(`  ${pc.cyan(key)}  ${pc.dim(`in ${p.inputPer1M} · out ${p.outputPer1M} · cacheR ${p.cacheReadPer1M} · cacheW ${p.cacheWritePer1M} (USD per 1M)`)}`);
    }
  }

  // 4) Fill codex/grok pricing. Reload first so models added above are considered.
  const fresh = await requireConfig();
  try {
    await fillModelPricing(fresh, opts.allPricing);
  } catch (err) {
    // Pricing is best-effort here — a freshly seeded catalog is still useful
    // offline — so warn rather than fail the whole command.
    console.error(pc.red(`\nCould not fetch pricing: ${(err as Error).message}`));
  }
}

// Folded into `models sync`; kept hidden so `tack models sync-pricing` and the
// `--all` escape hatch keep working for anyone who scripted them.
const modelsSyncPricing = defineCommand({
  meta: {
    name: "sync-pricing",
    hidden: true,
    description: "Fill model pricing from models.dev (folded into `models sync`; kept for back-compat)",
  },
  args: {
    all: { type: "boolean", description: "Refresh pricing for every model (including claude), not just those missing it" },
  },
  async run({ args }) {
    const config = await requireConfig();
    try {
      await fillModelPricing(config, Boolean(args.all));
    } catch (err) {
      console.error(pc.red(`Could not fetch pricing: ${(err as Error).message}`));
      return process.exit(1);
    }
  },
});

// `default: "list"` makes bare `tack models` run the list subcommand without
// double-printing (see the note on `projects`).
const models = defineCommand({
  meta: { name: "models", alias: "model", description: "List configured models and role pins; sync from connected runtimes" },
  subCommands: { list: modelsList, sync: modelsSync, "sync-pricing": modelsSyncPricing },
  default: "list",
});

const requireSession = (id: string) => {
  if (!getSession(id)) {
    console.error(pc.red(`Unknown session "${id}".`));
    process.exit(1);
  }
};

const sessionApprove = defineCommand({
  meta: { name: "approve", description: "Approve a session's plan when the in-session approval prompt didn't appear" },
  args: { session: { type: "positional", description: "Session id" } },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    const approvedAt = getSession(id)!.plan_approved_at;
    if (approvedAt) {
      console.log(pc.dim(`Session ${id} was already approved at ${approvedAt}.`));
      return;
    }
    approveSessionPlan(id);
    console.log(pc.green(`Approved plan for ${id}. Go back to the session; the supervisor can now spawn agents.`));
  },
});

async function closePrsBefore(id: string, reason: "archived" | "deleted"): Promise<TackConfig | null> {
  const config = await requireConfig().catch((error: Error) => {
    console.warn(pc.yellow(`config unavailable, open PRs were not closed: ${error.message}`));
    return null;
  });
  if (!config) return null;
  const { closed, failed } = await closeSessionPrs(id, config, reason);
  console.log(pc.dim(`closed ${closed.length} PR(s)`));
  for (const { pr, error } of failed) console.warn(pc.yellow(`could not close ${pr.url}: ${error}`));
  return config;
}

const archive = defineCommand({
  meta: { name: "archive", description: "Archive a session (hide from the default view)" },
  args: { session: { type: "positional", description: "Session id" } },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    await closePrsBefore(id, "archived");
    archiveSession(id);
    console.log(pc.dim(`archived ${id}`));
  },
});

const hold = defineCommand({
  meta: { name: "hold", description: "Put a session on hold" },
  args: { session: { type: "positional", description: "Session id" } },
  async run({ args }) {
    const id = String(args.session); requireSession(id); holdSession(id);
    console.log(pc.dim(`put ${id} on hold · PR auto-fix off`));
  },
});

const unhold = defineCommand({
  meta: { name: "unhold", description: "Take a session off hold" },
  args: { session: { type: "positional", description: "Session id" } },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    // A broken config shouldn't block leaving hold; without one only the flag flips.
    await unholdSession(id, await requireConfig().catch(() => undefined));
    console.log(pc.dim(`${id} off hold · PR auto-fix on`));
  },
});

const unarchive = defineCommand({
  meta: { name: "unarchive", description: "Restore an archived session" },
  args: { session: { type: "positional", description: "Session id" } },
  async run({ args }) {
    requireSession(String(args.session));
    const { resumedAgents } = unarchiveSession(String(args.session), await requireConfig().catch(() => null));
    console.log(pc.dim(`unarchived ${args.session} · resumed ${resumedAgents.length} agent(s)`));
    console.log(pc.dim(`Rejoin the supervisor with tack session resume ${args.session}`));
  },
});

const stop = defineCommand({
  meta: { name: "stop", description: "Stop a session and its agents" },
  args: { session: { type: "positional", description: "Session id" } },
  async run({ args }) {
    requireSession(String(args.session));
    stopSession(String(args.session));
    console.log(pc.dim(`stopped ${args.session}`));
  },
});

const del = defineCommand({
  meta: { name: "delete", description: "Delete a session, its worktrees, and its artifacts" },
  args: { session: { type: "positional", description: "Session id" } },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    deleteSession(id, await closePrsBefore(id, "deleted"));
    console.log(pc.dim(`deleted ${id}`));
  },
});

const sessionsList = defineCommand({
  meta: { name: "list", description: "List sessions and their cost" },
  args: { all: { type: "boolean", description: "Include archived sessions" } },
  async run({ args }) {
    const rows = listSessions(Boolean(args.all));
    if (rows.length === 0) return console.log(pc.dim("No sessions yet."));
    for (const s of rows) {
      const needsInput = sessionNeedsInput(s);
      const tag = needsInput ? `  ${pc.yellow("◆ needs input")}` : sessionUnread(s, listAgents(s.id)) ? `  ${pc.blue("✦ unread")}` : "";
      console.log(`${pc.bold(s.id)}  ${pc.dim(s.status)}  ${usd(sessionTotalCost(s.id).total)}${tag}  ${s.title ? pc.dim(s.title) : ""}`);
    }
  },
});

const cost = defineCommand({
  meta: { name: "cost", description: "Show session and operational (Tack's own) LLM cost" },
  args: { days: { type: "string", description: "Only count the last <n> days (default: all time)" } },
  async run({ args }) {
    const days = args.days === undefined ? undefined : Number(args.days);
    if (days !== undefined && (!Number.isFinite(days) || days <= 0)) {
      console.error(pc.red("--days must be a positive number"));
      process.exit(1);
    }
    for (const line of renderCostReport(costReport(days), days)) console.log(line);
  },
});

const agent = defineCommand({
  meta: { name: "agent", description: "Spawn a single agent on a project (direct, no supervisor)" },
  args: {
    project: { type: "positional", description: "Project name from config" },
    prompt: { type: "positional", description: "Task for the agent" },
    model: { type: "string", description: "Model key (defaults to the builder persona; random pick when several are set)" },
  },
  async run({ args }) {
    const config = await ensureCwdProject(await loadConfig());
    const project = config.projects.find((p) => p.name === args.project);
    if (!project) {
      console.error(pc.red(`Unknown project "${args.project}". Run \`tack projects\`.`));
      process.exit(1);
    }
    const model = args.model ? resolveModel(config, args.model) : modelForPersona(config, resolvePersona(config, "builder"));
    const session = createSession({ title: String(args.prompt).slice(0, 80) });
    // Stash the prompt so the background titler can replace the truncated title.
    writeSupervisorPrompt(session.id, String(args.prompt));
    spawnSessionTitler(session.id);
    console.log(`${pc.dim("session")} ${pc.bold(session.id)}  ${pc.dim(`${model.runtime}:${model.id}`)}`);

    const run = executeAgent({ session, project, model, prompt: String(args.prompt), config });
    const pending: Pending = { spinner: startSpinner("Thinking") };
    let step = await run.next();
    while (!step.done) {
      renderStreamEvent(step.value, pending);
      step = await run.next();
    }
    pending.spinner?.stop();
    const { ok, agent: row } = step.value;
    console.log(`\n${ok ? pc.green("done") : pc.red("failed")}  ${pc.cyan(row.id)}  ${usd(row.cost)}`);
  },
});

const GO_EDITOR_TEMPLATE = `<!-- Describe the problem for Tack to plan and coordinate agents on. -->
<!-- Markdown is fine: '#' is a heading, not a comment. Comment lines are ignored. -->
<!-- Save and close when you're done; leave this empty to abort. -->
`;

const GO_FOLLOWUP_TEMPLATE = `<!-- Follow up with the supervisor: a course correction, a new task, an answer. -->
<!-- It keeps its plan, spawned agents, and shared context from before. -->
<!-- Save and close when you're done; leave this empty to abort. -->
`;

async function recoverAttachedSourceCost(): Promise<void> {
  if (!process.env.TACK_ATTACHED_SESSION) return;
  try {
    recoverAttachedSessionCost(await loadConfig());
  } catch {
    /* best-effort */
  }
}

const sessionCreate = defineCommand({
  meta: { name: "create", description: "Create a session: plan and coordinate agents for a problem" },
  args: {
    host: { type: "string", description: "Create on a configured remote host" },
    problem: { type: "positional", required: false, description: "Problem to solve" },
    "tack-bug-from": { type: "string", description: "Report a Tack bug from this session in a new interactive session (interactive even with -b)" },
    "tack-bug-from-ops": { type: "boolean", description: "Report a Tack bug from the ops conversation (interactive even with -b)" },
    "tack-bug-from-env": { type: "boolean", description: "Report a Tack bug from TACK_ATTACHED_SESSION or TACK_ATTACHED_OPS (interactive even with -b)" },
    message: { type: "string", alias: "m", description: "Seed the first message inline (foreground) or the problem to solve (--background)" },
    background: { type: "boolean", alias: "b", description: "Run the supervisor headless & detached instead of interactively; watch it with `tack dashboard`" },
    doc: { type: "string", description: "Link a document (URL or local file path) before the supervisor starts (repeatable)" },
  },
  async run({ args, rawArgs }) {
    adoptDashboardClient();
    if (args.host) {
      if (args.doc || args.background || args["tack-bug-from"] || args["tack-bug-from-ops"] || args["tack-bug-from-env"]) throw new Error("Remote creation does not support document, background, or bug-report options");
      const config = await loadConfig();
      const host = config.hosts?.find((h) => h.name === args.host);
      if (!host) throw new Error(`Unknown remote host ${args.host}`);
      let problem = String(args.problem ?? args.message ?? "").trim();
      if (!problem && process.stdin.isTTY) {
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        try { problem = (await terminal.question(`Problem for ${host.name}: `)).trim(); } finally { terminal.close(); }
      }
      if (!problem) throw new Error("A problem is required for a remote session");
      const mirror = new RemoteMirror([host]);
      let session: unknown;
      try {
        session = await mirror.write(host.name, "create_session", { problem, client_request_id: randomUUID(), project_sources: projectSources(config) });
        console.log(JSON.stringify(session));
      } finally { await mirror.close(); }
      if (process.stdin.isTTY && process.stdout.isTTY) {
        const id = (session as { id?: unknown })?.id;
        if (typeof id !== "string") throw new Error("Remote creation returned no session id");
        attachRemote(host, id);
      }
      return;
    }
    await recoverAttachedSourceCost();
    const docs = repeatedStringArg(rawArgs, "doc");
    const source = resolveTackBugSource(args, process.env);
    if (source?.kind === "ops") {
      try { recoverOpsCost(await loadConfig(), readOpsReportState()); } catch { /* best-effort */ }
    }
    if (source?.kind === "session") requireSession(source.id);
    const bugSource = source?.kind === "session" ? getSession(source.id)! : undefined;
    // Bug reports always use the attended create lifecycle, including with -b.
    const background = Boolean(args.background) && !source;
    const message = args.message !== undefined ? String(args.message).trim() : args.problem !== undefined ? String(args.problem).trim() : undefined;

    // Foreground (default) drops you into the runtime's own interactive TUI as the
    // supervisor — no editor round-trip, real scrollback. `--background` runs the
    // headless autonomous runner, which needs a seed prompt up front (via `-m` or
    // the editor). Continuing an existing session lives in `tack session resume`.
    if (background) return runBackground({ message, docs });

    const config = await ensureCwdProject(await loadConfig());
    if (!checkCreateDocs(docs, config)) return process.exit(1);
    // A seed is optional interactively: `-m` sends the first message, otherwise you
    // land in an idle TUI and type it yourself.
    let prompt = message ?? "";
    if (source) {
      let description = message;
      if (description === undefined) {
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        try {
          description = await terminal.question(source.kind === "ops" ? "What should Tack do better, based on your ops conversation? (optional, Enter to skip) " : `What went wrong in ${source.id}? (optional, Enter to skip) `);
        } finally {
          terminal.close();
        }
      }
      const hasTack = config.projects.some(project => project.name === "tack");
      if (!hasTack) console.log(pc.yellow("Warning: no configured project is named tack."));
      prompt = source.kind === "ops" ? tackOpsBugSeed(description, hasTack) : tackBugSeed(source.id, description, hasTack);
    }
    const session = createSupervisorSession(prompt, config);
    const model = resolveModel(config, session.supervisor_model!);
    if (bugSource) writeTackBugReport(session.id, bugSource);
    else if (source?.kind === "ops") await writeOpsBugReport(session.id);
    console.log(`${pc.dim("supervisor")} ${pc.bold(session.id)} ${pc.dim(`· ${model.key} (${model.runtime}:${model.id})`)}`);
    linkCreateDocs(session.id, docs, config);
    // Title from the seed now — before superviseInteractive blocks on the TUI. With
    // no seed, the prompt-submit hook titles it from the first human ask.
    if (prompt) {
      writeSupervisorPrompt(session.id, prompt);
      spawnSessionTitler(session.id);
    }

    const { detached } = await superviseInteractive({ session, prompt, resume: false, config });
    reportInteractiveOutcome(session.id, detached, config);
  },
});

const sessionRestart = defineCommand({
  meta: { name: "restart", description: "Restart session processes and recover dropped agents (--all for every active session)" },
  args: {
    session: { type: "positional", required: false, description: "Session id (or use --all)" },
    all: { type: "boolean", description: "Restart every active session" },
  },
  async run({ args }) {
    if (Boolean(args.all) === Boolean(args.session)) throw new Error("Pass a session id or --all");
    const config = await loadConfig();
    if (args.all) {
      for (const result of await restartAllSessions(config)) {
        const id = result.session.id;
        if (result.status === "error") {
          console.error(`${id}: ${result.error}`);
          process.exitCode = 1;
        } else {
          console.log(`${id}: ${describeRestart(result)}${result.parked ? " · parked in tmux" : ""}`);
          if (result.failedAgents.length) process.exitCode = 1;
        }
      }
      return;
    }
    const id = String(args.session);
    requireSession(id);
    const result = await restartSession(id, config);
    if (!getSession(id)!.resume_ref) {
      console.log(pc.dim(`${id}: ${describeRestart(result)}`));
      console.error(pc.red(`Session "${id}" has no resume handle yet — it never got far enough to follow up on.`));
      return process.exit(1);
    }
    // Always relaunch: the user asked to restart this session,
    // so a supervisor that was already down comes back too.
    const park = await parkRestartedSupervisor(id, config);
    console.log(`${id}: ${describeRestart(result)}${park.parked ? " · parked in tmux" : ""}`);
    if (park.parked) {
      console.log(pc.dim(`Rejoin it with \`tack session resume ${id}\`.`));
      console.log(pc.dim("Watch work with `tack dashboard`."));
    } else if (park.reason === "no-tmux") {
      console.log(pc.dim(`tmux is unavailable, so the supervisor is stopped. Run \`tack session resume ${id}\` to start it.`));
    } else {
      console.error(pc.red(`Could not park the supervisor in tmux. Run \`tack session resume ${id}\` to start it.`));
      process.exitCode = 1;
    }
    if (result.failedAgents.length) process.exitCode = 1;
  },
});

const deprecatedSessionAction = (name: "refresh" | "reconnect") => defineCommand({
  meta: { name, hidden: true, description: "Deprecated alias for restart" },
  args: { session: { type: "positional", required: false }, all: { type: "boolean" }, force: { type: "boolean" } },
  async run(ctx) {
    console.log(pc.dim(`\`tack session ${name}\` is now \`tack session restart\``));
    return sessionRestart.run!(ctx as never);
  },
});

const sessionResume = defineCommand({
  meta: {
    name: "resume",
    description: "Rejoin a running session (right where you left it), or resume a stopped one's conversation",
  },
  args: {
    session: { type: "positional", required: false, description: "Session id" },
    host: { type: "string", description: "Resume on a configured remote host" },
    "from-env": { type: "boolean", description: "Resume the session in TACK_ATTACHED_SESSION (used by the tmux prefix R shortcut)" },
    message: { type: "string", alias: "m", description: "Seed a message on resume (foreground) or the follow-up (--background)" },
    background: { type: "boolean", alias: "b", description: "Resume headless & detached instead of interactively" },
  },
  async run({ args }) {
    adoptDashboardClient();
    const sessionId = args.session ?? (args["from-env"] ? process.env.TACK_ATTACHED_SESSION : undefined);
    if (args["from-env"] && !sessionId) throw new Error("TACK_ATTACHED_SESSION is not set");
    if (!sessionId) throw new Error("Pass a session id or --from-env");
    const id = String(sessionId);
    if (args.host) {
      if (args.background || args.message || args["from-env"]) throw new Error("Remote resume does not support background, message, or from-env options");
      const config = await loadConfig();
      const host = config.hosts?.find((h) => h.name === args.host);
      if (!host) throw new Error(`Unknown remote host ${args.host}`);
      attachRemote(host, id);
      return;
    }
    await recoverAttachedSourceCost();
    requireSession(id);
    const message = args.message !== undefined ? String(args.message).trim() : undefined;

    // Headless follow-up: no human in the loop, so hand it to the background runner.
    if (args.background) return runBackground({ resumeId: id, message });

    const config = await loadConfig();

    let refreshedSupervisor = false;
    const before = getSession(id)!;
    const stale = isSessionStale(before);
    if (stale.stale) {
      const blocked = refreshBlockedReason(before);
      if (stale.supervisor && blocked) {
        console.log(pc.dim(`Running old Tack code (${blocked}); run tack session restart ${id}.`));
        if (stale.watcher) await refreshSession(id, config, { watcherOnly: true });
      } else {
        console.log(pc.dim(`Refreshing ${id} onto new Tack code…`));
        const result = await refreshSession(id, config, { watcherOnly: !stale.supervisor });
        refreshedSupervisor = result.refreshed && result.supervisor;
      }
    }

    // Prefer rejoining a live, parked session — that lands you back exactly where
    // you left it (e.g. a pending plan approval), which a transcript resume can't
    // reconstruct. Falls through when there's nothing live to rejoin.
    const attached = await attachSupervisor(id, config);
    if (attached.alive) return reportInteractiveOutcome(id, attached.detached, config);

    // Nothing live to rejoin — resume the conversation from its transcript, which
    // reloads the plan/agents/context but starts a fresh turn.
    const existing = getSession(id)!;
    if (!existing.resume_ref) {
      console.error(pc.red(`Session "${id}" has no resume handle yet — it never got far enough to follow up on.`));
      return process.exit(1);
    }
    const prompt = refreshedSupervisor ? [RESTART_MESSAGE, message].filter(Boolean).join("\n\n") : message ?? "";
    console.log(`${pc.dim("supervisor")} ${pc.bold(existing.id)} ${pc.dim(`· ${existing.supervisor_model ?? "?"}${existing.supervisor_routed_model ? ` → ${existing.supervisor_routed_model}` : ""} (${existing.runtime ?? "?"})`)} ${pc.dim("· resuming")}`);
    const { detached } = await superviseInteractive({ session: existing, prompt, resume: true, config });
    reportInteractiveOutcome(id, detached, config);
  },
});

/**
 * Prints the outcome of an interactive supervisor turn. Detaching leaves it running
 * (rejoin with `resume`); a genuine exit reports final cost. Shared by `create`
 * (fresh) and `resume` (rejoin / transcript-resume) so their tails read identically.
 */
function reportInteractiveOutcome(id: string, detached: boolean, config: TackConfig): void {
  if (detached) {
    if (discardEmptySessionOnDetach(id, config)) {
      console.log(`\n${pc.dim(`discarded empty session ${id}`)}`);
      return;
    }
    // Left running inside tmux — still on whatever it was doing (e.g. a pending plan
    // approval). Rejoin lands back exactly there; open another terminal to work in
    // parallel meanwhile.
    console.log(`\n${pc.yellow("supervisor detached")}  ${pc.bold(id)} ${pc.dim("· still running")}`);
    console.log(pc.dim(`Rejoin it with \`tack session resume ${id}\`.`));
    console.log(pc.dim(`Watch work and find PRs with \`tack dashboard\`.`));
    return;
  }
  console.log(`\n${pc.green("supervisor exited")}  ${pc.bold(id)}  ${usd(sessionTotalCost(id).total)}`);
  console.log(pc.dim(`Watch work and find PRs with \`tack dashboard\`.`));
  console.log(pc.dim(`Resume it with \`tack session resume ${id}\`.`));
}

/**
 * The headless, detached supervisor path (`--background`): unlike interactive, it
 * has no human in the loop, so it needs a seed prompt up front — from `-m` or the
 * editor. It spawns the runner and hands the terminal straight back.
 */
/** Validates `create --doc` inputs before a session exists, so a typo doesn't leave an orphan session. */
function checkCreateDocs(docs: readonly string[], config: Awaited<ReturnType<typeof loadConfig>>): boolean {
  let ok = true;
  for (const doc of docs) {
    try { checkDocumentInput(doc, config); } catch (err) { console.error(pc.red(`--doc ${doc}: ${(err as Error).message}`)); ok = false; }
  }
  return ok;
}

function linkCreateDocs(sessionId: string, docs: readonly string[], config: Awaited<ReturnType<typeof loadConfig>>): void {
  for (const doc of docs) {
    try {
      const { document } = linkSessionDocument({ sessionId, input: doc, addedBy: "human", config });
      console.log(`${pc.dim("document")} ${documentLabel(document)} ${pc.dim(documentLocation(document))}`);
    } catch (err) { console.error(pc.red(`--doc ${doc}: ${(err as Error).message}`)); }
  }
}

async function runBackground(opts: { resumeId?: string; message?: string; docs?: readonly string[] }): Promise<void> {
  const { resumeId, message } = opts;
  let problem: string;
  if (message !== undefined) {
    if (!message) {
      console.error(pc.red("Empty problem. Pass a non-empty --message."));
      return process.exit(1);
    }
    problem = message;
  } else {
    try {
      problem = captureViaEditor(resumeId ? GO_FOLLOWUP_TEMPLATE : GO_EDITOR_TEMPLATE);
    } catch (err) {
      console.error(pc.red(`Could not open an editor: ${(err as Error).message}`));
      console.error(pc.dim("Set $EDITOR, or pass it inline with `-b -m \"…\"`."));
      return process.exit(1);
    }
    if (!problem) {
      console.error(pc.red(`Aborting: no ${resumeId ? "follow-up" : "problem"} entered.`));
      return process.exit(1);
    }
  }

  const config = await ensureCwdProject(await loadConfig());
  if (!checkCreateDocs(opts.docs ?? [], config)) return process.exit(1);
  if (resumeId) {
    const existing = getSession(resumeId);
    if (!existing) {
      console.error(pc.red(`Unknown session "${resumeId}". List them with \`tack session list\`.`));
      return process.exit(1);
    }
    if (!existing.resume_ref) {
      console.error(pc.red(`Session "${resumeId}" has no resume handle yet — it never got far enough to follow up on.`));
      return process.exit(1);
    }
    // Headless: no human to approve the plan, so open the gate up front.
    approveSessionPlan(existing.id);
    writeSupervisorPrompt(existing.id, problem);
    const pid = spawnSupervisorRunner(existing.id, "resume");
    return printBackgroundHandoff(existing.id, pid);
  }
  const session = createSupervisorSession(problem, config);
  const model = resolveModel(config, session.supervisor_model!);
  console.log(`${pc.dim("supervisor")} ${pc.dim(`· ${model.key} (${model.runtime}:${model.id})`)}`);
  linkCreateDocs(session.id, opts.docs ?? [], config);
  // Headless: no human to approve the plan, so open the gate up front.
  approveSessionPlan(session.id);
  writeSupervisorPrompt(session.id, problem);
  spawnSessionTitler(session.id);
  const pid = spawnSupervisorRunner(session.id, "fresh");
  return printBackgroundHandoff(session.id, pid);
}

/** Prints where a detached supervisor went and how to watch/follow it. */
function printBackgroundHandoff(sessionId: string, pid: number): void {
  console.log(`${pc.green("supervisor running in background")}  ${pc.bold(sessionId)}  ${pc.dim(`pid ${pid}`)}`);
  console.log(pc.dim(`Watch work and find PRs with \`tack dashboard\`.`));
  console.log(pc.dim(`Follow up with \`tack session resume ${sessionId}\`, or stop it with \`tack session stop ${sessionId}\`.`));
}

/** One-word PR state → glyph+color, matching the dashboard's vocabulary. */
function prStateLabel(state: string | null): string {
  switch (state) {
    case "merged":
      return pc.magenta("✔ merged");
    case "open":
      return pc.green("● open");
    case "draft":
      return pc.gray("◌ draft");
    case "closed":
      return pc.red("✖ closed");
    default:
      return pc.gray(state ?? "·");
  }
}

/** A ticket's status, colored by Jira's status category (stable across projects'
 * differing workflow names) — same vocabulary as the dashboard's ticket rows. */
function ticketStatusLabel(status: string | null, category: string | null): string {
  const label = status ?? "?";
  switch (category) {
    case "done":
      return pc.green(`✔ ${label}`);
    case "indeterminate":
      return pc.yellow(`● ${label}`);
    case "new":
      return pc.gray(`○ ${label}`);
    default:
      return pc.gray(`· ${label}`);
  }
}

const sessionShow = defineCommand({
  meta: {
    name: "show",
    description: "Show one session's agents, PRs, JIRA tickets, documents, and cost (a scriptable, non-interactive view)",
  },
  args: { session: { type: "positional", description: "Session id" } },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    const s = getSession(id)!;
    const agents = listAgents(id);
    const prs = listSessionPrs(id);
    const tickets = listSessionJiraTickets(id);
    const cost = sessionTotalCost(id);

    const live = sessionLive(s) ? pc.green("● live") : sessionAgentsRunning(agents) ? pc.green("● agents running") : pc.gray("○ idle");
    const needs = sessionNeedsInput(s) ? `  ${pc.yellow("◆ needs input")}` : sessionUnread(s, agents) ? `  ${pc.blue("✦ unread")}` : "";
    console.log(`${pc.bold(s.id)}  ${live}  ${pc.dim(s.status)}${needs}`);
    if (s.title) console.log(`  ${s.title}`);
    for (const row of listProjections(id)) console.log(`  Projection ${projectionLine(row)}`);
    console.log(
      pc.dim(`  ${s.supervisor_model ?? "?"}${s.supervisor_routed_model ? ` → ${s.supervisor_routed_model}` : ""} (${s.runtime ?? "?"})  ·  ${s.created_at}`),
    );
    console.log(
      `  cost ${usd(cost.total)} ${pc.dim(`(supervisor ${cost.supervisor.toFixed(4)} + agents ${cost.agents.toFixed(4)} + connectors ${cost.connectors.toFixed(4)})`)}`,
    );

    const connectorRuns = listConnectorRuns(id);
    console.log(pc.bold(`\nConnector runs (${connectorRuns.length})`));
    if (connectorRuns.length === 0) console.log(pc.dim("  none yet"));
    for (const run of connectorRuns) {
      console.log(`  ${run.id}  ${run.status}  ${run.connector}  ${run.mode}  ${run.runtime}:${run.model}  ${usd(run.cost)}  ${run.created_at}`);
      if (run.transcript_ref) console.log(pc.dim(`    ${run.transcript_ref}`));
      if (run.error) console.log(`    ${run.error}`);
    }
    const boots = listSessionServers(await loadConfig(), id);
    if (boots.length) {
      console.log(pc.bold("\nServers"));
      for (const boot of boots) {
        console.log(`  ${boot.project} · ${boot.lock ?? "-"} · ${boot.state} · pid ${boot.pid ?? "-"} · ${boot.url ?? "-"} · ${boot.logPath ?? "-"}`);
        for (const worker of boot.workers) console.log(`    ${worker.name} ${worker.alive ? "● running" : "⚠ down"} · pid ${worker.pid ?? "-"} · ${worker.logPath}`);
      }
    }
    console.log(pc.bold(`\nAgents (${agents.length})`));
    if (agents.length === 0) console.log(pc.dim("  none yet"));
    for (const a of agents) {
      const alive = a.status === "running";
      const statusColor = alive ? pc.yellow : a.status === "done" ? pc.green : a.status === "failed" ? pc.red : pc.gray;
      console.log(
        isManualWorkspace(a)
          ? `  ${pc.cyan(a.id)}  ${pc.blue("manual".padEnd(8))} ${pc.dim("human workspace")}  ${usd(a.cost)}  ${pc.dim(a.project_name)}`
          : `  ${pc.cyan(a.id)}  ${statusColor(a.status.padEnd(8))} ${pc.dim(`${a.runtime}:${a.model}`)}  ${usd(a.cost)}  ${pc.dim(a.project_name)}`,
      );
      if (a.branch) console.log(pc.dim(`    ${a.branch}`));
    }

    console.log(pc.bold(`\nPRs (${prs.length})`));
    if (prs.length === 0) console.log(pc.dim("  none discovered"));
    for (const pr of prs) {
      console.log(`  ${pr.number ? `#${pr.number}` : "?"}  ${prStateLabel(pr.state)}  ${pc.dim(pr.url)}`);
    }

    // Shown as last refreshed by `tack dashboard` — this view is a cheap DB read and
    // deliberately doesn't spin up the Atlassian MCP server just to print.
    console.log(pc.bold(`\nTickets (${tickets.length})`));
    if (tickets.length === 0) console.log(pc.dim("  none linked"));
    for (const t of tickets) {
      const parts = [pc.cyan(t.key), ticketStatusLabel(t.status, t.status_category)];
      if (t.check_result) parts.push(`${t.check_result}: ${t.check_reason ?? ""}`);
      if (t.title) parts.push(firstLine(t.title, 80));
      if (t.url) parts.push(pc.dim(t.url));
      console.log(`  ${parts.join("  ")}`);
    }

    const documents = listSessionDocuments(id);
    console.log(pc.bold(`\nDocuments (${documents.length})`));
    if (documents.length === 0) console.log(pc.dim("  none linked"));
    for (const d of documents) console.log(`  ${pc.cyan(d.id)}  ${d.kind.padEnd(10)} ${documentLabel(d)}  ${pc.dim(documentLocation(d))}`);

    const pending = listPendingAmendments(id);
    if (pending.length > 0) {
      console.log(pc.bold(`\nPending amendments (${pending.length})`) + pc.dim("  — awaiting adjudication"));
      for (const am of pending) {
        console.log(`  ${pc.yellow(am.id)}  ${pc.dim(`by ${am.proposed_by}`)}`);
        console.log(`    ${firstLine(readArtifact(am.proposal_ref))}`);
      }
    }
  },
});

/** The first non-empty line of a body, truncated — a one-line preview for lists. */
function firstLine(body: string, max = 120): string {
  const line = body.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const sessionContext = defineCommand({
  meta: {
    name: "context",
    description: "Show a session's shared contract (the cross-agent coordination context) and its version history",
  },
  args: {
    session: { type: "positional", description: "Session id" },
    all: { type: "boolean", description: "Print the body of every version, not just the latest" },
  },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    const versions = listSharedContext(id);
    if (versions.length === 0) {
      console.log(pc.dim("No shared context authored yet."));
    } else {
      console.log(pc.bold(`Shared contract for ${id}`) + pc.dim(`  · ${versions.length} version(s)`));
      if (args.all) {
        for (const v of versions) {
          console.log(pc.bold(`\n── v${v.version}`) + pc.dim(`  by ${v.authored_by} · ${v.created_at}`));
          console.log(readArtifact(v.body_ref).trimEnd());
        }
      } else {
        const latest = versions[versions.length - 1]!;
        console.log(pc.dim(`v${latest.version} · by ${latest.authored_by} · ${latest.created_at}  (--all for history)\n`));
        console.log(readArtifact(latest.body_ref).trimEnd());
        const older = versions.slice(0, -1);
        if (older.length > 0) {
          console.log(pc.dim(`\nEarlier: ${older.map((v) => `v${v.version} (${v.authored_by})`).join(", ")}`));
        }
      }
    }

    const pending = listPendingAmendments(id);
    if (pending.length > 0) {
      console.log(pc.bold(`\nPending amendments (${pending.length})`));
      for (const am of pending) {
        console.log(`  ${pc.yellow(am.id)}  ${pc.dim(`by ${am.proposed_by}`)}`);
        console.log(`    ${firstLine(readArtifact(am.proposal_ref))}`);
      }
      console.log(pc.dim(`\nThe supervisor adjudicates these automatically (surfaced to it via wait_for_agents).`));
    }
  },
});

function projectionLine(row: ReturnType<typeof listProjections>[number]): string {
  return `${pc.cyan(row.id)}  ${row.connection}  ${row.title ?? ""}  ${row.url ?? pc.dim("(not published)")}${hasHandEdits(row) ? " ✎" : ""}${row.error ? pc.red(`  ${firstLine(row.error)}`) : ""}`;
}

function openTarget(target: string): void {
  execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [target]);
}

function printProjection({ projection, warning }: ProjectionResult, open?: boolean): void {
  console.log(`  ${projection.id} (${projection.connection})`);
  if (projection.source_ref) console.log(`  ${projection.source_ref}`);
  if (projection.url) console.log(`  ${projection.url}`);
  if (warning) console.log(pc.yellow(`  ! ${warning}`));
  if (open) openTarget(projection.url ?? projection.source_ref!);
}

async function attempt<T>(action: () => T | Promise<T>): Promise<T> {
  try { return await action(); }
  catch (err) { console.error(pc.red((err as Error).message)); process.exit(1); }
}

async function generating(label: string, action: () => Promise<ProjectionResult>, open?: boolean): Promise<void> {
  const spin = startSpinner(label);
  try {
    const result = await action();
    spin.succeed("done");
    printProjection(result, open);
  } catch (err) { spin.fail("failed"); console.error(pc.red((err as Error).message)); process.exit(1); }
}

const sessionReadme = defineCommand({
  meta: { name: "readme", description: "Deprecated: use `tack projection`" },
  args: { session: { type: "positional", required: true, description: "Session id" }, link: { type: "string", description: "Link an existing page URL as a projection" }, unlink: { type: "boolean", description: "Remove the session's most recent projection" }, publish: { type: "boolean", default: true, description: "Publish the page (use --no-publish to keep it local)" }, open: { type: "boolean", description: "Open the page" }, to: { type: "string", description: `Publish to this connection kind (${PUBLISHER_KINDS.join(" | ")})` } },
  async run({ args }) {
    const id = String(args.session);
    console.error(pc.yellow(`! ${SESSION_README_DEPRECATION}`));
    const conflict = readmeArgsConflict(args);
    if (conflict) { console.error(pc.red(conflict)); process.exit(1); }
    requireSession(id);
    const config = await loadConfig();
    const plan = await attempt(() => planSessionReadme(config, id, args));
    if (plan.action === "link") {
      const { projection } = await attempt(() => linkProjection(config, id, plan.url, { connection: plan.connection }));
      console.log(`  ${projection.url}`);
      if (args.open) openTarget(projection.url!);
    } else if (plan.action === "unlink") {
      const removed = plan.projectionId ? await attempt(() => unlinkProjection(plan.projectionId!)) : null;
      console.log(removed ? `  removed ${removed.url ?? removed.id}` : "No projection to unlink");
    } else {
      await generating(`Generating projection for ${id}`, () => plan.action === "create"
        ? createProjection(config, id, { connection: plan.connection, publish: args.publish })
        : refreshProjection(config, plan.projectionId, { publish: args.publish }), args.open);
    }
  },
});

const projectionArg = { type: "positional", required: true, description: "Projection id" } as const;
const sessionArg = { type: "positional", required: true, description: "Session id" } as const;
const publishArg = { type: "boolean", default: true, description: "Publish (use --no-publish to keep it local)" } as const;
const openArg = { type: "boolean", description: "Open the page" } as const;

const projectionList = defineCommand({
  meta: { name: "list", description: "List a session's projections" },
  args: { session: sessionArg },
  run({ args }) {
    const id = String(args.session);
    requireSession(id);
    const rows = listProjections(id);
    if (!rows.length) return console.log(pc.dim(`No projections. Create one with tack projection create ${id}.`));
    for (const row of rows) console.log(projectionLine(row));
  },
});

const projectionCreate = defineCommand({
  meta: { name: "create", description: "Author a session summary and publish it through a connection" },
  args: { session: sessionArg, connection: { type: "string", description: "Connection name (default: projections.defaultConnection)" }, publish: publishArg, open: openArg },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    const config = await loadConfig();
    await generating(`Creating a projection of ${id}`, () => createProjection(config, id, { connection: args.connection, publish: args.publish }), args.open);
  },
});

const projectionRefresh = defineCommand({
  meta: { name: "refresh", description: "Regenerate a projection and republish it in place" },
  args: { projection: projectionArg, force: { type: "boolean", description: "Overwrite hand edits" }, publish: publishArg, open: openArg },
  async run({ args }) {
    const config = await loadConfig();
    const id = String(args.projection);
    await generating(`Refreshing ${id}`, () => refreshProjection(config, id, { force: args.force, publish: args.publish }), args.open);
  },
});

const projectionEdit = defineCommand({
  meta: { name: "edit", description: "Edit a projection's content in your editor and republish it without a model call" },
  args: { projection: projectionArg, publish: publishArg },
  async run({ args }) {
    const fromDashboard = process.env.TACK_RETURN_TO === "dashboard";
    const pause = () => { if (fromDashboard) prompt("Press enter to return to the dashboard"); };
    try {
      const config = await loadConfig();
      const result = await editProjection(config, String(args.projection), { publish: args.publish });
      if (!result.changed) return console.log("No changes.");
      printProjection(result);
      if (!result.published) console.log(pc.dim(`  saved locally; publish with tack projection publish ${result.projection.id}`));
      if (result.warning) pause();
    } catch (err) {
      console.error(pc.red((err as Error).message));
      pause();
      process.exit(1);
    }
  },
});

const projectionPublish = defineCommand({
  meta: { name: "publish", description: "Republish a projection's current file without a model call" },
  args: { projection: projectionArg },
  async run({ args }) {
    const config = await loadConfig();
    const id = String(args.projection);
    await generating(`Publishing ${id}`, () => publishProjection(config, id));
  },
});

const projectionOpen = defineCommand({
  meta: { name: "open", description: "Open a projection's page, or its local file when unpublished" },
  args: { projection: projectionArg },
  async run({ args }) {
    const row = await attempt(() => requireProjection(String(args.projection)));
    openTarget(row.url ?? row.source_ref!);
    console.log(`  ${row.url ?? row.source_ref}`);
  },
});

const projectionLink = defineCommand({
  meta: { name: "link", description: "Record an existing page URL as a projection" },
  args: { session: sessionArg, url: { type: "positional", required: true, description: "Page URL" }, connection: { type: "string", description: "Connection name (default: the first one that owns the URL)" } },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    const config = await loadConfig();
    const { projection, existing } = await attempt(() => linkProjection(config, id, String(args.url), { connection: args.connection }));
    console.log(`  ${projectionLine(projection)}${existing ? pc.dim("  (already linked)") : ""}`);
  },
});

const projectionUnlink = defineCommand({
  meta: { name: "unlink", description: "Forget a projection (keeps the page and local file)" },
  args: { projection: projectionArg },
  async run({ args }) {
    const removed = await attempt(() => unlinkProjection(String(args.projection)));
    console.log(`  removed ${removed.id}${removed.url ? ` (${removed.url} is unchanged)` : ""}`);
  },
});

const projectionConnections = defineCommand({
  meta: { name: "connections", description: "List publishing connections" },
  async run() {
    const config = await loadConfig();
    const fallback = defaultConnection(config).name;
    for (const c of connectionsOf(config)) console.log(`  ${pc.cyan(c.name)}  ${pc.dim(c.kind)}${c.name === fallback ? "  (default)" : ""}`);
  },
});

const projection = defineCommand({
  meta: { name: "projection", alias: "projections", description: "Publish session content to third-party locations" },
  subCommands: { list: projectionList, create: projectionCreate, refresh: projectionRefresh, edit: projectionEdit, publish: projectionPublish, open: projectionOpen, link: projectionLink, unlink: projectionUnlink, connections: projectionConnections },
});

const sessionDocs = defineCommand({
  meta: { name: "docs", description: "List, link (--add, repeatable) or unlink (--remove) a session's documents" },
  args: {
    session: { type: "positional", required: true, description: "Session id" },
    add: { type: "string", description: "Link a document: a URL or a local file path (repeatable)" },
    remove: { type: "string", description: "Unlink a document by id or source (repeatable)" },
  },
  async run({ args, rawArgs }) {
    const id = String(args.session);
    requireSession(id);
    const add = repeatedStringArg(rawArgs, "add");
    const remove = repeatedStringArg(rawArgs, "remove");
    let config: Awaited<ReturnType<typeof loadConfig>> | undefined;
    if (add.length) try { config = await loadConfig(); } catch { /* classification falls back to built-in hosts */ }
    const result = runSessionDocs({ sessionId: id, add, remove, config });
    for (const line of result.lines) console.log(`  ${line}`);
    for (const error of result.errors) console.error(pc.red(error));
    if (result.errors.length) process.exitCode = 1;
  },
});

const sessionRetitle = defineCommand({
  meta: {
    name: "retitle",
    description: "Regenerate a session's title with the summary model (from its shared contract or seed prompt)",
  },
  args: { session: { type: "positional", description: "Session id" } },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    const config = await loadConfig();
    const spin = startSpinner(`Titling ${id}`);
    try {
      const title = await generateSessionTitle(config, id);
      spin.succeed("done");
      console.log(`  ${title}`);
    } catch (err) {
      spin.fail("failed");
      console.error(pc.red((err as Error).message));
      process.exit(1);
    }
  },
});

const sessionEdit = defineCommand({
  meta: {
    name: "edit",
    description: "Open an agent's worktree in $VISUAL or $EDITOR, or create a scratch workspace with --new [project]",
  },
  args: {
    session: { type: "positional", description: "Session id", required: true },
    // `--new` is a boolean so `--new --print-path` can't swallow the next flag as its
    // value; with it set, this positional names the project instead of an agent.
    agent: { type: "positional", description: "Agent id (required when several worktrees exist); with --new, the project", required: false },
    new: { type: "boolean", description: "Create a scratch workspace (its own clean worktree) for a project and edit it" },
    pr: { type: "string", description: "Check out this session PR in its primary worktree" },
    project: { type: "string", description: "Edit this project's primary worktree" },
    force: { type: "boolean", description: "Allow editing a pending or running agent's worktree" },
    "print-path": { type: "boolean", description: "Print just the worktree path without opening an editor" },
  },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    let target: ReturnType<typeof resolveEditTarget>;
    if (!args.new && (args.project || args.pr)) {
      const config = await loadConfig();
      const choice = resolvePrimaryEditChoice(listSessionPrs(id), args.project, args.pr);
      if (args.agent || !choice.ok) { console.error(pc.red(choice.ok ? "Do not combine an agent id with --project or --pr." : choice.message)); return process.exit(1); }
      try {
        const agent = openManualPrimary(config, id, choice.project, choice.pr);
        target = { ok: true, agent, path: agent.worktree_path! };
      } catch (err) { console.error(pc.red((err as Error).message)); return process.exit(1); }
    } else if (args.new) {
      const config = await loadConfig();
      const matches = args.pr ? listSessionPrs(id).filter(p => p.number === Number(args.pr) && (p.state === "open" || p.state === "draft")) : [];
      if (args.pr && (matches.length !== 1 || args.agent)) { console.error(pc.red("Specify one unambiguous open session PR number without a project.")); return process.exit(1); }
      const pr = matches[0];
      const resolved = resolveManualProject(config.projects.map(p => p.name), listAgents(id), pr?.project_name ?? args.agent);
      if (!resolved.ok) {
        console.error(pc.red(resolved.message));
        if (resolved.candidates.length) console.error(`Projects: ${resolved.candidates.join(", ")}`);
        return process.exit(1);
      }
      let created;
      try {
        created = pr ? openManualPrimary(config, id, resolved.project, pr) : createManualWorkspace(config, id, resolved.project);
      } catch (err) {
        console.error(pc.red(`Could not create a workspace: ${(err as Error).message}`));
        return process.exit(1);
      }
      // Status goes to stderr so `--print-path` stdout stays just the path.
      console.error(pc.dim(`Created ${pr ? "PR" : "scratch"} workspace ${created.id} for ${resolved.project} on ${created.branch}`));
      target = { ok: true, agent: created, path: created.worktree_path! };
    } else {
      const agents = listAgents(id);
      const candidates = args.agent ? agents : editWorkspaceCandidates(agents, existsSync);
      if (!args.agent && !args["print-path"]) for (const a of candidates) {
        const lock = getPrimaryLock(id, a.project_name);
        const pr = listSessionPrs(id).find(p => p.id === a.session_pr_id);
        console.error(`${a.id}  ${a.project_name}${pr ? ` PR #${pr.number}` : ""}  ${a.worktree_path === primaryWorktreePath(id, a.project_name) ? `primary · ${lock ? `${lock.kind}: ${lock.holder_agent_id}` : "unlocked"}` : "scratch"}  ${a.worktree_path}`);
      }
      target = resolveEditTarget(candidates, args.agent, existsSync, { force: args.force });
      if (target.ok && target.path === primaryWorktreePath(id, target.agent.project_name)) {
        try {
          const agent = openManualPrimary(await loadConfig(), id, target.agent.project_name, undefined, args.agent ? target.agent : undefined);
          target = { ok: true, agent, path: agent.worktree_path! };
        } catch (err) { console.error(pc.red((err as Error).message)); return process.exit(1); }
      }
    }
    if (!target.ok) {
      console.error(pc.red(target.message));
      for (const a of !args.agent && !args["print-path"] ? [] : target.candidates ?? []) {
        const lock = getPrimaryLock(id, a.project_name);
        const pr = listSessionPrs(id).find(p => p.id === a.session_pr_id);
        console.error(`${a.id}  ${a.project_name}${pr ? ` PR #${pr.number}` : ""}  ${a.worktree_path === primaryWorktreePath(id, a.project_name) ? `primary · ${lock ? `${lock.kind}: ${lock.holder_agent_id}` : "unlocked"}` : "scratch"}  ${a.worktree_path}`);
      }
      return process.exit(1);
    }
    const release = () => releasePrimaryLock(id, target.ok ? target.agent.project_name : "", target.ok ? target.agent.id : "");
    if (args["print-path"]) { console.log(target.path); release(); return; }
    try {
      openWorktreeInEditor(target.path);
    } catch (err) {
      release();
      console.error(pc.red(`Could not open an editor: ${(err as Error).message}`));
      console.error(pc.dim("Set $VISUAL or $EDITOR."));
      return process.exit(1);
    }
    release();
    try {
      worktreeEditSummary(target.agent, listSessionPrs(id), target.path)
        .forEach((line, i) => console.log(i < 2 ? line : pc.dim(line)));
    } catch (err) {
      console.error(pc.red(`Could not summarize the worktree: ${(err as Error).message}`));
      process.exit(1);
    }
  },
});

const sessionShell = defineCommand({
  meta: {
    name: "shell",
    description: "Open $SHELL in a workspace or agent worktree: --pr <n> for a PR workspace, --new [project] for a scratch one",
  },
  args: {
    session: { type: "positional", description: "Session id", required: true },
    agent: { type: "positional", description: "Agent or workspace id (required when several worktrees exist); with --new, the project", required: false },
    new: { type: "boolean", description: "Create a scratch workspace (its own clean worktree) for a project" },
    pr: { type: "string", description: "Reuse or create the PR workspace tracking this session PR number" },
    force: { type: "boolean", description: "Allow a shell in a pending or running agent's worktree" },
  },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    const config = await loadConfig();
    const target = resolveShellTarget({
      projects: config.projects.map(p => p.name), agents: listAgents(id), prs: listSessionPrs(id), exists: existsSync,
      agentId: args.agent, newWorkspace: args.new, prNumber: args.pr, force: args.force,
    });
    if (!target.ok) {
      console.error(pc.red(target.message));
      for (const a of target.candidates ?? [])
        console.error(`${a.id}  ${isManualWorkspace(a) ? (a.session_pr_id ? "PR workspace  " : "scratch  ") : ""}${a.project_name}  ${a.status}  ${a.branch ?? "(no branch)"}  ${a.worktree_path}`);
      if (target.projects?.length) console.error(`Projects: ${target.projects.join(", ")}`);
      return process.exit(1);
    }
    let agent, path;
    if (target.kind === "create") {
      try {
        console.error(pc.dim(`Creating a ${target.pr ? "PR" : "scratch"} workspace for ${target.project}…`));
        agent = createManualWorkspace(config, id, target.project, target.pr);
      } catch (err) {
        console.error(pc.red(`Could not create a workspace: ${(err as Error).message}`));
        return process.exit(1);
      }
      path = agent.worktree_path!;
    } else ({ agent, path } = target);
    if (path === primaryWorktreePath(id, agent.project_name)) {
      try { agent = openManualPrimary(config, id, agent.project_name, undefined, args.agent ? agent : undefined); path = agent.worktree_path!; }
      catch (err) { console.error(pc.red((err as Error).message)); return process.exit(1); }
    }
    try { await runWorkspaceShell(agent, listSessionPrs(id), path, "cli", path === primaryWorktreePath(id, agent.project_name) ? false : config.dashboard.shellInTmux); }
    finally { releasePrimaryLock(id, agent.project_name, agent.id); }
    try { console.log(shellExitNotice(agent, listSessionPrs(id))); }
    catch (err) { console.error(pc.red(`Could not summarize the worktree: ${(err as Error).message}`)); }
  },
});

const sessionDiscard = defineCommand({
  meta: {
    name: "discard",
    description: "Discard a workspace: remove its worktree, local branch and row (never a remote branch)",
  },
  args: {
    session: { type: "positional", description: "Session id", required: true },
    workspace: { type: "positional", description: "Workspace id", required: true },
    force: { type: "boolean", description: "Discard even with uncommitted, untracked or unpushed work" },
  },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    const config = await loadConfig();
    const result = discardManualWorkspace(config, id, String(args.workspace), { force: args.force });
    if (!result.ok) {
      console.error(pc.red(result.message));
      for (const line of result.risk ? describeWorkspaceRisk(result.risk) : []) console.error(`  at risk: ${line}`);
      return process.exit(1);
    }
    console.log(`Discarded ${workspaceLabel(result.agent, listSessionPrs(id))}${result.agent.session_pr_id ? ` workspace ${result.agent.id}` : ""}.`);
    if (result.removedWorktree) console.log(pc.dim(`  removed worktree ${result.removedWorktree}`));
    if (result.removedBranch) console.log(pc.dim(`  deleted local branch ${result.removedBranch} (remote branches untouched)`));
  },
});

const sessionReview = defineCommand({
  meta: { name: "review", description: "Start a persona review" },
  args: { session: { type: "positional" }, persona: { type: "positional", required: false }, prompt: { type: "string" }, model: { type: "string" } },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    const config = await loadConfig();
    if (!args.persona) {
      console.error(config.personas.length ? config.personas.map(p => `${p.name}: ${p.description}`).join("\n") : "No personas configured.");
      console.error("Specify a persona: tack session review <session> <persona>");
      process.exitCode = 1; return;
    }
    console.log(JSON.stringify(startRemoteReview(config, id, { persona: String(args.persona), prompt: args.prompt, model: args.model })));
  },
});
const sessionScreenshot = defineCommand({
  meta: { name: "verify", description: "Start an attended Claude in Chrome verification session for a session PR (--pr), attach to one (--attach), or stop one (--stop)" },
  args: {
    session: { type: "positional" },
    pr: { type: "string", description: "The session PR: number or URL" },
    prompt: { type: "string", description: "What to show" },
    model: { type: "string", description: "A claude model key" },
    frontend: { type: "string", description: "Frontend project" },
    replace: { type: "boolean", description: "Replace an active verification" },
    attach: { type: "string", description: "Attach to a screenshot session by agent id" },
    stop: { type: "string", description: "Stop a screenshot session by agent id" },
  },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    const config = await loadConfig();
    if (args.stop) {
      const stopped = stopScreenshot(id, String(args.stop));
      console.log("alreadyStopped" in stopped ? pc.dim(`Screenshot session ${stopped.agentId} already ${stopped.status}.`) : pc.green(`${stopped.note}`));
      return;
    }
    if (args.attach) { process.exitCode = await attachScreenshotSession(config, id, String(args.attach)); return; }
    if (!args.pr) { console.error("Give --pr <number|url> to start a session, or --attach <agentId> to join one."); process.exitCode = 1; return; }
    if (!args.prompt?.trim()) { console.error("Give --prompt <text> describing what to verify."); process.exitCode = 1; return; }
    const started = startScreenshot(config, id, { pr: String(args.pr), prompt: args.prompt, model: args.model, frontend: args.frontend, replace: args.replace });
    console.log(pc.dim(`Verification session ${started.agentId} for PR #${started.pr ?? "?"} (${started.model}). Have Chrome open with the Claude in Chrome extension connected.`));
    process.exitCode = await attachScreenshotSession(config, id, started.agentId);
  },
});
const sessionScreenshotAlias = defineCommand({ ...sessionScreenshot, meta: { name: "screenshot", description: "Alias of session verify" } });
const sessionPrFix = defineCommand({
  meta: { name: "pr-fix", description: "Show or set session PR auto-fix" },
  args: { session: { type: "positional" }, state: { type: "positional", required: false } },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    if (args.state && args.state !== "on" && args.state !== "off") throw new Error("Expected on or off");
    if (args.state) await setPrFix(id, args.state === "on", await loadConfig());
    console.log(`PR auto-fix is ${getSession(id)!.pr_fix_enabled ? "on" : "off"} for ${id}.`);
  },
});

const sessionJiraCheck = defineCommand({
  meta: { name: "jira-check", description: "Run Jira ticket checks now" },
  args: { session: { type: "positional", required: true }, "dry-run": { type: "boolean" }, force: { type: "boolean" } },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    const config = await loadConfig();
    if (!config.jira) throw new Error("Jira is not configured");
    try {
      if (!await jiraWatchPass(id, config, { dryRun: args["dry-run"], force: args.force })) throw new Error("A Jira check is already running");
      for (const ticket of listSessionJiraTickets(id)) console.log(`${ticket.key}: ${ticket.check_result ?? "not checked"} ${ticket.check_reason ?? ""}`);
    } finally { await closeJiraClient(); }
  },
});

const sessionPollPrs = defineCommand({
  meta: { name: "poll-prs", description: "Ask a session's PR watcher to poll now" },
  args: { session: { type: "positional", description: "Session id" } },
  async run({ args }) {
    const id = String(args.session);
    requireSession(id);
    const result = await triggerPrWatch(id, await loadConfig());
    switch (result.kind) {
      case "disabled": console.log(pc.yellow("PR watch is disabled")); break;
      case "inactive": console.log(pc.yellow(`${id} is not active`)); break;
      case "no-open-prs": console.log(pc.dim(`${id} has no open PRs (statuses refreshed)`)); break;
      case "signalled":
      case "started":
        console.log(pc.green(`polling PRs for ${id} · ${result.kind} watcher pid ${result.pid}`));
        break;
    }
  },
});

const sessionBoot = defineCommand({
  meta: { name: "boot", description: "Boot session worktrees" },
  args: { session: { type: "positional", required: true, description: "Session id" }, project: { type: "positional", required: false, description: "Projects (space-separated)" }, agent: { type: "string", description: "Worktree choices, comma-separated: project=agent,project=agent" }, steal: { type: "boolean", description: "Take locks held by other sessions" } },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    const agents: Record<string, string> = {};
    for (const pair of args.agent ? String(args.agent).split(",") : []) {
      const [project, agent, ...extra] = pair.split("=");
      if (!project || !agent || extra.length) throw new Error(`Invalid --agent entry: ${pair}`);
      agents[project] = agent;
    }
    const results = bootSession(await loadConfig(), id, { projects: args._.slice(1).map(String), agents, steal: args.steal, onProgress: message => console.error(message) });
    for (const result of results) console.error(`${result.project}: ${result.status}${result.holder ? ` (held by ${result.holder})` : ""}${result.error ? `: ${result.error}` : ""}`);
    if (results.some(r => r.status === "failed" || r.status === "locked")) process.exitCode = 1;
  },
});
const sessionUnboot = defineCommand({
  meta: { name: "unboot", description: "Stop session boots" },
  args: { session: { type: "positional", required: true }, project: { type: "positional", required: false, description: "Projects (space-separated)" } },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    const results = unbootSession(null, id, { projects: args._.slice(1).map(String) });
    for (const result of results) console.error(`${result.project}: ${result.error ?? "stopped"}`);
    if (results.some(r => r.status === "failed")) process.exitCode = 1;
  },
});
const sessionBootStatus = defineCommand({
  meta: { name: "list", description: "List session servers" },
  args: { session: { type: "positional", required: true }, probe: { type: "boolean" }, json: { type: "boolean" } },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    const servers = listSessionServers(await loadConfig(), id, { probe: args.probe });
    if (args.json) return console.log(JSON.stringify(servers, null, 2));
    for (const server of servers) {
      const glyph = { running: "●", booting: "◌", failed: "✖", down: "⚠", stopped: "○" }[server.state];
      const elapsed = server.startedAt ? `  up ${Math.max(0, Math.floor((Date.now() - Date.parse(server.startedAt)) / 60000))}m` : "";
      console.log(`${server.project}  ${glyph} ${server.state}${server.healthy == null ? "" : server.healthy ? "  ✓ healthy" : "  ✗ unhealthy"}${server.url ? `  ${server.url}` : ""}${server.agentId ? `  agent ${server.agentId}` : ""}${elapsed}${server.logPath ? `  log ${server.logPath}` : ""}${server.state === "failed" && server.error ? `  ${server.error.split("\n")[0]}` : ""}`);
      for (const worker of server.workers) console.log(`  ${worker.name}  ${worker.alive ? "● running" : "⚠ down"}  log ${worker.logPath}`);
    }
  },
});
const sessionOpenApp = defineCommand({
  meta: { name: "open", description: "Open session servers in the browser" },
  args: { session: { type: "positional", required: true }, project: { type: "positional", required: false } },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    const config = await loadConfig();
    const servers = listSessionServers(config, id).filter(s => s.state === "running" && s.url && (args.project ? s.project === String(args.project) : s.frontend));
    if (!servers.length) { console.error(args.project ? `${args.project} is not running or has no URL in ${id}` : `no running frontend servers in ${id}`); process.exitCode = 1; return; }
    for (const server of servers) { openUrl(server.url!); console.log(`${server.project} · ${server.url}`); }
  },
});
const serverRestart = defineCommand({
  meta: { name: "restart", description: "Restart session servers" },
  args: { session: { type: "positional", required: true }, project: { type: "positional", required: false }, steal: { type: "boolean" } },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    const results = restartServers(await loadConfig(), id, { projects: args._.slice(1).map(String), steal: args.steal, onProgress: message => console.error(message) });
    for (const r of results) console.error(`${r.project}: ${r.status}${r.error ? `: ${r.error}` : ""}`);
    if (results.some(r => r.status === "failed" || r.status === "locked")) process.exitCode = 1;
  },
});
const serverLogs = defineCommand({
  meta: { name: "logs", description: "Show a server log" },
  args: { session: { type: "positional", required: true }, project: { type: "positional", required: true }, worker: { type: "string" }, lines: { type: "string", alias: "n", default: "200" }, follow: { type: "boolean", alias: "f" } },
  async run({ args }) {
    const id = String(args.session); requireSession(id);
    const server = listSessionServers(await loadConfig(), id).find(s => s.project === String(args.project));
    const worker = args.worker ? server?.workers.find(w => w.name === args.worker) : undefined;
    if (args.worker && !worker) { console.error(`Unknown worker ${args.worker}. Valid workers: ${server?.workers.map(w => w.name).join(", ") || "none"}`); process.exitCode = 1; return; }
    const path = worker?.logPath ?? server?.logPath ?? bootLogPath(id, String(args.project));
    if (!existsSync(path)) { console.error(`No server log found at ${path}`); process.exitCode = 1; return; }
    if (!/^\d+$/.test(String(args.lines))) { console.error("--lines must be a non-negative integer"); process.exitCode = 1; return; }
    const child = spawn("tail", ["-n", String(args.lines), ...(args.follow ? ["-f"] : []), path], { stdio: "inherit" });
    await new Promise<void>(resolve => { child.on("error", error => { console.error(error.message); process.exitCode = 1; resolve(); }); child.on("exit", code => { if (code) process.exitCode = code; resolve(); }); });
  },
});
const sessionServers = defineCommand({ meta: { name: "servers", alias: "server", description: "Manage session servers" }, subCommands: { list: sessionBootStatus, boot: sessionBoot, stop: sessionUnboot, restart: serverRestart, logs: serverLogs, open: sessionOpenApp } });

// `default: "list"` makes bare `tack session` run the list subcommand.
// `alias: "sessions"` keeps the plural spelling working for `create`/`list`/
// `stop`/etc. (Bare `tack` routes to `create` instead — see `main` below.)
const session = defineCommand({
  meta: {
    name: "session",
    alias: "sessions",
    description: "Create sessions and manage them (resume, restart, show, servers, edit, context, retitle, poll-prs, review, screenshot, pr-fix, list, approve, archive, unarchive, hold, unhold, stop, delete)",
  },
  subCommands: { servers: sessionServers, server: sessionServers, boot: sessionBoot, unboot: sessionUnboot, "boot-status": sessionBootStatus, "open-app": sessionOpenApp, follow: sessionFollow, create: sessionCreate, resume: sessionResume, restart: sessionRestart, refresh: deprecatedSessionAction("refresh"), reconnect: deprecatedSessionAction("reconnect"), show: sessionShow, edit: sessionEdit, shell: sessionShell, discard: sessionDiscard, context: sessionContext, retitle: sessionRetitle, readme: sessionReadme, docs: sessionDocs, "poll-prs": sessionPollPrs, "jira-check": sessionJiraCheck, review: sessionReview, verify: sessionScreenshot, screenshot: sessionScreenshotAlias, "pr-fix": sessionPrFix, list: sessionsList, approve: sessionApprove, archive, unarchive, hold, unhold, stop, delete: del },
  default: "list",
});

const configPathCmd = defineCommand({
  meta: { name: "path", description: "Print the config file path" },
  run() {
    console.log(CONFIG_PATH);
  },
});

const configEdit = defineCommand({
  meta: { name: "edit", description: "Open the config in $EDITOR, then validate it" },
  async run() {
    ensureConfigExists();
    const before = currentConfigVersion();
    try {
      openInEditor(CONFIG_PATH);
    } catch (err) {
      console.error(pc.red(`Could not open an editor: ${(err as Error).message}`));
      console.error(pc.dim("Set $VISUAL or $EDITOR."));
      return process.exit(1);
    }
    if (currentConfigVersion() !== before) {
      const result = await formatConfigFile();
      if (result.formatted) console.log(pc.dim("Formatted with prettier"));
      else if (result.error) console.log(pc.dim(`Not formatted: ${result.error.split("\n")[0]}`));
    }
    // Validate right after editing so a typo surfaces now, not mid-run on the next
    // session — the same loud-at-load contract `loadConfig` already enforces.
    try {
      await loadConfig();
      console.log(pc.green("Config OK"));
    } catch (err) {
      if (err instanceof ConfigError) throw err;
      console.error(pc.red(`Config has errors: ${(err as Error).message}`));
      console.error(pc.dim(`Fix them with \`tack config edit\`.`));
      process.exit(1);
    }
  },
});

// `default: "path"` makes bare `tack config` print the path (see the note on `projects`).
const config = defineCommand({
  meta: { name: "config", description: "Show or edit the Tack config file (path, edit)" },
  subCommands: { path: configPathCmd, edit: configEdit },
  default: "path",
});

const dashboardView = defineCommand({
  meta: { name: "view", description: "Run one dashboard view in this terminal" },
  args: { name: { type: "positional", required: true, description: "sessions, prs, hold, inbox, insights, tickets, todos or remote" } },
  async run({ args }) {
    await runDashboardView(String(args.name));
  },
});

const dashboard = defineCommand({
  meta: { name: "dashboard", description: "Live dashboard of all sessions, agents, and PRs" },
  subCommands: { view: dashboardView },
  async run({ rawArgs }) {
    if (rawArgs[0] !== "view") await runDashboard();
  },
});

// citty has no native aliases; this hidden wrapper lets `tack dash` reuse the dashboard.
const dash = defineCommand({
  meta: { name: "dash", hidden: true, description: "Live dashboard of all sessions, agents, and PRs" },
  run: dashboard.run,
});

// Bare `tack` aliases `tack session create`. It can't just default to the
// `session` group — that defaults to `list`, and a group can't tell bare `tack`
// apart from an explicit `tack session`. So we point `main.default` at this
// hidden wrapper, which reuses `sessionCreate`'s args and run. `hidden` keeps a
// redundant top-level `create` out of the help listing.
const sessionCreateDefault = defineCommand({
  // The description mirrors `sessionCreate`'s; it's a literal rather than
  // `sessionCreate.meta.description` because citty types `.meta` as possibly-async,
  // so reaching into it here doesn't typecheck.
  meta: { name: "create", hidden: true, description: "Create a session: plan and coordinate agents for a problem" },
  args: sessionCreate.args,
  run: sessionCreate.run,
});

const prune = defineCommand({
  meta: {
    name: "prune",
    description: "Remove local tack/... branches and refs/tack-base refs left by deleted sessions (dry run unless --apply)",
  },
  args: {
    apply: { type: "boolean", description: "Delete the refs instead of listing them, then git worktree prune" },
    "include-unpushed": { type: "boolean", description: "Also delete branches holding commits that are on no remote" },
  },
  async run({ args }) {
    const config = await loadConfig();
    const known = new Set(listSessions(true).map(s => s.id));
    const apply = Boolean(args.apply);
    const results = pruneProjects(config.projects, known, { apply, includeUnpushed: Boolean(args["include-unpushed"]) });
    for (const line of formatPruneReport(results, apply)) console.log(line);
    if (results.some(r => r.error || r.failed.length)) process.exitCode = 1;
  },
});

const ops = defineCommand({
  meta: { name: "ops", description: "Open the Tack operations agent" },
  args: { restart: { type: "boolean", description: "Force a reload of the ops agent", default: false } },
  async run({ args }) { const outcome = await launchOps(await loadConfig(), args.restart); console.log(outcome.detached ? "Ops detached. Reopen with tack ops." : "Ops exited. Reopen with tack ops."); },
});

const todoList = defineCommand({
  meta: { name: "list", description: "List to-dos" },
  args: { done: { type: "boolean", description: "Show completed to-dos" } },
  run({ args }) {
    const completed = reconcileTodos();
    for (const t of completed) console.log(pc.dim(`Completed ${t.id}: ${t.completed_reason}`));
    const todos = listTodos({ includeDone: args.done }).filter(t => args.done ? Boolean(t.completed_at) : !t.completed_at);
    if (!todos.length) return console.log(pc.dim(args.done ? "No completed to-dos." : "No to-dos yet. Add one with tack todo add."));
    for (const t of todos) {
      let suffix = t.completed_at ? ` · ${t.completed_reason} · ${t.completed_at}` : "";
      if (!t.completed_at && t.session_id) {
        const status = todoSessionStatus({ session: getSession(t.session_id), agents: listAgents(t.session_id), prs: listSessionPrs(t.session_id) });
        const color = status.color as "gray" | "yellow" | "cyan";
        suffix = ` · ${t.session_id} ${pc[color](status.label)}`;
      }
      console.log(`${t.position}. ${pc.dim(t.id)} ${t.title}${suffix}`);
    }
  },
});
const todoAdd = defineCommand({ meta: { name: "add", description: "Add a to-do" }, args: { text: { type: "positional", required: false } }, run({ args }) {
  const body = args.text === undefined ? captureViaEditor("<!-- Enter a to-do. Save an empty file to cancel. -->\n") : String(args.text);
  if (!body?.trim()) return console.log("No to-do added.");
  const todo = createTodo(body); console.log(`Added ${todo.id}: ${todo.title}`);
} });
const todoMove = defineCommand({ meta: { name: "move", description: "Reorder a to-do" }, args: { ref: { type: "positional", required: true }, position: { type: "positional", required: true } }, run({ args }) {
  const todo = moveTodo(resolveTodoRef(String(args.ref)).id, Number(args.position)); console.log(`Moved ${todo.id} to ${todo.position}.`);
} });
const todoDone = defineCommand({ meta: { name: "done", description: "Complete a to-do" }, args: { ref: { type: "positional", required: true } }, run({ args }) {
  const todo = completeTodo(resolveTodoRef(String(args.ref)).id, "manual"); console.log(`Completed ${todo.id}.`);
} });
const todoPromote = defineCommand({ meta: { name: "promote", description: "Start a supervisor for a to-do" }, args: { ref: { type: "positional", required: true } }, async run({ args }) {
  const session = await promoteTodo(String(args.ref), await loadConfig());
  console.log(`Started ${session.id}. Attach with tack session resume ${session.id}; approve the plan in the tack dashboard Inbox.`);
} });
const todo = defineCommand({ meta: { name: "todo", alias: "todos", description: "Manage the global to-do list" }, subCommands: { list: todoList, add: todoAdd, move: todoMove, done: todoDone, promote: todoPromote }, default: "list" });

async function reportHostCheck(host: HostConfig): Promise<void> {
  console.log(pc.bold(`Checking ${host.name} (ssh ${host.ssh})`));
  const report = await preflightHost(host);
  for (const check of report.checks)
    console.log(`  ${check.ok ? pc.green("✔") : pc.red("✘")} ${check.label.padEnd(10)} ${check.detail}`);
  if (!report.ok) process.exitCode = 1;
}

const hostAdd = defineCommand({
  meta: { name: "add", description: "Add a remote Tack host to the config and check it (installs nothing)" },
  args: {
    name: { type: "positional", required: true, description: "Unique host name" },
    ssh: { type: "string", description: "SSH alias from ~/.ssh/config (default: the name)" },
    "remote-tack-home": { type: "string", description: "TACK_HOME on the remote host" },
    "remote-tack-bin": { type: "string", description: "Path to tack on the remote host" },
  },
  async run({ args }) {
    await requireConfig();
    const host: HostConfig = {
      name: args.name,
      ssh: args.ssh || args.name,
      ...(args["remote-tack-home"] ? { remoteTackHome: args["remote-tack-home"] } : {}),
      ...(args["remote-tack-bin"] ? { remoteTackBin: args["remote-tack-bin"] } : {}),
    };
    try {
      await addHostToConfig(CONFIG_PATH, host);
    } catch (error) {
      console.error(pc.red((error as Error).message));
      process.exit(1);
    }
    console.log(`Added host ${pc.cyan(host.name)} to ${pc.cyan(CONFIG_PATH)}`);
    await reportHostCheck(host);
  },
});

const hostCheck = defineCommand({
  meta: { name: "check", description: "Check a configured host over SSH (installs nothing)" },
  args: { name: { type: "positional", required: true, description: "Host name" } },
  async run({ args }) {
    const hosts = (await requireConfig()).hosts ?? [];
    const host = hosts.find((h) => h.name === args.name);
    if (!host) {
      console.error(pc.red(`Unknown host "${args.name}". Known: ${hosts.map((h) => h.name).join(", ") || "(none)"}`));
      process.exit(1);
    }
    await reportHostCheck(host);
  },
});

const serveStart = defineCommand({
  meta: { name: "start", description: "Print a readiness report, then run background duties in the background (the default)" },
  args: {
    check: { type: "boolean", description: "Print the readiness report and exit (status 1 when not ready)", default: false },
    foreground: { type: "boolean", description: "Stay in the foreground (for systemd, tmux, debugging)", default: false },
  },
  async run({ args }) {
    ensureStarterConfig();
    const code = await serveCommand(await loadConfig(), { check: args.check, foreground: args.foreground, loadConfig: () => loadConfig() });
    // Duties can leave detached children and clients holding the event loop.
    process.exit(code);
  },
});
const serveStop = defineCommand({
  meta: { name: "stop", description: "Stop the background tack host serve (SIGTERM, waits up to 30s)" },
  async run() { process.exit(await stopServe()); },
});
const serveStatusCmd = defineCommand({
  meta: { name: "status", description: "Show whether tack host serve is running" },
  run() { process.exit(serveStatus()); },
});
const serveReload = defineCommand({
  meta: { name: "reload", description: "Reload the config in the running tack host serve (SIGHUP)" },
  run() { process.exit(reloadServe()); },
});
const serveLogsCmd = defineCommand({
  meta: { name: "logs", description: "Show the tack host serve log" },
  args: { lines: { type: "string", alias: "n", default: "200" }, follow: { type: "boolean", alias: "f" } },
  async run({ args }) {
    if (!existsSync(SERVE_LOG)) { console.error(`No serve log found at ${SERVE_LOG}`); process.exitCode = 1; return; }
    if (!/^\d+$/.test(String(args.lines))) { console.error("--lines must be a non-negative integer"); process.exitCode = 1; return; }
    const child = spawn("tail", ["-n", String(args.lines), ...(args.follow ? ["-f"] : []), SERVE_LOG], { stdio: "inherit" });
    await new Promise<void>(resolve => { child.on("error", error => { console.error(error.message); process.exitCode = 1; resolve(); }); child.on("exit", code => { if (code) process.exitCode = code; resolve(); }); });
  },
});

// Bare `tack host serve` dispatches to `start` with its flags (see the note on `projects`).
const hostServe = defineCommand({
  meta: { name: "serve", description: "Host Tack on this box: print a readiness report, then run background duties until stopped (subcommands: stop, status, reload, logs)" },
  args: {
    check: { type: "boolean", description: "Print the readiness report and exit (status 1 when not ready)", default: false },
    foreground: { type: "boolean", description: "Stay in the foreground (for systemd, tmux, debugging)", default: false },
  },
  subCommands: { start: serveStart, stop: serveStop, status: serveStatusCmd, reload: serveReload, logs: serveLogsCmd },
  default: "start",
});

const host = defineCommand({
  meta: { name: "host", description: "Manage remote Tack hosts, or host Tack on this box (serve)" },
  subCommands: { add: hostAdd, check: hostCheck, serve: hostServe },
});

const gateCheckCommand = defineCommand({
  meta: { name: "check", description: "Check a tool call against pending run flags" },
  args: { sessionId: { type: "positional", required: false }, agentId: { type: "positional", required: false } },
  async run({ args }) {
    try {
      const result = gateCheck(await Bun.stdin.text(), args.sessionId, args.agentId);
      if (result.message) console.error(result.message);
      process.exitCode = result.code;
    } catch {
      console.error("gate error: action needs human approval");
      process.exitCode = 2;
    }
  },
});
const gate = defineCommand({ meta: { name: "gate", description: "Check agent tool calls" }, subCommands: { check: gateCheckCommand } });

const main = defineCommand({
  meta: { version: TACK_VERSION, name: "tack", description: "Runtime-neutral supervisor over Claude Code and Codex" },
  subCommands: {
    init,
    gate,
    todo,
    host,
    ops,
    runtimes,
    projects,
    models,
    roles,
    config,
    session,
    projection,
    create: sessionCreateDefault,
    agent,
    cost,
    dashboard,
    dash,
    prune,
  },
  // Bare `tack` (no subcommand) creates a session — `tack session create`.
  default: "create",
});

// Hidden subcommands (bypass citty). The MCP servers speak their protocol over
// stdout, so they must run with no banners or stray prints.
const hidden = process.argv[2];
try {
if (hidden === "__mcp") {
  const [, , , sessionId, agentId] = process.argv;
  await runCoordinationServer(sessionId!, agentId!);
} else if (hidden === "__remote-mcp") {
  await runRemoteServer();
} else if (hidden === "__pre-gateway-env") {
  process.stdout.write(preGatewayEnv());
} else if (hidden === "__ops-mcp") {
  await runOpsServer({ cli: main });
} else if (hidden === "__supervisor-mcp") {
  const [, , , sessionId] = process.argv;
  await runSupervisorServer(sessionId!);
} else if (hidden === "__restore-screenshot-servers") {
  const [, , , sessionId, agentId] = process.argv;
  try { restoreDisplaced(await loadConfig(), sessionId!, agentId!); } catch (error) { if (error instanceof ConfigError) throw error; }
} else if (hidden === "__screenshot-session") {
  const [, , , , agentId] = process.argv;
  try { process.exitCode = (await runScreenshotSession(await loadConfig(), agentId!)).code; }
  catch (error) { console.error((error as Error).message); process.exitCode = 1; }
} else if (hidden === "__screenshot-url-guard") {
  let raw = "";
  try { raw = await Bun.stdin.text(); } catch { /* Empty input denies. */ }
  const decision = screenshotUrlGuardDecision(raw);
  if (decision) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } }));
  process.exit(0);
} else if (hidden === "__run-agent") {
  const [, , , agentId] = process.argv;
  const config = await loadConfig();
  await runAgentToCompletion(agentId!, config, { resume: process.argv[4] === "--resume", preflight: decodePreflight(process.env.TACK_RUNNER_PREFLIGHT) });
} else if (hidden === "__run-supervisor") {
  const [, , , sessionId, mode] = process.argv;
  const config = await loadConfig();
  await runSupervisorToCompletion(sessionId!, mode === "resume" ? "resume" : "fresh", config);
} else if (hidden === "__monitor") {
  const [, , , sessionId] = process.argv;
  await runMonitor(sessionId!, await loadConfig());
  process.exit(0);
} else if (hidden === "__watch-jira") {
  const [, , , sessionId] = process.argv;
  await runJiraWatcher(sessionId!, await loadConfig());
  process.exit(0);
} else if (hidden === "__watch-prs") {
  // The session's detached PR watcher (spawned by `spawnPrWatcher`): polls open PRs,
  // spawns fix agents, pushes + replies. Exits on its own when nothing is left to watch.
  const [, , , sessionId] = process.argv;
  const config = await loadConfig();
  await runPrWatcher(sessionId!, config);
  process.exit(0);
} else if (hidden === "__projection-run") {
  const args = process.argv.slice(3);
  try {
    const { warning } = await executeProjectionRun(await loadConfig(), args);
    if (warning) console.error(`projection-run ${args.join(" ")}: ${warning}`);
  }
  catch (err) { if (err instanceof ConfigError) throw err; console.error(`projection-run ${args.join(" ")}: ${(err as Error).message}`); }
} else if (hidden === "__title-session") {
  // Detached auto-titler (spawnSessionTitler). Best-effort: stdio is title.runner.log,
  // so a failure is logged there and never surfaces to the session.
  const [, , , sessionId] = process.argv;
  try {
    const config = await loadConfig();
    await generateSessionTitle(config, sessionId!);
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    console.error(`title-session ${sessionId}: ${(err as Error).message}`);
  }
} else if (hidden === "__summarize-inbox") {
  const sessionId = process.argv[3];
  try { await generateInboxSummary(await loadConfig(), sessionId!); }
  catch (err) { if (err instanceof ConfigError) throw err; console.error(`summarize-inbox ${sessionId}: ${(err as Error).message}`); }
} else if (hidden === "__approve-prompt") {
  // Only the harness runs this on submitted prompts. Fail open so malformed input
  // or a missing session never interrupts ordinary chat or leaks junk to stdout.
  // Every piece of context (approval, command outcome, auto-link note) is collected
  // and written as ONE hookSpecificOutput object: two JSON writes aren't valid output.
  const context: string[] = [];
  try {
    const sessionId = process.argv[3];
    const input = JSON.parse(await Bun.stdin.text());
    const prompt: string | null = typeof input?.prompt === "string" ? input.prompt : null;
    if (sessionId && prompt !== null) {
      try { markSessionFirstPrompt(sessionId); } catch { /* best-effort */ }
      setSupervisorTurnStartedAt(sessionId, new Date().toISOString());
      // The human replied, so an open question is answered. A pending plan keeps
      // its own lifecycle (elicitation / /approve), so only "question" clears here.
      clearSessionAwaitingInputFor(sessionId, "question");
      clearSessionAwaitingInputFor(sessionId, "error");
      // A typed prompt after a dialog means the human said No or pressed Esc.
      try { clearPermissionPrompt(sessionId); } catch { /* best-effort */ }
    }
    if (sessionId && prompt !== null && isApprovePrompt(prompt)) {
      approveSessionPlan(sessionId);
      context.push("The human approved the plan via /approve; plan_approved_at is set. Proceed to spawn agents.");
    }
    const command = prompt !== null ? parseSupervisorCommand(prompt) : null;
    if (sessionId && command) {
      let outcome: string;
      try {
        if (command.kind === "review") {
          if (!command.persona) throw new Error("Usage: /review <persona> [focus…]");
          const review = startRemoteReview(await loadConfig(), sessionId, { persona: command.persona, prompt: command.prompt });
          outcome = `Started review agent(s) ${review.reviews.map(r => r.agentId).join(", ")} for PR(s) ${review.reviews.map(r => `#${r.number}`).join(", ")}.`;
        } else {
          if (command.value && command.value !== "on" && command.value !== "off") throw new Error("Usage: /pr-fix [on|off]");
          if (!getSession(sessionId)) throw new Error(`Unknown session ${sessionId}`);
          if (command.value) await setPrFix(sessionId, command.value === "on", await loadConfig());
          outcome = `PR auto-fix is ${getSession(sessionId)!.pr_fix_enabled ? "on" : "off"}.`;
        }
      } catch (err) { if (err instanceof ConfigError) throw err; outcome = `Command failed: ${(err as Error).message}`; }
      context.push(`${outcome} Already done by Tack; report it, don't redo it.`);
    }
    // Title before the (slower) auto-link step.
    try { if (sessionId && prompt !== null) titleFromFirstPrompt(sessionId, prompt); } catch { /* best-effort */ }
    // Auto-link PR URLs the human pasted, so adoption doesn't hinge on the model
    // calling link_pr. Config is loaded only when there's a URL to link; the whole
    // step is time-boxed so a slow `gh` can't hold the prompt hostage.
    if (sessionId && prompt !== null && autoLinkablePrompt(prompt) && extractPrUrls(prompt).length && getSession(sessionId)) {
      try {
        const config = await loadConfig();
        if (config.autoLinkPrs) {
          const note = autoLinkNote(await autoLinkPromptPrs({
            sessionId, config, prompt, deadlineMs: Date.now() + AUTO_LINK_BUDGET_MS,
          }));
          if (note) context.push(note);
        }
      } catch (error) { if (error instanceof ConfigError) throw error; /* best-effort; the supervisor can still call link_pr */ }
    }
    if (sessionId && prompt !== null && getSession(sessionId)) {
      const scan = autoLinkablePrompt(prompt) && /https?:\/\//i.test(prompt);
      let config: Awaited<ReturnType<typeof loadConfig>> | null = null;
      if (scan) try { config = await loadConfig(); } catch (error) { if (error instanceof ConfigError) throw error; /* auto-linking needs config; announcing doesn't */ }
      const note = promptDocumentsNote({ sessionId, config: config ?? { autoLinkDocuments: false }, prompt: config ? prompt : null });
      if (note) context.push(note);
    }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    // Approval and titling are best-effort; never block the human's prompt.
  }
  if (context.length) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context.join("\n\n") },
    }));
  }
  process.exit(0);
} else if (hidden === "__turn-error") {
  const sessionId = process.argv[3];
  try { if (sessionId) setSupervisorTurnStartedAt(sessionId, null); } catch {}
  try {
    const message = turnErrorMessage(await Bun.stdin.text());
    if (sessionId) setSessionAwaitingInputIfFree(sessionId, "error", { kind: "error", message });
  } catch {}
  process.exit(0);
} else if (hidden === "__turn-end") {
  // Stop / idle_prompt hook. Always clears the turn flag; on Stop, a final message
  // that ends in a question also marks the session awaiting the human's answer.
  // Best-effort and silent: empty or malformed stdin just skips the question check.
  const sessionId = process.argv[3];
  try { if (sessionId) setSupervisorTurnStartedAt(sessionId, null); } catch { /* best-effort hook */ }
  try {
    const raw = await Bun.stdin.text();
    const input = raw.trim() ? JSON.parse(raw) : null;
    // idle_prompt (Notification) never touches the awaiting flag: it fires while
    // the human is still reading, and must not clear a question or plan.
    if (sessionId && input?.hook_event_name === "Stop") {
      clearPermissionPrompt(sessionId);
      clearSessionAwaitingInputFor(sessionId, "error");
      const text = finalAssistantText(input);
      if (text && endsWithQuestion(text)) {
        setSessionAwaitingInputIfFree(sessionId, "question", { kind: "text", message: text.slice(0, 20000) });
        try { spawnInboxSummarizer(sessionId); } catch {}
      }
    }
  } catch { /* best-effort hook */ }
  process.exit(0);
} else if (hidden === "__await-input") {
  // Silent PreToolUse / PostToolUse hook around the native question tool:
  // `__await-input <id> <reason>` marks the session awaiting (never overwriting a
  // different reason, e.g. a pending plan); `--clear` clears only that reason.
  // Reason "permission" also maintains the marker file the PostToolUse guard checks.
  // Prints nothing so it can't affect the tool's permission decision.
  try {
    const [, , , sessionId, reason, flag] = process.argv;
    const raw = flag === "--clear" ? "" : await Bun.stdin.text().catch(() => "");
    if (sessionId && reason === PERMISSION_REASON) {
      if (flag === "--clear") clearPermissionPrompt(sessionId);
      else {
        markPermissionPrompt(sessionId, parseAwaitingDetail(raw, "permission"));
        try { spawnInboxSummarizer(sessionId); } catch {}
      }
    } else if (sessionId && reason) {
      if (flag === "--clear") clearSessionAwaitingInputFor(sessionId, reason);
      else {
        setSessionAwaitingInputIfFree(sessionId, reason, parseAwaitingDetail(raw, "ask"));
        try { spawnInboxSummarizer(sessionId); } catch {}
      }
    }
  } catch { /* best-effort hook; never block the question */ }
  process.exit(0);
} else if (hidden === "__projection-published" || hidden === "__readme-published") {
  try {
    const result = projectionPublishedDecision(await Bun.stdin.text(), process.argv[3]!, process.argv[4]!);
    if (result.additionalContext) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: result.additionalContext } }));
  } catch {}
  process.exit(0);
} else if (hidden === "__guard-write") {
  let raw = "";
  try { raw = await Bun.stdin.text(); } catch { /* Empty input denies. */ }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      ...writeGuardDecision(raw, process.argv.slice(3)),
    },
  }));
} else if (hidden === "__await-plan") {
  // Mark the session awaiting the human's elicitation decision, without a prompt.
  const [, , , sessionId] = process.argv;
  try {
    const raw = await Bun.stdin.text();
    if (sessionId) {
      setSessionAwaitingInput(sessionId, "plan", parseAwaitingDetail(raw, "plan"));
      try { spawnInboxSummarizer(sessionId); } catch {}
    }
  } catch {
    try { if (sessionId) setSessionAwaitingInput(sessionId, "plan"); } catch {}
  }
} else {
  if (process.argv.length === 2 && process.env.TACK_RETURN_TO === "dashboard") {
    let detail = "";
    try {
      const agent = process.env.TACK_WORKSPACE_ID ? getAgent(process.env.TACK_WORKSPACE_ID) : undefined;
      if (agent) detail = ` (${workspaceLabel(agent, listSessionPrs(agent.session_id))} · ${agent.project_name})`;
    } catch {}
    console.error(`You're in a tack workspace shell${detail}. exit (or C-b d) to return to the dashboard.`);
    process.exit(1);
  }
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    if (args[0] instanceof ConfigError) originalError(args[0].message);
    else originalError(...args);
  };
  try { await runMain(main); } finally { console.error = originalError; }
}
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
