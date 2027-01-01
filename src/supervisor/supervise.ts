import { mountedConnectionServers } from "../config/load";
import { mountStdioServers } from "../remote/stdio-server";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LOGS_DIR, sessionDocumentsDir, supervisorCwd, supervisorArtifactsDir } from "../paths";
import type { Model, TackConfig } from "../config/schema";
import type { RunOptions } from "../runtimes/types";
import { modelForRole, resolveModel } from "../config/load";
import {
  approveSessionPlan,
  createSession,
  getSession,
  setSessionCost,
  setSupervisorCodeVersion,
  setSupervisorConfigVersion,
  setSupervisorTurnStartedAt,
  setSessionUsage,
  setSessionResumeRef,
  setSessionRoutedModel,
  stampSessionHeartbeat,
  stampSessionSeen,
  type SessionRow,
} from "../db";
import {
  costFromPricing,
  routedPricing,
  billingSource,
  pricingFor,
  priceRoutedUsage,
  resolveModelRuntime,
  selectRuntime,
  type AgentEvent,
} from "../runtimes";
import { checkGatewaySupervisor, launchArgv } from "../runtimes/gateway";
import { currentCodeVersion, currentConfigVersion } from "../process/version";
import { selfCommand } from "../process/self";
import { uuid } from "../util/id";
import {
  SUPERVISOR_APPROVAL_PROMPT,
  SUPERVISOR_APPROVAL_TOOLS,
  SUPERVISOR_ALWAYS_APPROVAL_TOOLS,
  SUPERVISOR_MCP_NAME,
  SUPERVISOR_TOOL_TIMEOUT_SEC,
  SUPERVISOR_PLAN_APPROVAL_TOOL,
} from "../mcp/supervisor-server";
import { supervisorPromptPath } from "./prompt";
import { PERMISSION_REASON, guardOnPermissionMarker } from "./permission-prompt";
import { buildSupervisorContext } from "./context";
import { promptWithAutoLinks } from "../session/auto-link-prs";
import { ensureSessionMonitorQuietly } from "../monitor/runner";
import { sessionSnapshotsRoot } from "../worktree/worktree";
import {
  tmuxAttachArgs,
  tmuxAvailable,
  tmuxClientEnv,
  tmuxEnsureSession,
  tmuxHasSession,
  tmuxSessionName,
  tmuxSetStatusHint,
} from "../session/tmux";

export { writeSupervisorPrompt } from "./prompt";

/**
 * Creates the session row for a new supervisor run and pins the model/runtime it
 * will use. Split out from the run loop so the foreground path and the detached
 * background runner start from an identical, already-persisted session — and so
 * the caller has the id to print (or spawn a runner against) before any work.
 */
export function createSupervisorSession(problem: string, config: TackConfig, model = modelForRole(config, "supervisor"), clientRequestId?: string): SessionRow {
  return createSession({
    // The truncated prompt is only a stand-in until the summary model's title lands
    // (`src/session/title.ts`). Without a seed, the prompt-submit hook installs
    // the stand-in and starts the titler when the human submits their first ask.
    title: problem.trim() ? problem.slice(0, 80) : null,
    clientRequestId,
    supervisorModel: model.key,
    runtime: model.runtime,
  });
}

/**
 * Runs the supervisor for a problem: creates a session, launches the pinned
 * supervisor runtime read-only with its tool server mounted, and streams its
 * planning/coordination events. The supervisor delegates all edits to agents via
 * its tools; here we just persist its (cumulative) cost and resume handle.
 */
export async function* supervise(
  problem: string,
  config: TackConfig,
): AsyncGenerator<AgentEvent, SessionRow> {
  const session = createSupervisorSession(problem, config);
  return yield* superviseExisting(session, problem, config);
}

/** Runs a fresh supervisor turn on an already-created session (see `supervise`). */
async function* superviseExisting(
  session: SessionRow,
  problem: string,
  config: TackConfig,
): AsyncGenerator<AgentEvent, SessionRow> {
  const model = resolveModel(config, session.supervisor_model!);
  return yield* runSupervisor({ session, model, prompt: problem, resume: false, config });
}

/**
 * Continues an existing supervisor session with a follow-up prompt, resuming the
 * pinned runtime's conversation (so it keeps its plan, spawned agents, and shared
 * context) rather than starting fresh. Requires the session to have a stored
 * `resume_ref` — i.e. its first run reached the point of emitting a session id.
 */
export async function* resumeSupervise(
  sessionId: string,
  followup: string,
  config: TackConfig,
): AsyncGenerator<AgentEvent, SessionRow> {
  const session = getSession(sessionId);
  if (!session) throw new Error(`Unknown session ${sessionId}`);
  if (!session.resume_ref)
    throw new Error(`Session ${sessionId} has no resume handle yet — it never got far enough to follow up on.`);
  if (!session.supervisor_model)
    throw new Error(`Session ${sessionId} has no recorded supervisor model.`);
  const model = resolveModel(config, session.supervisor_model);
  return yield* runSupervisor({
    session,
    model,
    prompt: followup,
    resume: true,
    sessionRef: session.resume_ref,
    config,
  });
}

/**
 * The shared supervisor run loop: mounts the tool server read-only, streams the
 * runtime's events, and persists cost + resume handle. Fresh runs pre-assign a
 * claude session id; resumed runs pass the stored one through with `resume`.
 */
async function* runSupervisor(opts: {
  session: SessionRow;
  model: ReturnType<typeof modelForRole>;
  prompt: string;
  resume: boolean;
  sessionRef?: string;
  config: TackConfig;
}): AsyncGenerator<AgentEvent, SessionRow> {
  const { session, model, prompt, resume, config } = opts;
  stampSessionHeartbeat(session.id, process.pid);
  ensureSessionMonitorQuietly(session.id, config);
  setSupervisorCodeVersion(session.id, currentCodeVersion());
  setSupervisorConfigVersion(session.id, currentConfigVersion());
  setSupervisorTurnStartedAt(session.id, null);

  const contextFile = buildSupervisorContext(session.id, config);
  const supervisorMcp = selfCommand(["__supervisor-mcp", session.id]);
  const runtime = selectRuntime(model.runtime);
  const resolved = resolveModelRuntime(config, model); // verifies version pin

  const cwd = supervisorCwd(session.id);
  mkdirSync(cwd, { recursive: true });
  const logPath = join(LOGS_DIR, session.id, "supervisor.log");
  // Read access is limited to this session's snapshot worktrees (populated by the
  // `sync_projects` tool with each project's fresh default branch) — never the
  // user's own checkouts, which may be stale or on an unrelated branch. The root is
  // created up front so the grant is valid before the first sync.
  const addDirs = supervisorAddDirs(session.id, config);
  // Fresh claude (and grok) runs pre-assign a session id to adopt; resumed runs
  // pass the stored one back through. Codex can't pre-assign, so a fresh run has none.
  const sessionRef = resume ? opts.sessionRef : model.runtime !== "codex" ? uuid() : undefined;

  // No prompt hook runs headless, so PR URLs in the prompt are auto-linked here and
  // the supervisor is told what was linked (see src/session/auto-link-prs.ts).
  const runPrompt = await promptWithAutoLinks({ sessionId: session.id, config, prompt });

  let lastCost = 0;
  for await (const ev of runtime.run({
    routedPricing: (id) => routedPricing(id, config.models, billingSource(model)),
    prompt: runPrompt,
    cwd,
    model,
    bin: resolved.bin,
    readOnly: true,
    disallowShell: true,
    addDirs,
    resume,
    sessionRef,
    contextFile,
    mcpServers: [
      { name: "tack-supervisor", command: supervisorMcp.command, args: supervisorMcp.args, toolTimeoutSec: SUPERVISOR_TOOL_TIMEOUT_SEC },
      // Extra user-configured servers (e.g. JIRA) the supervisor reads to plan.
      ...mountStdioServers(config, mountedConnectionServers(config)),
    ],
    logPath,
  })) {
    if (ev.type === "session") setSessionResumeRef(session.id, ev.ref);
    else if (ev.type === "usage") {
      // Latest figure wins, just like cost: Claude result usage and modern Codex
      // turn usage cover this invocation (also on resume); legacy Codex may emit
      // running totals. Adding to stored usage would mix those semantics.
      setSessionUsage(session.id, ev);
    } else if (ev.type === "routed") {
      setSessionRoutedModel(session.id, ev.model);
    } else if (ev.type === "cost") {
      lastCost = ev.usd; // overwrite with the runtime's latest figure
      setSessionCost(session.id, lastCost);
    }
    yield ev;
  }

  return getSession(session.id)!;
}

/** Session snapshots and stored documents, created up front so the read grants are valid before first use. */
export function supervisorOwnedDirs(sessionId: string): string[] {
  const dirs = [sessionSnapshotsRoot(sessionId), sessionDocumentsDir(sessionId)];
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  return dirs;
}

export function supervisorAddDirs(sessionId: string, config: Pick<TackConfig, "readAllowlist">): string[] {
  return [...supervisorOwnedDirs(sessionId), ...config.readAllowlist];
}

/** Interactive read grants: every Tack-owned dir is pre-trusted; user-configured allowlist entries never are. */
export function interactiveSupervisorDirs(
  sessionId: string,
  config: Pick<TackConfig, "readAllowlist">,
): Pick<RunOptions, "addDirs" | "trustedDirs"> {
  return { addDirs: supervisorAddDirs(sessionId, config), trustedDirs: supervisorOwnedDirs(sessionId) };
}

/** Arguments for the silent hook that marks a presented plan as awaiting input. */
export function awaitPlanHookArgs(sessionId: string): string[] {
  return ["__await-plan", sessionId];
}

/** Arguments for the silent hooks that mark / clear a native question
 * (`AskUserQuestion`) as awaiting the human's answer. */
export function awaitQuestionHookArgs(sessionId: string): string[] {
  return ["__await-input", sessionId, "question"];
}
export function answeredQuestionHookArgs(sessionId: string): string[] {
  return ["__await-input", sessionId, "question", "--clear"];
}

/** Arguments for the silent hooks that mark / clear a native permission dialog. */
export function permissionPromptHookArgs(sessionId: string): string[] {
  return ["__await-input", sessionId, PERMISSION_REASON];
}
export function permissionResolvedHookArgs(sessionId: string): string[] {
  return ["__await-input", sessionId, PERMISSION_REASON, "--clear"];
}

/**
 * Runs the supervisor as an attended, interactive session: launches the pinned
 * runtime's real TUI (claude / codex) with the SAME read-only, delegate-only
 * posture as the headless supervisor — no edit tools, only the
 * `tack-supervisor` MCP tools, the supervisor context, and read access to the
 * projects. The runtime owns the terminal, so unlike `supervise` there is no event
 * stream to persist; instead we pre-persist the resume handle up front and recover
 * the session's cost from the runtime's transcript whenever the attach client returns.
 *
 * `resume` continues an existing session's conversation (its stored `resume_ref`);
 * a fresh run pre-assigns a claude session id so its resume handle and transcript
 * path are known before launch.
 *
 * When tmux is available the TUI is launched inside a `tack-<sessionId>` tmux
 * session so it can be left parked and reattached (see ./tmux and `attachSupervisor`).
 * The returned `detached` flag says which way the client exited: `true` means the
 * user detached and the supervisor is still running (still on its prompt), `false`
 * means the TUI genuinely exited. Cost is recovered from the transcript either way,
 * so a parked session reports its cost so far; later recoveries overwrite it.
 */
export async function superviseInteractive(opts: {
  session: SessionRow;
  prompt: string;
  resume: boolean;
  config: TackConfig;
  park?: boolean;
}): Promise<{ code: number; detached: boolean }> {
  const { session, resume, config } = opts;
  if (!session.supervisor_model) throw new Error(`Session ${session.id} has no recorded supervisor model.`);
  if (resume && !session.resume_ref)
    throw new Error(`Session ${session.id} has no resume handle yet — it never got far enough to follow up on.`);
  const model = resolveModel(config, session.supervisor_model);
  stampSessionHeartbeat(session.id, process.pid);
  ensureSessionMonitorQuietly(session.id, config);
  setSupervisorCodeVersion(session.id, currentCodeVersion());
  setSupervisorConfigVersion(session.id, currentConfigVersion());
  setSupervisorTurnStartedAt(session.id, null);

  const artifactsDir = supervisorArtifactsDir(session.id);
  mkdirSync(artifactsDir, { recursive: true });
  const pagesUnavailable = Boolean(model.gateway);
  const contextFile = buildSupervisorContext(session.id, config, pagesUnavailable ? { pagesUnavailable } : { artifactsDir });
  const supervisorMcp = selfCommand(["__supervisor-mcp", session.id]);
  const runtime = selectRuntime(model.runtime);
  const resolved = resolveModelRuntime(config, model); // verifies version pin
  checkGatewaySupervisor(model);
  // Runtimes with a prompt hook auto-link PR URLs there (including the seed, which
  // is submitted like any prompt), so only hookless ones link the seed up front.
  const prompt = !runtime.supportsUserPromptHook && opts.prompt.trim()
    ? await promptWithAutoLinks({ sessionId: session.id, config, prompt: opts.prompt })
    : opts.prompt;

  // Attended Claude sessions start gated and obtain human approval through
  // elicitation. Other runtimes start approved and use their own interaction.
  const usesPlanHook = model.runtime === "claude";
  // Mark the session awaiting input before the handler presents its form.
  const awaitHook = usesPlanHook
    ? selfCommand(awaitPlanHookArgs(session.id))
    : undefined;
  if (!usesPlanHook) approveSessionPlan(session.id);

  // The human is now looking at this session (creating/resuming it), so anything
  // that finished before this turn counts as seen.
  stampSessionSeen(session.id);

  const cwd = supervisorCwd(session.id);
  mkdirSync(cwd, { recursive: true });
  // Read access is limited to this session's snapshot worktrees (fresh default-branch
  // checkouts made by `sync_projects`), not the user's possibly-stale checkouts; see
  // `runSupervisor`.
  const { addDirs, trustedDirs } = interactiveSupervisorDirs(session.id, config);
  // Fresh claude runs pre-assign a session id so the resume handle + transcript
  // path are known before launch; resumed runs pass the stored one back. Codex
  // can't pre-assign, so a fresh run has none (its id is recovered afterwards).
  const sessionRef = resume ? session.resume_ref! : model.runtime !== "codex" ? uuid() : undefined;
  // Persist the resume handle up front so a follow-up (or the dashboard) works even
  // if the user closes the TUI abruptly. Codex has no id yet — see below.
  if (sessionRef) setSessionResumeRef(session.id, sessionRef);

  const runOpts: RunOptions = {
    prompt,
    cwd,
    model,
    bin: resolved.bin,
    readOnly: true,
    disallowShell: true,
    addDirs,
    trustedDirs,
    ...(pagesUnavailable ? {} : { writableDirs: [artifactsDir], writeGuard: selfCommand(["__guard-write", artifactsDir]) }),
    resume,
    sessionRef,
    contextFile,
    mcpServers: [
      { name: SUPERVISOR_MCP_NAME, command: supervisorMcp.command, args: supervisorMcp.args, toolTimeoutSec: SUPERVISOR_TOOL_TIMEOUT_SEC },
      // Extra user-configured servers (e.g. JIRA); auto-allowed like the Tack server
      // so their read calls don't each raise a prompt (see interactiveCommand).
      ...mountStdioServers(config, mountedConnectionServers(config)),
    ],
    planApprovalTool: awaitHook ? SUPERVISOR_PLAN_APPROVAL_TOOL : undefined,
    onPlanPresented: awaitHook ? { command: awaitHook.command, args: awaitHook.args } : undefined,
    // Claude only (like the plan hook): flag native questions as needing input.
    onQuestionAsked: usesPlanHook ? selfCommand(awaitQuestionHookArgs(session.id)) : undefined,
    onQuestionAnswered: usesPlanHook ? selfCommand(answeredQuestionHookArgs(session.id)) : undefined,
    onPagePublished: usesPlanHook && !pagesUnavailable ? selfCommand(["__projection-published", session.id, artifactsDir]) : undefined,
    onPermissionPrompt: usesPlanHook ? selfCommand(permissionPromptHookArgs(session.id)) : undefined,
    onPermissionResolved: usesPlanHook
      ? guardOnPermissionMarker(session.id, selfCommand(permissionResolvedHookArgs(session.id)))
      : undefined,
    onUserPrompt: selfCommand(["__approve-prompt", session.id]),
    onTurnEnd: selfCommand(["__turn-end", session.id]),
    onTurnError: selfCommand(["__turn-error", session.id]),
    // With auto-open off, keep opening a PR behind an explicit per-call human ok even
    // after plan approval. With it on (default), open_pr rides the server-wide allow.
    approvalTools: [...SUPERVISOR_ALWAYS_APPROVAL_TOOLS, ...(config.autoOpenPrs ? [] : SUPERVISOR_APPROVAL_TOOLS)],
    approvalPrompt: SUPERVISOR_APPROVAL_PROMPT,
    approvalPrompts: Object.fromEntries(SUPERVISOR_ALWAYS_APPROVAL_TOOLS.map((tool) => [tool, "Post these comments on the PR?"])),
    logPath: join(LOGS_DIR, session.id, "supervisor.log"),
  };
  const spec = runtime.interactiveCommand(runOpts);

  // Pre-record trust (and the read-only MCP auto-allow) for the freshly-created
  // session cwd so the runtime's TUI doesn't stop to ask before it can start, or on
  // each supervisor tool call (see Runtime.prepareInteractive).
  runtime.prepareInteractive?.(runOpts);

  // Launch inside tmux when it's available so the session can be detached and
  // reattached with its live state intact: create it detached (with a status-bar
  // hint), then attach in the foreground. Otherwise spawn the TUI directly (still
  // fully usable, just not leaveable-and-returnable).
  const tmuxName = tmuxSessionName(session.id);
  const useTmux = tmuxAvailable() && tmuxEnsureSession(session.id, cwd, spec);
  // Bulk refresh parks only when tmux creation succeeds; never fall back to an attended spawn.
  if (opts.park) return { code: useTmux ? 0 : 1, detached: useTmux };
  const [command, args] = useTmux
    ? (["tmux", tmuxAttachArgs(tmuxName)] as const)
    : (([bin, ...args]) => [bin!, args] as const)(launchArgv(spec));

  const proc = Bun.spawn([command, ...args], {
    cwd,
    // Under tmux the pane already carries spec.env (applied at create); the attach
    // client needs $TMUX stripped for nesting and its own source id for prefix B.
    env: useTmux ? { ...tmuxClientEnv(), TACK_ATTACHED_SESSION: session.id } : { ...process.env, ...spec.env },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;

  // A tmux client exits 0 both when the user detaches and when the TUI truly quits;
  // the session's survival is the discriminator — detach leaves it alive, quitting
  // tears it down. Non-tmux runs can only truly exit.
  const detached = useTmux && tmuxHasSession(tmuxName);
  recoverSupervisorCost({ session, model, cwd, sessionRef, models: config.models });

  return { code, detached };
}

/**
 * Reattaches to a parked supervisor's tmux session, handing the caller's terminal
 * back to the still-running TUI (right where they left it — e.g. a pending plan
 * approval). Returns `alive: false` when there's no live tmux session to attach to
 * (it exited, tmux isn't installed, or this session never ran interactively) so the
 * caller can point the user at `--resume` instead. As with the initial launch,
 * `detached` distinguishes leaving again from a real exit; cost is recovered on
 * either.
 */
export async function attachSupervisor(
  sessionId: string,
  config: TackConfig,
): Promise<{ code: number; detached: boolean; alive: boolean }> {
  if (!tmuxAvailable()) return { code: 0, detached: false, alive: false };
  const name = tmuxSessionName(sessionId);
  if (!tmuxHasSession(name)) return { code: 0, detached: false, alive: false };

  // Rejoining the live supervisor = the human is looking at this session again.
  stampSessionSeen(sessionId);

  // Refresh the detach hint for how we're attaching now — nested (inside tmux) vs
  // not — since this session may have been created in the other context.
  tmuxSetStatusHint(sessionId);
  const proc = Bun.spawn(["tmux", ...tmuxAttachArgs(name)], {
    env: { ...tmuxClientEnv(), TACK_ATTACHED_SESSION: sessionId },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;

  const detached = tmuxHasSession(name);
  recoverSupervisorCostById(sessionId, config);
  return { code, detached, alive: true };
}

/**
 * Recover cost for a session by id, if it has an interactive supervisor. Used when
 * the human leaves a supervisor (detach, exit, or a prefix N / B / R hand-off).
 */
export function recoverSupervisorCostById(sessionId: string, config: TackConfig): void {
  const session = getSession(sessionId);
  if (!session?.supervisor_model) return;
  recoverSupervisorCost({
    session,
    model: resolveModel(config, session.supervisor_model),
    cwd: supervisorCwd(sessionId),
    sessionRef: session.resume_ref ?? undefined,
    models: config.models,
  });
}

/**
 * Prefix N / B / R hand off from an attached supervisor to a nested `tack session`
 * command, leaving the source session parked; recover its cost first. Best-effort.
 */
export function recoverAttachedSessionCost(config: TackConfig, env: NodeJS.ProcessEnv = process.env): void {
  const id = env.TACK_ATTACHED_SESSION;
  if (!id) return;
  try {
    recoverSupervisorCostById(id, config);
  } catch {
    /* best-effort: never block the nested command */
  }
}

/**
 * Recover cost from the runtime's interactive transcript and persist it. The
 * figures are cumulative, so they overwrite rather than add to stored values. For
 * codex, whose id we couldn't pre-assign, recovery falls back to the newest rollout
 * under this cwd's sessions tree.
 */
export function recoverSupervisorCost(opts: {
  session: SessionRow;
  model: ReturnType<typeof resolveModel>;
  cwd: string;
  sessionRef?: string;
  models?: Model[];
}): void {
  const { session, model, cwd, sessionRef, models } = opts;
  const usage = selectRuntime(model.runtime).recoverUsage({ sessionRef, cwd });
  if (!usage) return;
  setSessionUsage(session.id, usage); // Transcript recovery is cumulative, as is recovered cost.
  const routed = model.gateway ? usage.routed ?? [] : [];
  const latest = routed.at(-1);
  if (latest) setSessionRoutedModel(session.id, latest.model);
  const usd = latest
    ? priceRoutedUsage(usage, routed, (id) => routedPricing(id, models ?? [], billingSource(model)), pricingFor(model) ?? undefined)?.usd ?? null
    : costFromPricing(pricingFor(model), usage);
  if (usd !== null) setSessionCost(session.id, usd);
}

/** Whether a detached supervisor run is a brand-new turn or a follow-up resume. */
export type SupervisorRunMode = "fresh" | "resume";

/**
 * The `__run-supervisor` entrypoint: drive a supervisor session to completion in
 * a detached background process. Reads the stashed prompt, then runs a fresh turn
 * (session pre-created by the launcher) or resumes an existing one. Events are
 * persisted inside the run loop; nothing is streamed (stdout is the runner log).
 */
export async function runSupervisorToCompletion(
  sessionId: string,
  mode: SupervisorRunMode,
  config: TackConfig,
): Promise<void> {
  const prompt = readFileSync(supervisorPromptPath(sessionId), "utf8");
  const gen =
    mode === "resume"
      ? resumeSupervise(sessionId, prompt, config)
      : superviseExisting(requireSession(sessionId), prompt, config);
  while (!(await gen.next()).done) {
    /* events persisted inside the run loop; nothing to display when detached */
  }
}

function requireSession(sessionId: string): SessionRow {
  const session = getSession(sessionId);
  if (!session) throw new Error(`Unknown session ${sessionId}`);
  return session;
}
