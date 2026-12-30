import { prependPath, resolveNvmNodeBin } from "./node-toolchain";
import { usablePreflight, type RunnerPreflight } from "./preflight";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { LOGS_DIR } from "../paths";
import type { Model, Project, TackConfig } from "../config/schema";
import { effectiveAgentSandbox, modelForPersona, agentPersona, resolveModel, runtimeHasPreActionGate } from "../config/load";
import { unreadablePathDirs } from "../config/path-access";
import { blockedTlsTrust } from "../config/tls-trust";
import { claudeReadDenies } from "../config/claude-policy";
import { pruneDescendants, resolveSandboxPaths } from "../config/sandbox-paths";
import {
  acquirePrimaryLock,
  listRemoteHosts,
  saveRemoteHost,
  setAgentPlacement,
  createAgent,
  getAgent,
  isMonitorAgent,
  isPrFixAgent,
  isReviewAgent,
  getSession,
  latestSharedContext,
  setAgentActivity,
  setAgentRoutedModel,
  setAgentCost,
  setAgentError,
  setAgentPid,
  setAgentRefs,
  setAgentResumeRef,
  setAgentStatus,
  setAgentUsage,
  setAgentWorktree,
  getSessionPr,
  getPrimaryLock,
  releasePrimaryLock,
  type AgentRow,
  type SessionRow,
} from "../db";
import { getDb } from "../db";
import { appendAgentArtifact, readArtifact, writeAgentArtifact } from "../artifacts/store";
import { buildAgentContext } from "../context/build";
import { TASK_TIMEOUT_MS } from "./task";
import { acquirePrimaryForBranch, acquirePrimaryWorktree, ensureReviewWorktree, ensureRemoteReviewWorktree, ensurePrWorktree, ensureWorktree, existingWorktree, localReviewStart, parkPrimary, PrimaryWorktreeLocked, primaryWorktreePath, remoteReviewStart, resolveStartPoint, sessionWorktreesRoot, worktreeDiff, type StartPoint, type Worktree } from "../worktree/worktree";
import { billingSource, routedPricing, resolveModelRuntime, selectRuntime, type AgentEvent } from "../runtimes";
import { checkModelOffered } from "../runtimes/availability";
import { freshAgentEnv } from "../runtimes/gateway";
import { selfCommand } from "../process/self";
import { uuid } from "../util/id";
import { worktreeGitPaths } from "../worktree/git-paths";
import { triggerPrWatch } from "../prwatch/watch";
import { MANUAL_NOT_RUNNABLE } from "../session/manual";
import { recordSessionEvent, recordToolResult } from "../session/events";
import { decidePlacement } from "./placement";
import { RemoteBackend, RemoteCasError, RemoteStageError, remoteGit, type RemoteBackendOptions } from "./remote-backend";

/** Creates the agent record and persists its prompt — fast, in-process. The heavy
 * execution is `runAgent`, so a supervisor tool can prepare an agent then hand it
 * to a detached runner. */
export function prepareAgent(input: {
  session: SessionRow;
  project: Project;
  model: Model;
  prompt: string;
  /** Files/globs this agent is expected to touch (for overlap detection). */
  touches?: string[];
  /** Sibling agent ids that must finish before this agent starts. */
  dependsOn?: string[];
  /** PR fixes and reviews fork from the PR head or the reviewed worker's local head. */
  prFix?: boolean;
  workspaceType?: "screenshot" | null;
  persona?: string | null;
  reviewsAgentId?: string | null;
  /** The session PR a fixer agent is fixing. */
  sessionPrId?: string | null;
  /** PR fix initiator; supervisor-requested runs are exempt from the daily cap. */
  fixOrigin?: "auto" | "supervisor" | "dependency" | null;
}): AgentRow {
  const agent = createAgent({
    sessionId: input.session.id,
    projectName: input.project.name,
    model: input.model.key,
    runtime: input.model.runtime,
    touches: input.touches ?? null,
    dependsOn: input.dependsOn ?? null,
    prFix: input.prFix,
    workspaceType: input.workspaceType ?? null,
    persona: input.persona,
    reviewsAgentId: input.reviewsAgentId,
    sessionPrId: input.sessionPrId ?? null,
    fixOrigin: input.fixOrigin ?? null,
  });
  const promptRef = writeAgentArtifact(input.session.id, agent.id, "prompt", input.prompt);
  getDb().prepare(`UPDATE agents SET prompt_ref = ? WHERE id = ?`).run(promptRef, agent.id);
  return getAgent(agent.id)!;
}

/**
 * Runs a prepared agent to completion in an isolated worktree, delegating the
 * inner loop to its (version-pinned) runtime and persisting usage/cost/refs as
 * normalized events stream in. Yields every `AgentEvent` for live display; call
 * `getAgent(agentId)` afterward for the final row.
 */
export async function* runAgent(
  agentId: string,
  config: TackConfig,
  options: { resume?: boolean; preflight?: RunnerPreflight; startupLogging?: boolean; triggerPrWatch?: typeof triggerPrWatch; signal?: AbortSignal; remote?: Pick<RemoteBackendOptions, "transport" | "git" | "url">; sleep?: (ms: number) => Promise<void>; fallbackReason?: string; freshPromptSuffix?: string } = {},
): AsyncGenerator<AgentEvent, { ok: boolean; agent: AgentRow }> {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent ${agentId}`);
  // Backstop: a manual workspace is the human's worktree, not a conversation. Running
  // it would hand their edits to a runtime with no prompt, so refuse before any write.
  if (agent.workspace_type === "manual") throw new Error(`Agent ${agentId} ${MANUAL_NOT_RUNNABLE}.`);
  // Screenshot sessions are attended Claude in Chrome sessions, never headless runs.
  if (agent.workspace_type === "screenshot") throw new Error(`Agent ${agentId} is an attended screenshot session; the human attaches with \`tack session screenshot ${agent.session_id} --attach ${agentId}\`.`);
  if (isMonitorAgent(agent)) throw new Error(`Agent ${agentId} is the session monitor; it runs only through \`tack __monitor\`.`);
  const session = getSession(agent.session_id);
  if (!session) throw new Error(`Agent ${agentId} has no session`);
  const project = config.projects.find((p) => p.name === agent.project_name);
  if (!project) throw new Error(`Agent ${agentId} references unknown project "${agent.project_name}"`);
  const model = agent.model ? resolveModel(config, agent.model) : modelForPersona(config, agentPersona(config, agent));

  // Backstop for spawns that don't go through `spawn_agent`'s check (PR-watch fix
  // agents, `tack agent`, retries): a model the login doesn't offer fails the agent
  // right away — before a worktree or a runtime run — with the remediation inline,
  // instead of a late `model_not_found` buried in the log. Unknown never blocks.
  const priorFallback = agent.status === "failed" && agent.placement === "local" && agent.placement_reason?.startsWith("fallback") ? agent.placement_reason : null;
  const continuing = Boolean(options.resume || agent.continuation_prompt_ref || agent.continues_agent_id);
  const stickyHost = continuing && agent.placement === "remote" ? config.hosts?.find(host => host.name === agent.placement_host) : undefined;
  const missingHost = continuing && agent.placement === "remote" && !stickyHost;
  const missingReason = missingHost ? `fallback: connect: recorded host ${agent.placement_host ?? "unknown"} is not configured` : null;
  const forcedMissing = missingHost && agentPersona(config, agent).placement === "remote";
  if (missingHost && !forcedMissing) {
    getDb().prepare("UPDATE agents SET resume_ref = NULL WHERE id = ?").run(agent.id);
    options = { ...options, resume: false, freshPromptSuffix: `\n\nA remote attempt was interrupted; the branch may contain partial work.${agent.output_ref ? `\nPrevious output: ${readArtifact(agent.output_ref).slice(-1000)}` : ""}` };
  }
  const localReason = options.fallbackReason ?? priorFallback ?? missingReason;
  const stickyLocal = continuing && agent.placement === "local";
  const initialPlacement = localReason || stickyLocal ? { want: "local" as const, reason: localReason ?? agent.placement_reason ?? "continued locally" }
    : stickyHost ? { want: "remote" as const, host: stickyHost }
    : decidePlacement(config, agent, config.personas ? agentPersona(config, agent) : { placement: undefined }, project);
  const placement = (where: "local" | "remote", host: string | null, reason: string | null) => {
    setAgentPlacement(agent.id, where, host, reason);
    recordSessionEvent({ sessionId: session.id, source: "agent", agentId: agent.id, type: "status", summary: `${agent.id} placement: ${where}${host ? ` @${host}` : ""}${reason ? ` (${reason})` : ""}`, body: { placement: where, placementHost: host, placementReason: reason } });
  };
  if (forcedMissing) {
    const reason = `connect: recorded host ${agent.placement_host ?? "unknown"} is not configured`;
    placement("remote", agent.placement_host, reason);
    setAgentError(agent.id, reason);
    setAgentStatus(agent.id, "failed");
    yield { type: "error", message: reason };
    yield { type: "done", ok: false };
    return { ok: false, agent: getAgent(agent.id)! };
  }
  if (initialPlacement.want === "remote") placement("remote", initialPlacement.host.name, null);
  else placement("local", null, initialPlacement.reason);
  const preflight = usablePreflight(options.preflight, model.key, model.runtime) ? options.preflight : undefined;
  const offered = initialPlacement.want === "remote" ? { ok: true as const } : preflight ? { ok: preflight.modelOffered } : checkModelOffered(config, model, { persona: agent.model ? undefined : agentPersona(config, agent).name });
  if (offered.ok === false) {
    setAgentError(agent.id, offered.message);
    setAgentStatus(agent.id, "failed");
    nudgePrWatch(agent, config, options.triggerPrWatch);
    yield { type: "error", message: offered.message };
    yield { type: "done", ok: false };
    return { ok: false, agent: getAgent(agent.id)! };
  }

  const started = Date.now();
  let phaseStarted = started, phase = "";
  const setPhase = (next: string) => {
    if (phase === next) return;
    if (phase && options.startupLogging) console.error(`[startup] ${phase} ${Date.now() - phaseStarted}ms`);
    phase = next; phaseStarted = Date.now(); setAgentActivity(agent.id, next);
  };
  const decision = initialPlacement;
  let backend: RemoteBackend | undefined;
  let syncedRemote = false;
  let prepared: { worktreePath: string; branch: string; base: string } | undefined;
  if (decision.want === "remote") {
    const resolvedPersona = agentPersona(config, agent);
    const host = decision.host;
    const lock = acquirePrimaryLock(session.id, project.name, agent.id, process.pid);
    if (!lock.ok) throw new PrimaryWorktreeLocked(lock.holder);
    try {
      const down = listRemoteHosts().find(h => h.name === host.name && h.status === "unreachable" && Date.now() - Date.parse(h.updated_at) < 60_000);
      if (down) throw new RemoteStageError("connect", down.sync_error ?? "host recently unreachable");
      const reviewed = agent.reviews_agent_id ? getAgent(agent.reviews_agent_id) : null;
      const pr = agent.session_pr_id ? getSessionPr(agent.session_pr_id) : null;
      const shared = latestSharedContext(session.id);
      const branch = isPrFixAgent(agent) ? `tack/${session.id}/${agent.id}` : agent.branch ?? `tack/${session.id}/${agent.id}`;
      const primary = primaryWorktreePath(session.id, project.name);
      const git = options.remote?.git ?? remoteGit;
      if (existsSync(primary) && git(primary, ["branch", "--show-current"]) === branch) {
        parkPrimary(primary, branch, agent.id);
        git(primary, ["checkout", "--detach"]);
      }
      const continuation = Boolean(agent.continuation_prompt_ref || agent.continues_agent_id);
      const resume = Boolean(!options.freshPromptSuffix && (options.resume || continuation) && agent.resume_ref);
      const prompt = resume && options.resume && (!continuation || agent.continuation_started_at)
        ? "You were interrupted; continue the task where you left off." + (continuation ? "\n\nCurrent instruction:\n" + readArtifact(agent.continuation_prompt_ref ?? agent.prompt_ref) : "")
        : readArtifact(agent.continuation_prompt_ref ?? agent.prompt_ref) || "Continue.";
      const worktree: RemoteBackendOptions["worktree"] = isPrFixAgent(agent) && pr?.head_branch ? { kind: "pr", head: pr.head_branch }
        : agent.continues_agent_id && agent.continues_agent_id !== agent.id && agent.diff_base ? { kind: "branch", base: agent.diff_base }
        : agent.remote_worktree_path ? { kind: "continue", remoteWorktreePath: agent.remote_worktree_path }
        : reviewed?.diff_base ? { kind: "branch", base: reviewed.diff_base }
        : isReviewAgent(agent) && pr?.head_branch ? { kind: "review_pr", head: pr.head_branch, base: pr.base_branch ?? "main" }
        : agent.branch && agent.diff_base ? { kind: "branch", base: agent.diff_base } : { kind: "fresh" };
      const projectSandbox = project.agentSandbox;
      backend = new RemoteBackend({ host, sessionId: session.id, agentId: agent.id, repoPath: project.path, branch, pushBranch: reviewed?.branch ?? (isPrFixAgent(agent) && agent.remote_worktree_path ? agent.branch ?? undefined : undefined),
        project: { name: project.name, repo: project.repo!, description: project.description }, worktree,
        run: { type: "run", prompt, model, pricing: Object.fromEntries(config.models.filter(m => m.pricing && billingSource(m) === billingSource(model)).map(m => [m.id, m.pricing!])), sessionRef: resume ? agent.resume_ref! : uuid(), resume, fork: !options.freshPromptSuffix && continuation && !agent.continuation_started_at && Boolean(agent.resume_ref), posture: resolvedPersona.permissions,
          contextInputs: { sharedContext: shared ? readArtifact(shared.body_ref) : undefined, review: isReviewAgent(agent), prFix: isPrFixAgent(agent), bootConfigured: !!project.boot, persona: (isReviewAgent(agent) || isPrFixAgent(agent)) ? resolvedPersona : undefined,
            reviewedAgent: reviewed ? { id: reviewed.id, branch: reviewed.branch!, base: reviewed.diff_base! } : undefined,
            reviewedPr: isReviewAgent(agent) && !reviewed && pr?.head_branch ? { number: pr.number, url: pr.url, headBranch: pr.head_branch, base: pr.base_branch ?? "main" } : undefined },
          sandboxOverlay: { ...host.sandbox, allowedDomains: [...(host.sandbox?.allowedDomains ?? []), ...(projectSandbox?.allowedDomains ?? [])], unsandboxedCommands: [...(host.sandbox?.unsandboxedCommands ?? []), ...(projectSandbox?.unsandboxedCommands ?? [])], allowLocalBinding: !!(host.sandbox?.allowLocalBinding || projectSandbox?.allowLocalBinding) } },
        logPath: join(LOGS_DIR, session.id, `${agent.id}.log`), signal: options.signal, onPhase: setPhase, onPrepared: value => { prepared = value; }, ...options.remote });
      setPhase("connecting to agent host");
      await backend.prepare();
      saveRemoteHost({ name: host.name, status: "ok", error: null, info: null, seenAt: new Date().toISOString() });
    } catch (error) {
      backend?.close(); backend = undefined;
      releasePrimaryLock(session.id, project.name, agent.id);
      const stage = error instanceof RemoteStageError ? error.stage : "connect";
      const message = error instanceof Error ? error.message : String(error);
      if (stage === "connect" || stage === "hello" && /closed|ECONN|ssh/i.test(message)) saveRemoteHost({ name: host.name, status: "unreachable", error: message, info: null, seenAt: null });
      const reason = `fallback: ${stage}: ${message}`;
      if (resolvedPersona.placement === "remote") {
        const failure = `${stage}: ${message}`;
        placement("remote", host.name, failure);
        setAgentError(agent.id, failure);
        setAgentStatus(agent.id, "failed");
        nudgePrWatch(agent, config, options.triggerPrWatch);
        yield { type: "error", message: failure };
        yield { type: "done", ok: false };
        return { ok: false, agent: getAgent(agent.id)! };
      }
      placement("local", null, reason);
      if (continuing && agent.placement === "remote") {
        getDb().prepare("UPDATE agents SET resume_ref = NULL WHERE id = ?").run(agent.id);
        options = { ...options, resume: false, freshPromptSuffix: `\n\nA remote attempt was interrupted; the branch may contain partial work.${agent.output_ref ? `\nPrevious output: ${readArtifact(agent.output_ref).slice(-1000)}` : ""}` };
      }
      const localOffered = preflight ? { ok: preflight.modelOffered } : checkModelOffered(config, model, { persona: agent.model ? undefined : agentPersona(config, agent).name });
      if (localOffered.ok === false) {
        setAgentError(agent.id, localOffered.message);
        setAgentStatus(agent.id, "failed");
        nudgePrWatch(agent, config, options.triggerPrWatch);
        yield { type: "error", message: localOffered.message };
        yield { type: "done", ok: false };
        return { ok: false, agent: getAgent(agent.id)! };
      }
    }
  }
  setPhase(agent.worktree_path && existsSync(agent.worktree_path) || existsSync(join(sessionWorktreesRoot(agent.session_id), agent.id)) ? "reusing worktree" : "creating worktree");
  const worktree = backend && prepared ? { repo: project.path, path: primaryWorktreePath(session.id, project.name), branch: isPrFixAgent(agent) ? `tack/${session.id}/${agent.id}` : agent.branch ?? `tack/${session.id}/${agent.id}`, base: isPrFixAgent(agent) ? prepared.base : agent.diff_base ?? prepared.base } : agentWorktree(agent, project.path, project.name, config, setPhase);
  const onPrimary = backend ? true : (!isPrFixAgent(agent) && agent.workspace_type === null) && worktree.path === primaryWorktreePath(agent.session_id, project.name);
  let finished: { diffRef: string | null } | null = null;
  // Capture the diff and, on the shared primary, park leftovers first and release the lock after.
  const finishWorktree = (): string | null => {
    if (finished) return finished.diffRef;
    finished = { diffRef: null };
    let retainLock = false;
    try {
      if (backend) {
        backend.sync();
        const diff = (options.remote?.git ?? remoteGit)(project.path, ["diff", worktree.base, worktree.branch]);
        if (diff.trim()) finished.diffRef = writeAgentArtifact(session.id, agent.id, "diff", diff);
        if (isPrFixAgent(agent)) {
          const pr = agent.session_pr_id ? getSessionPr(agent.session_pr_id) : null;
          if (!pr?.head_branch) throw new Error("Cannot hand off remote PR fix: PR head branch is missing");
          const git = options.remote?.git ?? remoteGit;
          const primary = primaryWorktreePath(session.id, project.name);
          try {
            try { git(project.path, ["rev-parse", "--verify", `refs/heads/${pr.head_branch}`]); }
            catch { git(project.path, ["branch", pr.head_branch, worktree.base]); }
            if (existsSync(primary)) {
              if (git(primary, ["status", "--porcelain"])) throw new Error("primary worktree has uncommitted changes");
              git(primary, ["checkout", pr.head_branch]);
            } else {
              mkdirSync(join(sessionWorktreesRoot(session.id), "primary"), { recursive: true });
              git(project.path, ["worktree", "add", primary, pr.head_branch]);
            }
            git(primary, ["merge", "--ff-only", worktree.branch]);
          } catch (error) { throw new Error(`Cannot fast-forward PR head ${pr.head_branch}: ${error instanceof Error ? error.message : String(error)}`); }
          setAgentWorktree(agent.id, primary, pr.head_branch);
          retainLock = true;
        }
        return finished.diffRef;
      }
      if (onPrimary) {
        try { parkPrimary(worktree.path, worktree.branch, agent.id); }
        catch (error) { console.error(`Could not park uncommitted changes from ${agent.id}: ${(error as Error).message}`); }
      }
      const diff = worktreeDiff(worktree, agent.diff_base ?? undefined);
      if (diff.trim()) finished.diffRef = writeAgentArtifact(session.id, agent.id, "diff", diff);
      return finished.diffRef;
    } finally {
      if (onPrimary && !retainLock) releasePrimaryLock(agent.session_id, project.name, agent.id);
      backend?.close();
    }
  };
  try {
    const resolvedPersona = agentPersona(config, agent);
    const nodeToolchain = backend ? null : resolveNvmNodeBin(worktree.path);
    const env = nodeToolchain ? { PATH: prependPath(process.env, nodeToolchain.bin).PATH } : undefined;
    setPhase("preparing context");
    setAgentWorktree(agent.id, worktree.path, worktree.branch);

    // Persist the baseline for later review spawns as well as continuations.
    getDb().prepare(isPrFixAgent(agent) && worktree.path === primaryWorktreePath(agent.session_id, project.name)
      ? "UPDATE agents SET diff_base = ? WHERE id = ?" : "UPDATE agents SET diff_base = COALESCE(diff_base, ?) WHERE id = ?").run(worktree.base, agent.id);
    const reviewed = agent.reviews_agent_id ? getAgent(agent.reviews_agent_id) : null;
    const persona = (isReviewAgent(agent) || isPrFixAgent(agent)) ? resolvedPersona : undefined;
    const shared = latestSharedContext(session.id);
    const { sandbox: humanSandbox, unmatched: unmatchedSandboxPatterns, tooBroad: tooBroadSandboxPatterns } = backend
      ? { sandbox: undefined, unmatched: [], tooBroad: [] }
      : resolveSandboxPaths(effectiveAgentSandbox(config, project.name));
    const gitPaths = backend ? { readPaths: [], writePaths: [] } : worktreeGitPaths(worktree.path);
    const sandbox = {
      humanPaths: { readPaths: humanSandbox?.readPaths ?? [], writePaths: humanSandbox?.writePaths ?? [] },
      unsandboxedCommands: humanSandbox?.unsandboxedCommands ?? [],
      allowedDomains: humanSandbox?.allowedDomains ?? [],
      ...(humanSandbox?.allowLocalBinding ? { allowLocalBinding: true } : {}),
      readPaths: pruneDescendants([...(humanSandbox?.readPaths ?? []), ...gitPaths.readPaths]),
      writePaths: pruneDescendants([...(humanSandbox?.writePaths ?? []), ...gitPaths.writePaths]),
    };
    const denies = !backend && model.runtime === "claude" ? claudeReadDenies() : [];
    const contextFile = backend ? "" : buildAgentContext({
      sessionId: session.id,
      agentId: agent.id,
      projectName: project.name,
      bootConfigured: !!project.boot,
      sandbox: humanSandbox,
      gitPaths,
      unmatchedSandboxPatterns,
      tooBroadSandboxPatterns,
      claudeReadDenies: denies,
      nodeToolchain: nodeToolchain ?? undefined,
      pathUnreadable: model.runtime === "claude" ? unreadablePathDirs([...sandbox.readPaths, ...sandbox.writePaths], env ?? process.env) : undefined,
      tlsTrustBlocked: model.runtime === "claude" ? blockedTlsTrust(denies) : [],
      runtime: model.runtime,
      sharedContext: shared ? readArtifact(shared.body_ref) : undefined,
      review: isReviewAgent(agent),
      prFix: isPrFixAgent(agent),
      persona,
      reviewedPr: isReviewAgent(agent) && !reviewed && agent.session_pr_id ? (() => {
        const pr = getSessionPr(agent.session_pr_id!);
        return pr?.head_branch ? { number: pr.number, url: pr.url, headBranch: pr.head_branch, base: worktree.base } : undefined;
      })() : undefined,
      reviewedAgent: reviewed ? { id: reviewed.id, branch: reviewed.branch!, base: worktree.base } : undefined,
    });

    const runtime = selectRuntime(model.runtime);
    const resolved = backend ? { bin: "" } : preflight ?? resolveModelRuntime(config, model); // verifies the version pin
    const coordination = selfCommand(["__mcp", session.id, agent.id]);
    const logPath = join(LOGS_DIR, session.id, `${agent.id}.log`);
    // Both runtime adapters support headless resume. Pending agents that never
    // acquired a handle still start with their original prompt in the same worktree.
    const continuation = Boolean(agent.continuation_prompt_ref || agent.continues_agent_id);
    const resume = Boolean(!options.freshPromptSuffix && (options.resume || continuation) && agent.resume_ref);
    const prompt = resume && options.resume && (!continuation || agent.continuation_started_at)
      ? "You were interrupted; continue the task where you left off." +
        (continuation ? "\n\nCurrent instruction:\n" + readArtifact(agent.continuation_prompt_ref ?? agent.prompt_ref) : "")
      : (readArtifact(agent.continuation_prompt_ref ?? agent.prompt_ref) || "Continue.") + (options.freshPromptSuffix ?? "");

    if (options.resume || continuation)
      appendAgentArtifact(session.id, agent.id, "transcript", `\n── resumed ${new Date().toISOString()} ──\n`);

    setAgentStatus(agent.id, "running");
    setAgentError(agent.id, null); // clear any error from a prior (failed) attempt
    const feed = (type: Parameters<typeof recordSessionEvent>[0]["type"], summary: string, body?: unknown) =>
      recordSessionEvent({ sessionId: session.id, source: "agent", agentId: agent.id, type, summary, body });
    feed("status", `${agent.id} running (${model.key}${resume ? ", resumed" : ""})`, { status: "running", model: model.key, runtime: model.runtime, resume });
    feed("prompt", prompt, prompt);
    let ok = false;
    // Accumulate streamed text as a fallback output: a runtime's final `summary` can
    // come back empty (e.g. an agent that ends on a tool call with no closing prose),
    // and we'd rather persist the transcript than leave `read_agent_output` blank.
    let transcript = "";
    // Capture the output artifact's ref so it's persisted alongside the diff below —
    // the file is always written to a deterministic path, but the DB `output_ref` must
    // point at it for `read_agent_output` and the dashboard viewer to find it.
    let outputRef: string | null = null;
    // Remember the last error the runtime reported so a failure is legible in the
    // dashboard (persisted below) instead of only in the raw log.
    let lastError: string | null = null;

    setPhase(`starting ${model.runtime}`);
    let firstEvent = true, firstResponse = false;
    setAgentRoutedModel(agent.id, null);
    if (backend && prepared) getDb().prepare("UPDATE agents SET remote_worktree_path = ? WHERE id = ?").run(prepared.worktreePath, agent.id);
    const remoteEvents = async function* (): AsyncGenerator<AgentEvent> {
      try { yield* backend!.run(); return; }
      catch (error) {
        if (options.signal?.aborted || !(error instanceof RemoteStageError) || !/channel closed|EPIPE|ECONNRESET/i.test(error.message)) throw error;
        let lastError: unknown = error;
        let synced = false;
        try { backend!.sync(); synced = true; syncedRemote = true; } catch (syncError) { if (syncError instanceof RemoteCasError) throw syncError; }
        backend!.close();
        for (let attempt = 0; attempt < 2; attempt++) {
          await (options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(5000 * (attempt + 1));
          if (options.signal?.aborted) throw lastError;
          if (!synced) {
            try { backend!.sync(); synced = true; syncedRemote = true; }
            catch (syncError) { if (syncError instanceof RemoteCasError) throw syncError; lastError = syncError; continue; }
          }
          const current = getAgent(agent.id)!;
          const next = new RemoteBackend({ ...backend!.options, pushBranch: backend!.options.branch,
            worktree: prepared ? { kind: "continue", remoteWorktreePath: prepared.worktreePath } : backend!.options.worktree,
            run: { ...backend!.options.run, prompt: "You were interrupted; continue the task where you left off.", sessionRef: current.resume_ref ?? undefined, resume: !!current.resume_ref, fork: false } });
          try {
            await next.prepare();
            backend = next;
            yield* next.run();
            return;
          } catch (reconnectError) {
            lastError = reconnectError;
            if (backend === next) { synced = false; try { next.sync(); synced = true; syncedRemote = true; } catch (syncError) { if (syncError instanceof RemoteCasError) throw syncError; } }
            next.close();
            if (options.signal?.aborted || reconnectError instanceof RemoteStageError && reconnectError.stage === "run" && !/channel closed|EPIPE|ECONNRESET/i.test(reconnectError.message)) throw reconnectError;
          }
        }
        throw new RemoteStageError("mid-run", lastError instanceof Error ? lastError.message : String(lastError));
      }
    };
    try {
    for await (const ev of backend ? remoteEvents() : runtime.run({
      routedPricing: (id) => routedPricing(id, config.models, billingSource(model)),
      prompt,
      cwd: worktree.path,
      baseEnv: freshAgentEnv(),
      ...(env ? { env } : {}),
      model,
      bin: resolved.bin,
      // Claude and grok adopt a pre-assigned UUID; codex ignores it and reports its own.
      sessionRef: resume ? agent.resume_ref! : uuid(),
      resume,
      // A fresh pr_fix run carries a continuation prompt but no conversation to fork.
      fork: !options.freshPromptSuffix && continuation && !agent.continuation_started_at && Boolean(agent.resume_ref),
      contextFile,
      agentSandbox: true,
      ...(resolvedPersona.permissions.access === "write" && runtimeHasPreActionGate(model.runtime) ? { gateCheck: selfCommand(["gate", "check", session.id, agent.id]) } : {}),
      mcpServers: [{ name: "tack", command: coordination.command, args: coordination.args, toolTimeoutSec: TASK_TIMEOUT_MS / 1000 + 60 }],
      logPath,
      ...(resolvedPersona.permissions.access === "read" ? { readOnly: true, disallowShell: true } : { sandbox: { ...sandbox, ...(resolvedPersona.permissions.network === "none" ? { allowedDomains: [], allowLocalBinding: false, unsandboxedCommands: [] } : {}) } }),
      signal: options.signal,
    })) {
      if (firstEvent) { firstEvent = false; setPhase("waiting for first response"); }
      if (!firstResponse && ev.type !== "session") {
        firstResponse = true; if (options.startupLogging) console.error(`[startup] first response after ${Date.now() - started}ms total`);
      }
      if (ev.type === "tool_call" && phase) { if (options.startupLogging) console.error(`[startup] ${phase} ${Date.now() - phaseStarted}ms`); phase = ""; }
      switch (ev.type) {
        case "session":
          setAgentResumeRef(agent.id, ev.ref);
          if (continuation)
            getDb().prepare("UPDATE agents SET continuation_started_at = COALESCE(continuation_started_at, ?) WHERE id = ?")
              .run(new Date().toISOString(), agent.id);
          break;
        case "usage":
          // Events replace this invocation's running total. Add the immutable
          // pre-run snapshot, never the previous event, to preserve earlier turns.
          setAgentUsage(agent.id, {
            input: agent.tokens_input + ev.input,
            output: agent.tokens_output + ev.output,
            cacheRead: agent.cache_read + ev.cacheRead,
            cacheWrite: agent.cache_write + ev.cacheWrite,
          });
          break;
        case "cost":
          setAgentCost(agent.id, agent.cost + ev.usd, ev.source);
          break;
        case "text":
          transcript += ev.text;
          appendAgentArtifact(session.id, agent.id, "transcript", ev.text);
          if (ev.text.trim()) feed("text", ev.text, ev.text);
          break;
        case "routed":
          setAgentRoutedModel(agent.id, ev.model);
          appendAgentArtifact(session.id, agent.id, "transcript", `\n→ routed to ${ev.model}\n`);
          break;
        case "tool_call":
          // Live "what is this agent doing right now" for the dashboard.
          setAgentActivity(agent.id, activityLabel(ev.tool, ev.input));
          appendAgentArtifact(session.id, agent.id, "transcript", `\n→ ${activityLabel(ev.tool, ev.input)}\n`);
          feed("tool_call", activityLabel(ev.tool, ev.input), { tool: ev.tool, input: ev.input ?? null });
          break;
        case "tool_result":
          recordToolResult({ sessionId: session.id, source: "agent", agentId: agent.id, tool: ev.tool, ok: ev.ok, preview: ev.preview });
          break;
        case "error":
          // Keep the latest error; the final one is the most relevant on failure.
          lastError = ev.message;
          break;
        case "done": {
          ok = ev.ok;
          const output = ev.summary?.trim() || transcript.trim();
          if (output) outputRef = writeAgentArtifact(session.id, agent.id, "output", output);
          if (output) feed("output", output, output);
          break;
        }
      }
      yield ev;
    }
    } catch (error) {
      if (!(error instanceof RemoteStageError) || error.stage !== "mid-run" || resolvedPersona.placement === "remote") throw error;
      const reason = `fallback mid-run: ${error.message}`;
      placement("local", null, reason);
      try { if (backend) { backend.sync(); syncedRemote = true; } } catch (syncError) { if (syncError instanceof RemoteCasError) throw syncError; }
      if (!syncedRemote && (!agent.branch || !agent.diff_base)) getDb().prepare("UPDATE agents SET diff_base = NULL WHERE id = ?").run(agent.id);
      backend?.close();
      releasePrimaryLock(session.id, project.name, agent.id);
      finished = { diffRef: null };
      getDb().prepare("UPDATE agents SET resume_ref = NULL WHERE id = ?").run(agent.id);
      return yield* runAgent(agent.id, config, { ...options, resume: false, fallbackReason: reason, freshPromptSuffix: "\n\nA remote attempt was interrupted; the branch may contain partial work." });
    }

    if (phase && options.startupLogging) console.error(`[startup] ${phase} ${Date.now() - phaseStarted}ms`);
    const diffRef = finishWorktree();
    setAgentRefs(agent.id, { outputRef, diffRef });
    if (diffRef) feed("diff", `${agent.id} diff (${readArtifact(diffRef).split("\n").length} lines)`, readArtifact(diffRef));
    // On failure, persist a reason so the dashboard can show it inline; a transcript
    // tail is a reasonable fallback when the runtime emitted no explicit error.
    if (!options.signal?.aborted) {
      if (!ok) setAgentError(agent.id, lastError ?? transcript.trim().slice(-500) ?? null);
      setAgentStatus(agent.id, ok ? "done" : "failed");
      feed("status", `${agent.id} ${ok ? "done" : "failed"}${!ok && lastError ? `: ${lastError}` : ""}`, { status: ok ? "done" : "failed", error: ok ? null : lastError });
    } else feed("status", `${agent.id} stopped`, { status: "stopped" });
    nudgePrWatch(agent, config, options.triggerPrWatch);

    return { ok, agent: getAgent(agent.id)! };
  } finally {
    if (onPrimary && !finished) {
      const diffRef = finishWorktree();
      if (diffRef) setAgentRefs(agent.id, { diffRef });
    }
  }
}

/**
 * The worktree an agent runs in. A normal agent forks off the repo's HEAD; a
 * fixer agent forks off its PR's current remote head (looked up via
 * `session_pr_id`), so its commits land on top of what reviewers see and can be
 * pushed onto the PR branch as a fast-forward. Both reuse an existing worktree on
 * resume/retry, and a continuation (a lineage fork or a requeued row) always runs in
 * its recorded worktree. A requeued `pr_fix` record's worktree is chosen per run by
 * `spawnPrFixAgent`: the conversation's own (reused), the lineage head's (continued)
 * or its own reset to the PR head (fresh), each with that run's `diff_base`.
 */
function agentWorktree(agent: AgentRow, repoPath: string, project: string, config: TackConfig, onPhase: (label: string) => void): Worktree {
  if (isPrFixAgent(agent) && agent.worktree_path === primaryWorktreePath(agent.session_id, project) && (agent.continues_agent_id || agent.continuation_prompt_ref)) {
    const lock = getPrimaryLock(agent.session_id, project);
    if (lock?.holder_agent_id !== agent.id || lock.pid !== process.pid)
      throw new Error(`Continuation ${agent.id} no longer holds its primary worktree lock`);
  }
  // Never replace a disappeared lineage cwd with a cold checkout: the runtime
  // conversation is tied to the original directory.
  if ((agent.continues_agent_id || (agent.continuation_prompt_ref && (!isPrFixAgent(agent) || agent.worktree_path))) &&
      (!agent.worktree_path || !existsSync(agent.worktree_path)))
    throw new Error(`Continuation worktree for ${agent.id} is missing`);
  if (runsInPrimary(agent, project)) return primaryWorktreeFor(agent, repoPath, project, config, onPhase);
  if (agent.continues_agent_id) {
    if (!agent.worktree_path || !agent.branch || !agent.diff_base)
      throw new Error(`Continuation ${agent.id} has no worktree/baseline`);
    onPhase("reusing worktree");
    return { repo: repoPath, path: agent.worktree_path, branch: agent.branch, base: agent.diff_base };
  }
  if (agent.continuation_prompt_ref && agent.worktree_path && agent.branch) {
    onPhase("reusing worktree");
    const existing = existingWorktree(repoPath, agent.worktree_path, agent.branch);
    // A requeued pr_fix record gets a new `diff_base` (the PR head it starts from) per
    // run, so its diff is only that run's work; workers keep their cumulative base.
    return isPrFixAgent(agent) && agent.diff_base ? { ...existing, base: agent.diff_base } : existing;
  }
  if (isReviewAgent(agent)) {
    const reviewed = agent.reviews_agent_id ? getAgent(agent.reviews_agent_id) : null;
    if (!agent.reviews_agent_id && agent.session_pr_id) {
      const pr = getSessionPr(agent.session_pr_id);
      if (!pr?.head_branch) throw new Error(`Review agent ${agent.id} has no PR head branch`);
      return ensureRemoteReviewWorktree(repoPath, agent.session_id, agent.id, pr.head_branch, pr.base_branch);
    }
    if (!reviewed?.branch || !reviewed.diff_base)
      throw new Error(`Review agent ${agent.id} has no reviewed branch/baseline`);
    return ensureReviewWorktree(repoPath, agent.session_id, agent.id, reviewed.branch, reviewed.diff_base);
  }
  if (isPrFixAgent(agent)) {
    const pr = agent.session_pr_id ? getSessionPr(agent.session_pr_id) : null;
    if (!pr?.head_branch)
      throw new Error(`fixer agent ${agent.id} has no PR head branch to work on (session_pr_id=${agent.session_pr_id})`);
    if (existsSync(join(sessionWorktreesRoot(agent.session_id), agent.id)))
      return ensurePrWorktree(repoPath, agent.session_id, agent.id, pr.head_branch);
    return acquirePrimaryWorktree(repoPath, agent.session_id, project, pr.head_branch, agent.id, process.pid);
  }
  return ensureWorktree(repoPath, agent.session_id, agent.id, project, config, onPhase);
}

function runsInPrimary(agent: AgentRow, project: string): boolean {
  if (isPrFixAgent(agent) || agent.workspace_type !== null) return false;
  if (agent.continues_agent_id || existsSync(join(sessionWorktreesRoot(agent.session_id), agent.id))) return false;
  // A conversation is tied to its cwd, so a continuation recorded elsewhere stays there.
  return !agent.continuation_prompt_ref || !agent.worktree_path || agent.worktree_path === primaryWorktreePath(agent.session_id, project);
}

function primaryWorktreeFor(agent: AgentRow, repoPath: string, project: string, config: TackConfig, onPhase: (label: string) => void): Worktree {
  const branch = agent.branch ?? `tack/${agent.session_id}/${agent.id}`;
  let startPoint: (() => StartPoint) | undefined;
  if (!agent.continuation_prompt_ref) {
    if (!isReviewAgent(agent)) {
      startPoint = () => ({ startPoint: resolveStartPoint(repoPath, project, config, onPhase) });
    } else if (!agent.reviews_agent_id && agent.session_pr_id) {
      const pr = getSessionPr(agent.session_pr_id);
      if (!pr?.head_branch) throw new Error(`Review agent ${agent.id} has no PR head branch`);
      startPoint = () => remoteReviewStart(repoPath, pr.head_branch!, pr.base_branch);
    } else {
      const reviewed = agent.reviews_agent_id ? getAgent(agent.reviews_agent_id) : null;
      if (!reviewed?.branch || !reviewed.diff_base)
        throw new Error(`Review agent ${agent.id} has no reviewed branch/baseline`);
      startPoint = () => localReviewStart(repoPath, reviewed.branch!, reviewed.diff_base!);
    }
  }
  return acquirePrimaryForBranch(repoPath, agent.session_id, project, { branch, startPoint, base: agent.diff_base ?? undefined }, agent.id, process.pid);
}

/**
 * A short, human-readable label for a tool call, shown as the agent's live activity
 * in the dashboard (e.g. `Bash: bun run typecheck`, `Edit src/foo.ts`). Pulls the
 * most telling field out of the (runtime-shaped, loosely-typed) tool input, falling
 * back to just the tool name.
 */
function activityLabel(tool: string, input: unknown): string {
  const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof obj[k] === "string" ? (obj[k] as string) : undefined);
  const detail =
    str("command") ?? str("file_path") ?? str("path") ?? str("pattern") ?? str("query") ?? str("url");
  const label = detail ? `${tool}: ${detail}` : tool;
  return label.replace(/\s+/g, " ").trim();
}

/** Convenience for the direct `tack agent` command: prepare + run inline. */
export async function* executeAgent(input: {
  session: SessionRow;
  project: Project;
  model: Model;
  prompt: string;
  config: TackConfig;
}): AsyncGenerator<AgentEvent, { ok: boolean; agent: AgentRow }> {
  const agent = prepareAgent(input);
  setAgentPid(agent.id, process.pid);
  for (;;) {
    try { return yield* runAgent(agent.id, input.config); }
    catch (error) {
      if (!(error instanceof PrimaryWorktreeLocked)) throw error;
      setAgentActivity(agent.id, `waiting for primary worktree held by ${error.holder.holder_agent_id}`);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

export function nudgePrWatch(agent: AgentRow, config: TackConfig, trigger = triggerPrWatch): void {
  if (!isPrFixAgent(agent) || !agent.session_pr_id) return;
  void Promise.resolve().then(() => trigger(agent.session_id, config, undefined, { prId: agent.session_pr_id! })).catch(() => {});
}
