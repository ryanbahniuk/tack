import pc from 'picocolors';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { modelForRole, resolveModel } from '../config/load';
import type { TackConfig } from '../config/schema';
import { LOGS_DIR, opsDir, TACK_HOME } from '../paths';
import { selectRuntime, resolveModelRuntime, pricingFor } from '../runtimes';
import { checkGatewaySupervisor, launchArgv } from '../runtimes/gateway';
import { costFromPricing } from '../runtimes/pricing';
import { upsertOperationalConversation } from '../db';
import type { RunOptions } from '../runtimes/types';
import { currentCodeVersion, currentConfigVersion, isCodeVersionStale } from '../process/version';
import { waitUntilGone } from '../process/wait';
import { selfCommand } from '../process/self';
import { uuid } from '../util/id';
import { OPS_APPROVAL_TOOLS, OPS_MCP_NAME } from '../mcp/ops-server';
import { tmuxAvailable, tmuxHasSession, tmuxKillSession, tmuxRequestExit, tmuxEnsureSession, tmuxSessionName, tmuxSetStatusHint, tmuxAttachArgs, tmuxClientEnv } from '../session/tmux';

type State = { model: string; resumeRef?: string; costRef?: string; codeVersion?: string; configVersion?: string };
export const OPS_RESTART_MESSAGE = 'Tack restarted the ops agent after a Tack code or config update. Your tools and instructions may have changed since earlier in this conversation, and your previous turn may have been cut off. Check what you can do with your current tools rather than relying on what you said earlier, for example about which tools you have, then carry on. Session, agent, PR and plan-approval state may have changed while you were down. Before reporting anything as open, pending, waiting or in progress, re-check it with list_sessions, show_session or recent_activity, or leave it out.';
export function opsStale(state: State | undefined, probes = { code: currentCodeVersion(), config: currentConfigVersion() }): boolean {
  return isCodeVersionStale(state?.codeVersion ?? null, probes.code) || isCodeVersionStale(state?.configVersion ?? null, probes.config);
}
export function opsState(model: string, resumeRef: string | undefined, versions = { code: currentCodeVersion(), config: currentConfigVersion() }): State {
  return { model, ...(resumeRef ? { resumeRef } : {}), codeVersion: versions.code, configVersion: versions.config };
}
export function opsDecision(alive: boolean, resumeRef: string | undefined, restart: boolean, stale = false): 'attach' | 'resume' | 'fresh' {
  return alive && !restart && !stale ? 'attach' : resumeRef ? 'resume' : 'fresh';
}
export function opsLaunchPlan(alive: boolean, resumeRef: string | undefined, restart: boolean, stale = false) {
  const decision = opsDecision(alive, resumeRef, restart, stale);
  return { kill: restart || (alive && stale), decision, refreshed: alive && stale && !restart, notify: decision === 'resume' && stale };
}
export function opsContext(): string {
  return 'You are the global Tack operations agent. Answer questions about current and historical Tack work using your introspection tools. This conversation is resumed across restarts, so session, agent, PR and approval status mentioned earlier may be stale. Never report it as current without re-checking it with tools such as list_sessions or show_session in the same turn. For session, agent, PR, cost or other Tack state that introspection tools do not answer directly, including counts, aggregates, filters, joins and history, call tack_db_schema and then query_tack_db with read-only SQL; never try to modify the DB, and prefer purpose-built tools when they fit. When introspection tools do not cover something, read files under the Tack home directly with Read, Grep and Glob, including session supervisor directories, logs, snapshots and ops state; never edit files under the Tack home with file tools. Change the Tack config only through update_config. List, add, reorder, complete and promote to-dos with the to-do tools; complete_todo and promote_todo need human approval, and to-do state comes only from these tools. Run lifecycle actions when asked. Never approve plans, send keys or messages into a session TUI, spawn agents, or open PRs. New sessions you create wait for human plan approval in the dashboard. Answer questions about how Tack works using tack_cli_help for commands and flags, search_tack_docs and read_tack_docs with README for user-facing behavior including dashboard keys, config reference and troubleshooting, SPEC for design and rationale, and GUARDRAILS for what each agent kind can do, who approves what and how it is sandboxed. For questions about what Tack itself costs to run, use operational_cost, which separates operational spend from session work. Use read_config to understand how this install is configured. When the human asks to change a config setting, call preview_config_update with the changes and a reason in the human\'s terms. Then write, as plain chat text, the reason, the changed paths, every warning, and the full diff verbatim in a ```diff block, immediately before calling update_config with its previewId. The form is only a short Accept/Decline prompt pointing at the change written above it. Accept writes it. On Decline or a dismissed form, ask in chat what to change, in one short question, and end your turn. A plain chat \'yes\' is never approval. Only direct them to tack config edit when the returned note says so (form unavailable or an error), not after a decline, and relay the error or note. After a write, tell the human which changes need tack session restart and that ops reloads when reopened or immediately with tack ops --restart. Name the documentation section you relied on. For internals or behavior the docs do not cover, use list_tack_source, search_tack_source and read_tack_source; tests in test/ capture intent. Cite path:line. Never read a Tack project checkout or snapshot for Tack\'s own code. When the docs, help and source tools do not cover something, say so rather than guessing.';
}
/** Codex has no pre-assigned conversation id, so its state carries a generated
 * `costRef` that keys the conversation's cumulative cost row instead. */
export function recoverOpsCost(config: TackConfig, state: State | undefined, cwd = opsDir(), upsert = upsertOperationalConversation): void {
  try {
    const ref = state?.resumeRef ?? state?.costRef;
    if (!state || !ref) return;
    const model = resolveModel(config, state.model);
    const usage = selectRuntime(model.runtime).recoverUsage({ sessionRef: state.resumeRef, cwd });
    if (!usage) return;
    const usd = costFromPricing(pricingFor(model), usage);
    upsert('ops', ref, model.key, usage, usd ?? 0, usd === null ? null : 'pricing');
  } catch { /* best-effort */ }
}
export function opsRunOptions({ cwd, model, bin, prompt, resume, sessionRef, contextFile, mcp }: { cwd: string; model: RunOptions['model']; bin: string; prompt: string; resume: boolean; sessionRef?: string; contextFile: string; mcp: { command: string; args: string[] } }): RunOptions {
  return { prompt, cwd, model, bin, readOnly: true, disallowShell: true, addDirs: [TACK_HOME], trustedDirs: [cwd, TACK_HOME], resume, sessionRef, contextFile, mcpServers: [{ name: OPS_MCP_NAME, ...mcp, ...(model.runtime === 'codex' ? { env: { TACK_OPS_GATED_DISABLED: '1' } } : {}) }], approvalTools: OPS_APPROVAL_TOOLS, approvalPrompt: 'Run this Tack action?', logPath: join(LOGS_DIR, 'ops', 'ops.log') };
}
export function opsAttachEnv(env: NodeJS.ProcessEnv, tmux: boolean): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  delete result.TACK_ATTACHED_SESSION;
  if (tmux) result.TACK_ATTACHED_OPS = '1';
  else delete result.TACK_ATTACHED_OPS;
  return result;
}
export async function launchOps(config: TackConfig, restart = false): Promise<{ code: number; detached: boolean }> {
  const cwd = opsDir(), statePath = join(cwd, 'state.json');
  mkdirSync(cwd, { recursive: true });
  let state: State | undefined;
  try { state = JSON.parse(readFileSync(statePath, 'utf8')) as State; } catch { /* no previous conversation */ }
  if (state && !state.resumeRef && !state.costRef) {
    state.costRef = uuid();
    try { writeFileSync(statePath, JSON.stringify(state)); } catch { /* cost is best-effort */ }
  }
  const available = tmuxAvailable(), name = tmuxSessionName('ops');
  const alive = available && tmuxHasSession(name);
  const plan = opsLaunchPlan(alive, state?.resumeRef, restart, opsStale(state));
  const decision = plan.decision;
  if (plan.kill && available && alive) {
    recoverOpsCost(config, state, cwd);
    tmuxRequestExit('ops');
    if (!await waitUntilGone(() => tmuxHasSession(name))) tmuxKillSession('ops');
  }
  if (plan.refreshed) console.log(pc.dim('Refreshing ops onto new Tack code…'));
  let useTmux = decision === 'attach';
  let spec: ReturnType<ReturnType<typeof selectRuntime>['interactiveCommand']> | undefined;
  if (!useTmux) {
    const model = state ? resolveModel(config, state.model) : modelForRole(config, 'supervisor');
    checkGatewaySupervisor(model);
    const resumeRef = decision === 'resume' ? state?.resumeRef : model.runtime === 'claude' ? uuid() : undefined;
    state = { ...opsState(model.key, resumeRef), ...(resumeRef ? {} : { costRef: uuid() }) };
    writeFileSync(statePath, JSON.stringify(state));
    const contextFile = join(cwd, 'context.md');
    writeFileSync(contextFile, opsContext());
    const runtime = selectRuntime(model.runtime), mcp = selfCommand(['__ops-mcp']);
    const opts = opsRunOptions({ prompt: plan.notify ? OPS_RESTART_MESSAGE : '', cwd, model, bin: resolveModelRuntime(config, model).bin, resume: decision === 'resume', sessionRef: resumeRef, contextFile, mcp });
    spec = runtime.interactiveCommand(opts);
    runtime.prepareInteractive?.(opts);
    useTmux = available && tmuxEnsureSession('ops', cwd, spec, 'tack ops');
  }
  if (useTmux) tmuxSetStatusHint('ops', 'tack ops');
  const command = useTmux ? ['tmux', ...tmuxAttachArgs(name)] : launchArgv(spec!);
  const env = opsAttachEnv(useTmux ? tmuxClientEnv() : { ...process.env, ...spec!.env }, useTmux);
  const proc = Bun.spawn(command, { cwd, env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
  const code = await proc.exited;
  recoverOpsCost(config, state, cwd);
  return { code, detached: useTmux && tmuxHasSession(name) };
}
