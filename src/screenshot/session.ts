import { spawnSync } from "node:child_process";
import { isScreenshotAgent } from "../db";
import { launchArgv } from "../runtimes/gateway";
import { SCREENSHOT_WAITING_FOR_ATTACH } from "./activity";
import { join } from "node:path";
import { VERIFIER_PERSONA, type Model, type TackConfig } from "../config/schema";
import { resolveModel, resolvePersona, modelForPersona } from "../config/load";
import {
  getAgent, getSessionPr, setAgentActivity, setAgentCost, setAgentError, setAgentPid, setAgentRefs, setAgentResumeRef,
  setAgentStatus, setAgentUsage, releasePrimaryLock, updatePrimaryLockPid, type AgentRow,
} from "../db";
import { primaryWorktreePath } from "../worktree/worktree";
import { readArtifact, writeAgentArtifact } from "../artifacts/store";
import { buildScreenshotSessionContext } from "../context/build";
import { LOGS_DIR } from "../paths";
import { selfCommand, isAlive } from "../process/self";
import { costFromPricing, pricingFor, resolveRuntime, selectRuntime } from "../runtimes";
import { CHROME_MIN_CLAUDE_VERSION, supportsChromeFlag } from "../runtimes/claude";
import type { InteractiveSpec, RunOptions } from "../runtimes/types";
import {
  tmuxAttachArgs, tmuxAvailable, tmuxClientEnv, tmuxEnsureSession, tmuxHasSession, tmuxKillSession,
  tmuxSessionAttached, tmuxSessionName, tmuxSetStatusHint, tmuxSessionClients, tmuxSwitchClient,
} from "../session/tmux";
import { uuid } from "../util/id";
import { isTerminalAgentStatus } from "../cli/follow";
import { MAX_SCREENSHOTS, readScreenshotManifest, readScreenshotPublish, readFrontend, readChecks } from "./attach";
import { restoreDisplaced, unbootForAgent } from "./boot";
import { recordNotPublished } from "./publish";
import { CHROME_NAVIGATION_TOOLS } from "./url";

export const SCREENSHOT_MCP_NAME = "tack";
export const SCREENSHOT_KICKOFF = "Start the screenshot session: follow the steps in your instructions, beginning with boot_app.";
export const SCREENSHOT_ATTACH_NOTE =
  "The human must attach to this session to take the screenshots, with Chrome open and the Claude in Chrome extension connected.";

/**
 * The model for an attended screenshot session. Claude in Chrome is a Claude Code
 * feature, so only claude models qualify: an explicit key must be one, otherwise
 * the verifier persona, then the first claude model of builder or the configured models.
 */
export function screenshotModel(config: TackConfig, explicit?: string): Model {
  if (explicit) {
    const model = resolveModel(config, explicit);
    if (model.gateway) throw new Error(`Screenshots need Claude in Chrome without a gateway; "${model.key}" uses the openrouter gateway.`);
    if (model.runtime !== "claude")
      throw new Error(`Screenshots use Claude in Chrome, which only Claude Code offers; ${model.key} runs on ${model.runtime}. Pick a claude model.`);
    return model;
  }
  const verifier = config.personas.find(p => p.name === VERIFIER_PERSONA);
  if (verifier) return modelForPersona(config, verifier);
  const fromRole = resolvePersona(config, "builder").model.map((k) => resolveModel(config, k)).find((m) => m.runtime === "claude" && !m.gateway);
  const model = fromRole ?? config.models.find((m) => m.runtime === "claude" && !m.gateway);
  if (!model) throw new Error("Screenshots use Claude in Chrome, which only Claude Code offers, and no claude model is configured. Add one to `models`.");
  return model;
}

export function screenshotTmuxId(agentId: string): string {
  return `shot-${agentId}`;
}

export function screenshotAttachCommand(sessionId: string, agentId: string): string {
  return `tack session verify ${sessionId} --attach ${agentId}`;
}

/** The attended spec's options: read-only and shell-less, Chrome connected, only
 * Tack's screenshot tools mounted (boot_app, attach_screenshot and finish_screenshots
 * all auto-allowed), and a localhost guard in front of Claude in Chrome navigation.
 * Claude in Chrome's own tools are deliberately not pre-allowed. */
export function screenshotRunOptions(input: {
  sessionId: string; agentId: string; cwd: string; model: Model; bin: string; contextFile: string; sessionRef: string;
}): RunOptions {
  const mcp = selfCommand(["__mcp", input.sessionId, input.agentId]);
  const guard = selfCommand(["__screenshot-url-guard"]);
  return {
    prompt: SCREENSHOT_KICKOFF,
    cwd: input.cwd,
    model: input.model,
    bin: input.bin,
    sessionRef: input.sessionRef,
    contextFile: input.contextFile,
    readOnly: true,
    disallowShell: true,
    denyTools: ["MultiEdit", "Bash"],
    enableChrome: true,
    approvalTools: ["mcp__tack__finish_verification", "mcp__tack__finish_screenshots"],
    extraAutoAllowServers: [{ name: "claude-in-chrome", exclude: [...CHROME_NAVIGATION_TOOLS] }],
    trustedDirs: [input.cwd],
    // boot_app can run install steps and wait minutes for a health probe.
    mcpServers: [{ name: SCREENSHOT_MCP_NAME, command: mcp.command, args: mcp.args, toolTimeoutSec: 900 }],
    preToolUseHooks: [{ matcher: CHROME_NAVIGATION_TOOLS.join("|"), command: guard.command, args: guard.args }],
    logPath: join(LOGS_DIR, input.sessionId, `${input.agentId}.log`),
  };
}

/** Starts the session's wrapper detached in Tack's tmux server; false without tmux. */
export function startScreenshotTmux(sessionId: string, agent: Pick<AgentRow, "id" | "worktree_path">): boolean {
  if (!tmuxAvailable() || !agent.worktree_path) return false;
  const id = screenshotTmuxId(agent.id);
  const self = selfCommand(["__screenshot-session", sessionId, agent.id]);
  const spec: InteractiveSpec = { ...self, env: { TACK_SCREENSHOT_TMUX: tmuxSessionName(id) } };
  return tmuxEnsureSession(id, agent.worktree_path, spec, screenshotAttachCommand(sessionId, agent.id));
}

type ClientHandoffDeps = {
  clients?: typeof tmuxSessionClients;
  switch?: typeof tmuxSwitchClient;
  hasSession?: typeof tmuxHasSession;
  statusHint?: typeof tmuxSetStatusHint;
};

export function bringClientsToScreenshot(sessionId: string, agentId: string, deps: ClientHandoffDeps = {}): number {
  const target = tmuxSessionName(screenshotTmuxId(agentId));
  const count = (deps.clients ?? tmuxSessionClients)(tmuxSessionName(sessionId))
    .filter((client) => (deps.switch ?? tmuxSwitchClient)(client, target)).length;
  if (count) (deps.statusHint ?? tmuxSetStatusHint)(screenshotTmuxId(agentId), screenshotAttachCommand(sessionId, agentId));
  return count;
}

export function returnClientsToSupervisor(sessionId: string, agentId: string, deps: ClientHandoffDeps = {}): number {
  const target = tmuxSessionName(sessionId);
  if (!(deps.hasSession ?? tmuxHasSession)(target)) return 0;
  return (deps.clients ?? tmuxSessionClients)(tmuxSessionName(screenshotTmuxId(agentId)))
    .filter((client) => (deps.switch ?? tmuxSwitchClient)(client, target)).length;
}

/** What the supervisor needs to see about a screenshot row: its PR, whether it
 * is waiting on the human, and (while live) whether anyone is attached. */
export function screenshotLiveState(
  sessionId: string,
  agent: Pick<AgentRow, "id" | "status" | "activity" | "session_pr_id">,
  deps: { attached?: typeof tmuxSessionAttached; prNumber?: (prId: string) => number | null | undefined } = {},
) {
  const live = agent.status === "pending" || agent.status === "running";
  return {
    prNumber: agent.session_pr_id ? (deps.prNumber ?? ((id) => getSessionPr(id)?.number))(agent.session_pr_id) : undefined,
    ...(agent.activity ? { activity: agent.activity } : {}),
    ...(live ? {
      attached: (deps.attached ?? tmuxSessionAttached)(tmuxSessionName(screenshotTmuxId(agent.id))),
      attach: screenshotAttachCommand(sessionId, agent.id),
    } : {}),
  };
}

export function killScreenshotTmux(agentId: string): void {
  tmuxKillSession(screenshotTmuxId(agentId));
}

/**
 * `tack session screenshot <session> --attach <agent>`: joins the session's tmux
 * pane, or runs it here in the foreground when it was started without tmux.
 */
export async function attachScreenshotSession(config: TackConfig, sessionId: string, agentId: string): Promise<number> {
  const agent = getAgent(agentId);
  if (!agent || agent.session_id !== sessionId || !isScreenshotAgent(agent))
    throw new Error(`${agentId} is not a screenshot session in ${sessionId}.`);
  const name = tmuxSessionName(screenshotTmuxId(agentId));
  if (tmuxAvailable() && tmuxHasSession(name)) {
    tmuxSetStatusHint(screenshotTmuxId(agentId), screenshotAttachCommand(sessionId, agentId));
    const env = tmuxClientEnv();
    delete env.TACK_ATTACHED_SESSION;
    return Bun.spawn(["tmux", ...tmuxAttachArgs(name)], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
  }
  if (agent.status !== "pending" || isAlive(agent.pid))
    throw new Error(`Screenshot session ${agentId} is ${agent.status}${agent.status === "running" ? " elsewhere" : ""}; start a new one with \`tack session verify ${sessionId} --pr <n>\`.`);
  return (await runScreenshotSession(config, agentId)).code;
}

export interface ScreenshotSessionDeps {
  /** Spawns the attended claude TUI and resolves with its exit. */
  spawn?: (spec: InteractiveSpec, cwd: string) => Promise<{ code: number | null; signal?: string | null }>;
  chromeSupported?: (bin: string) => boolean | null;
  changedFiles?: (cwd: string, diffBase: string) => string[] | undefined;
  bin?: string;
  waitForAttach?: () => Promise<void>;
  /** Pre-records workspace trust for the worktree (claude's `prepareInteractive`). */
  prepare?: (opts: RunOptions) => void;
  cleanup?: { unboot?: typeof unbootForAgent; restore?: typeof restoreDisplaced };
  returnClients?: typeof returnClientsToSupervisor;
}

async function spawnInteractive(spec: InteractiveSpec, cwd: string) {
  const proc = Bun.spawn(launchArgv(spec), { cwd, env: { ...process.env, ...spec.env }, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  const code = await proc.exited;
  return { code, signal: proc.signalCode ?? null };
}

/** In tmux, wait for the human to attach so the kickoff turn starts in front of them. */
async function waitForTmuxClient(): Promise<void> {
  const name = process.env.TACK_SCREENSHOT_TMUX;
  if (!name) return;
  let told = false;
  while (!tmuxSessionAttached(name)) {
    if (!told) { console.log("Waiting for you to attach. Have Chrome open with the Claude in Chrome extension connected."); told = true; }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/**
 * Ends a screenshot session: records `not_published` when `finish_screenshots`
 * never ran (nothing is published), tears down its boots and restores displaced
 * servers, then writes the terminal status (a stop already recorded is kept).
 */
export function finalizeScreenshotSession(config: TackConfig, agentId: string, outcome: { ok: boolean; reason?: string }, cleanup: ScreenshotSessionDeps["cleanup"] = {}): void {
  const agent = getAgent(agentId);
  if (!agent || !isScreenshotAgent(agent)) return;
  try {
    recordNotPublished(agent.session_id, agentId);
    const publish = readScreenshotPublish(agent.session_id, agentId);
    const shots = readScreenshotManifest(agent.session_id, agentId);
    const outputRef = writeAgentArtifact(agent.session_id, agentId, "output", [
      `Attended screenshot session ended${outcome.ok ? "" : ` (${outcome.reason ?? "failed"})`}.`,
      `Attached ${shots.length} of at most ${MAX_SCREENSHOTS}${shots.length ? `: ${shots.map((s) => s.caption).join(" · ")}` : ""}.`,
      `Publish: ${publish?.status ?? "not_published"}${publish?.error ? ` (${publish.error})` : ""}.`,
      ...(publish?.status === "not_published" && shots.length ? ["Nothing was published; a new screenshot_pr run for this PR carries these attachments over and can publish them."] : []),
    ].join("\n"));
    setAgentRefs(agentId, { outputRef });
  } finally {
    try { (cleanup.unboot ?? unbootForAgent)(agent.session_id, agentId); } catch {}
    try { (cleanup.restore ?? restoreDisplaced)(config, agent.session_id, agentId); } catch {}
    releasePrimaryLock(agent.session_id, agent.project_name, agentId);
    const now = getAgent(agentId);
    if (now && !isTerminalAgentStatus(now.status)) {
      if (!outcome.ok) setAgentError(agentId, outcome.reason ?? "The screenshot session failed.");
      setAgentStatus(agentId, outcome.ok ? "done" : "failed");
    }
  }
}

function recoverCost(agent: AgentRow, model: Model, cwd: string, sessionRef: string): void {
  try {
    const usage = selectRuntime(model.runtime).recoverUsage({ sessionRef, cwd });
    if (!usage) return;
    setAgentUsage(agent.id, usage);
    const usd = costFromPricing(pricingFor(model), usage);
    if (usd !== null) setAgentCost(agent.id, usd, "pricing");
  } catch { /* cost is best-effort */ }
}

/**
 * `tack __screenshot-session <session> <agent>`: the wrapper process for one
 * attended screenshot session. Marks the row running, spawns claude with the
 * attended spec in the PR-head worktree, waits for it to exit and finalizes.
 * A SIGTERM/SIGHUP (stop, or the tmux session closing) finalizes as well.
 */
export async function runScreenshotSession(config: TackConfig, agentId: string, deps: ScreenshotSessionDeps = {}): Promise<{ code: number; status: string }> {
  const agent = getAgent(agentId);
  if (!agent || !isScreenshotAgent(agent)) throw new Error(`${agentId} is not a screenshot session.`);
  if (isTerminalAgentStatus(agent.status)) return { code: 1, status: agent.status };
  if (agent.status === "running" && agent.pid !== process.pid && isAlive(agent.pid))
    throw new Error(`Screenshot session ${agentId} is already running (pid ${agent.pid}).`);
  if (agent.worktree_path === primaryWorktreePath(agent.session_id, agent.project_name) &&
      !updatePrimaryLockPid(agent.session_id, agent.project_name, agentId, process.pid))
    throw new Error(`Screenshot session ${agentId} no longer holds its primary worktree lock.`);
  setAgentPid(agentId, process.pid);
  setAgentStatus(agentId, "running");
  setAgentError(agentId, null);
  let finalized = false;
  const finalize = (outcome: { ok: boolean; reason?: string }) => {
    if (finalized) return;
    finalized = true;
    try {
      if (deps.returnClients || process.env.TACK_SCREENSHOT_TMUX) (deps.returnClients ?? returnClientsToSupervisor)(agent.session_id, agentId);
    } catch {}
    finalizeScreenshotSession(config, agentId, outcome, deps.cleanup);
  };
  const fail = (reason: string) => { finalize({ ok: false, reason }); return { code: 1, status: getAgent(agentId)?.status ?? "failed" }; };
  const onSignal = (signal: NodeJS.Signals) => { finalize({ ok: false, reason: `the screenshot session was closed (${signal})` }); process.exit(1); };
  const signals = ["SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.once(signal, onSignal);
  try {
    let model: Model;
    try { model = screenshotModel(config, agent.model ?? undefined); }
    catch (error) { return fail((error as Error).message); }
    const cwd = agent.worktree_path;
    if (!cwd) return fail("The screenshot session has no PR-head worktree.");
    const bin = deps.bin ?? resolveRuntime(config, "claude").bin;
    if ((deps.chromeSupported ?? supportsChromeFlag)(bin) === false)
      return fail(`The installed Claude Code (${bin}) has no --chrome flag, so it can't connect to Claude in Chrome. Update to Claude Code ${CHROME_MIN_CLAUDE_VERSION} or later (\`tack runtimes install claude\`).`);
    const pr = agent.session_pr_id ? getSessionPr(agent.session_pr_id) : null;
    if (!pr) return fail("The screenshot session's PR is no longer recorded in this session.");
    const sessionRef = agent.resume_ref ?? uuid();
    setAgentResumeRef(agentId, sessionRef);
    const changedFiles = agent.diff_base ? (deps.changedFiles ?? ((path, base) => {
      const diff = spawnSync("git", ["diff", "--name-only", `${base}...HEAD`], { cwd: path, encoding: "utf8" });
      return diff.status === 0 ? (diff.stdout.trim() ? diff.stdout.trim().split("\n") : []) : undefined;
    }))(cwd, agent.diff_base) : undefined;
    const contextFile = buildScreenshotSessionContext({
      sessionId: agent.session_id, agentId, projectName: agent.project_name,
      pr: { number: pr.number, url: pr.url, headBranch: pr.head_branch ?? "" },
      prompt: readArtifact(agent.prompt_ref),
      personaDescription: config.personas.find(p => p.name === VERIFIER_PERSONA)?.description,
      frontend: readFrontend(agent.session_id, agentId),
      carriedChecks: readChecks(agent.session_id, agentId),
      ...(changedFiles ? { changedFiles } : {}),
      carriedOver: readScreenshotManifest(agent.session_id, agentId).map((e) => e.caption),
    });
    const opts = screenshotRunOptions({ sessionId: agent.session_id, agentId, cwd, model, bin, contextFile, sessionRef });
    const runtime = selectRuntime("claude");
    const spec = runtime.interactiveCommand(opts);
    // Trust only; no allow rules are written into the PR checkout.
    (deps.prepare ?? ((o: RunOptions) => runtime.prepareInteractive?.(o)))({ ...opts, mcpServers: [] });
    let exit;
    setAgentActivity(agentId, SCREENSHOT_WAITING_FOR_ATTACH);
    await (deps.waitForAttach ?? waitForTmuxClient)();
    setAgentActivity(agentId, "attended Claude in Chrome session");
    exit = await (deps.spawn ?? spawnInteractive)(spec, cwd);
    recoverCost(getAgent(agentId)!, model, cwd, sessionRef);
    if (exit.code === 0) finalize({ ok: true });
    else finalize({ ok: false, reason: exit.signal ? `claude was killed (${exit.signal})` : `claude exited with code ${exit.code}` });
    return { code: exit.code ?? 1, status: getAgent(agentId)?.status ?? "failed" };
  } catch (error) {
    return fail((error as Error).message);
  } finally { for (const signal of signals) process.off(signal, onSignal); }
}

export function screenshotSessionNote(started: boolean): string {
  return started
    ? `${SCREENSHOT_ATTACH_NOTE} It waits in tmux until they attach.`
    : `${SCREENSHOT_ATTACH_NOTE} tmux isn't available, so it starts in the foreground when they run the attach command.`;
}
