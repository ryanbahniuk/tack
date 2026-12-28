import { currentTackSource, listTackSource, searchTackSource, readTackSource } from '../ops/source';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { renderUsage, type CommandDef, type Resolvable } from 'citty';
import { docsIndex, findSection, searchDocs } from '../ops/docs';
import { confirmConfigUpdate, createConfigPreviews, previewConfigUpdate, readConfigView } from './config-tools';
import { ConfigChangeSchema } from '../config/mutate';
import { join } from 'node:path';
import { loadConfig, modelForRole } from '../config/load';
import { isPrFixAgent, createTodo, listTodos, moveTodo, completeTodo, listAgents, listSessionPrs, connectorCostBySession, agentCostBySession, countOpenPrFeedbackByPr, getAgent, getSession, latestSharedContext, listAgentsBySession, listPendingAmendmentsBySession, listPrDependencies, listSessionJiraTicketsBySession, listSessionPrsBySession, listSessions } from '../db';
import { sessionLive, sessionWorking, sessionNeedsInput, sessionUnread } from '../cli/liveness';
import { agentArtifactPath, readArtifact } from '../artifacts/store';
import { claudeReportTranscriptPath, extractReportTranscript, readReportFile, reportExcerpt } from '../session/bug-report';
import { tmuxCapturePane, tmuxListSessions } from '../session/tmux';
import { readPastSession, searchPastSessions, sessionSummaryText } from '../session/summary';
import { LOGS_DIR } from '../paths';
import { archiveSession, closeSessionPrs, deleteSession, holdSession, stopSession, unarchiveSession, unholdSession } from '../session/lifecycle';
import { restartSession, parkRestartedSupervisor } from '../session/restart';
import { startRemoteReview } from '../session/review';
import { setPrFix } from '../session/pr-fix';
import { triggerPrWatch } from '../prwatch/watch';
import { createSupervisorSession, superviseInteractive, writeSupervisorPrompt } from '../supervisor/supervise';
import { spawnSessionTitler } from '../session/title';
import { costReport } from '../ops/cost';
import { queryTackDb, tackDbSchema } from '../ops/sql';
import { promoteTodo, reconcileTodos, resolveTodoRef } from '../todo/todos';
import { todoSessionStatus } from '../todo/status';
import { recordSessionEvent, recordToolCalls } from '../session/events';

const OPS_SESSION_WRITES = new Set(['create_session', 'hold_session', 'unhold_session', 'unarchive_session', 'start_review', 'set_pr_fix', 'poll_prs', 'archive_session', 'stop_session', 'restart_session', 'delete_session']);

function opsTargetSession(tool: string, args: unknown, result: unknown): string | null {
  if (typeof (args as { sessionId?: unknown } | null)?.sessionId === 'string') return (args as { sessionId: string }).sessionId;
  if (tool !== 'create_session') return null;
  try { return JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text).id ?? null; } catch { return null; }
}

export const OPS_MCP_NAME = 'tack-ops';
export const OPS_APPROVAL_TOOLS = ['archive_session', 'stop_session', 'restart_session', 'delete_session', 'complete_todo', 'promote_todo'].map(name => `mcp__${OPS_MCP_NAME}__${name}`);
const result = (value: unknown) => { const json = JSON.stringify(value ?? null); const excerpt = reportExcerpt(json, 100000); return { content: [{ type: 'text' as const, text: excerpt === json ? json : JSON.stringify(excerpt) }] }; };
const sid = z.string().min(1);
const tail = z.number().int().min(100).max(50000).optional();

function views(includeArchived = false) {
  const sessions = listSessions(includeArchived), ids = sessions.map(s => s.id);
  const agents = listAgentsBySession(ids), prs = listSessionPrsBySession(ids), tickets = listSessionJiraTicketsBySession(ids), amendments = listPendingAmendmentsBySession(ids), costs = agentCostBySession(ids), connectorCosts = connectorCostBySession(ids), feedback = countOpenPrFeedbackByPr(ids);
  const tmux = sessions.some(s => s.status !== 'archived') ? tmuxListSessions() : new Set<string>();
  return sessions.map(s => {
    const aa = agents.get(s.id) ?? [], pp = prs.get(s.id) ?? [];
    const counts = (values: string[]) => values.reduce<Record<string, number>>((a, v) => { a[v] = (a[v] ?? 0) + 1; return a; }, {});
    const base = { id: s.id, title: s.title, status: s.status, created_at: s.created_at, updated_at: s.updated_at, live: sessionLive(s, tmux), working: sessionWorking(s, tmux), needsInput: sessionNeedsInput(s), unread: sessionUnread(s, aa), awaiting_reason: s.awaiting_reason, cost: (s.cost ?? 0) + (costs.get(s.id) ?? 0) + (connectorCosts.get(s.id) ?? 0), agentCounts: counts(aa.map(a => a.status)), prCounts: counts(pp.map(p => p.state ?? 'unknown')), jiraKeys: (tickets.get(s.id) ?? []).map(t => t.key) };
    return { session: s, base, agents: aa, prs: pp.map(p => ({ ...p, watch: { openFeedback: feedback.get(p.id) ?? 0, fixing: aa.some(a => isPrFixAgent(a) && a.fix_target_pr_id === p.id && (a.status === 'pending' || a.status === 'running' || (a.status === 'done' && !a.post_fixed_at))), dependency: listPrDependencies(s.id).find(d => d.downstream_pr_id === p.id && ['waiting_merge', 'waiting_release', 'bump_queued'].includes(d.status))?.package } })), tickets: tickets.get(s.id) ?? [], amendments: amendments.get(s.id) ?? [] };
  });
}
async function resolve<T>(value: Resolvable<T>): Promise<T> {
  return typeof value === 'function' ? await (value as () => T | Promise<T>)() : await value;
}
async function cliHelp(cli: CommandDef | undefined, path: string[]): Promise<string> {
  if (!cli) throw new Error('CLI help is unavailable: no command tree was provided.');
  let cmd = cli, parent: CommandDef | undefined;
  for (const name of path) {
    const children = cmd.subCommands ? await resolve(cmd.subCommands) : {};
    const names = Object.keys(children).filter(key => !key.startsWith('__'));
    if (!names.includes(name)) throw new Error(`Unknown command "${name}". Valid subcommands: ${names.join(', ') || '(none)'}`);
    parent = cmd;
    cmd = await resolve(children[name]!);
  }
  const children = cmd.subCommands ? await resolve(cmd.subCommands) : undefined;
  const visible = children && Object.fromEntries(Object.entries(children).filter(([name]) => !name.startsWith('__')));
  return renderUsage({ ...cmd, subCommands: visible }, parent);
}
export async function runOpsServer(opts: { cli?: CommandDef } = {}): Promise<void> {
  const server = new McpServer({ name: OPS_MCP_NAME, version: '1.0.0' });
  recordToolCalls(server, ({ tool, args, ok, summary, result }) => {
    if (!OPS_SESSION_WRITES.has(tool)) return;
    const sessionId = opsTargetSession(tool, args, result);
    if (sessionId) recordSessionEvent({ sessionId, source: 'ops', type: 'tool_call', summary: `ops ${tool}${ok ? '' : ' failed'}${summary ? `: ${summary}` : ''}`, body: { tool, args: args ?? null, ok, result: summary } });
  });
  server.registerTool('tack_docs_index', { description: 'List built-in Tack documentation sections.', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => result(docsIndex()));
  server.registerTool('read_tack_docs', { description: 'Read a built-in Tack documentation section.', inputSchema: { doc: z.enum(['readme', 'spec', 'guardrails']), section: sid, tailChars: tail }, annotations: { readOnlyHint: true } }, async ({ doc, section, tailChars }) => result(reportExcerpt(findSection(doc, section).text, tailChars ?? 50000, tailChars !== undefined)));
  server.registerTool('search_tack_docs', { description: 'Search built-in Tack documentation.', inputSchema: { query: sid, limit: z.number().int().min(1).max(25).optional() }, annotations: { readOnlyHint: true } }, async ({ query, limit }) => result(searchDocs(query, limit ?? 8)));
  server.registerTool('list_tack_source', { description: 'List source files of the running Tack build, embedded in the binary or read from the install.', inputSchema: { dir: z.string().optional() }, annotations: { readOnlyHint: true } }, async args => result(listTackSource(await currentTackSource(), args)));
  server.registerTool('search_tack_source', { description: 'Search source of the running Tack build, embedded in the binary or read from the install.', inputSchema: { query: sid, regex: z.boolean().optional(), path: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }, annotations: { readOnlyHint: true } }, async args => result(searchTackSource(await currentTackSource(), args)));
  server.registerTool('read_tack_source', { description: 'Read source of the running Tack build, embedded in the binary or read from the install.', inputSchema: { path: sid, startLine: z.number().int().min(1).optional(), endLine: z.number().int().min(1).optional() }, annotations: { readOnlyHint: true } }, async args => result(readTackSource(await currentTackSource(), args)));
  server.registerTool('tack_cli_help', { description: 'Show Tack command usage and flags.', inputSchema: { command: z.array(z.string()).optional() }, annotations: { readOnlyHint: true } }, async ({ command }) => result(reportExcerpt(await cliHelp(opts.cli, command ?? []), 50000)));
  server.registerTool('read_config', { description: 'Read the redacted Tack config.', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => result(await readConfigView(undefined, { canWrite: true })));
  const previews = createConfigPreviews();
  server.registerTool('preview_config_update', {
    description: "Compute and validate a change to the human's Tack config without writing it, only when the human asks. Returns a previewId and the diff to show in chat before update_config. Paths are segment lists; in projects/personas/connections a segment names the entry by `name`, in models by `key` (e.g. [\"models\",\"gpt-5.1\",\"effort\"]). Setting a new name/key appends a full entry. unset deletes a key (back to its default) or removes an entry. Redacted env/header values cannot be written back; set their real values or leave them untouched.",
    inputSchema: { changes: z.array(ConfigChangeSchema).min(1).describe('Applied in order, all or nothing.'), reason: z.string().describe("Why, in the human's terms.") },
    annotations: { readOnlyHint: true },
  }, async ({ changes, reason }) => result(await previewConfigUpdate(previews, changes, reason)));
  server.registerTool('update_config', {
    description: "Ask the human to Accept or Decline a previewed config change, and write it on Accept. Call only after writing the preview's reason, changed paths, warnings and full diff in chat. Each previewId works once.",
    inputSchema: { previewId: z.string() },
  }, async ({ previewId }) => result(await confirmConfigUpdate(server.server, previews, previewId)));
  const requireView = (id: string) => { const v = views(true).find(v => v.session.id === id); if (!v) throw new Error(`Unknown session ${id}`); return v; };
  server.registerTool('tack_db_schema', { description: 'Tables, columns, keys and indexes of the Tack state database, for writing query_tack_db SQL.', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => result(tackDbSchema()));
  server.registerTool('query_tack_db', { description: 'Run one read-only SELECT/WITH/EXPLAIN statement against the Tack state DB. Timestamps are ISO-8601 text. Prefer list_sessions, show_session, recent_activity and operational_cost when they answer the question.', inputSchema: { sql: z.string().min(1), params: z.array(z.union([z.string(), z.number(), z.null()])).optional(), limit: z.number().int().min(1).max(2000).optional() }, annotations: { readOnlyHint: true } }, async args => result(queryTackDb(args)));
  server.registerTool('list_sessions', { description: 'List Tack sessions.', inputSchema: { includeArchived: z.boolean().optional(), status: z.string().optional(), query: z.string().optional(), since: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }, annotations: { readOnlyHint: true } }, async ({ includeArchived, status, query, since, limit }) => result(views(includeArchived).filter(v => (!status || v.base.status === status) && (!query || (v.base.title ?? '').toLowerCase().includes(query.toLowerCase())) && (!since || v.base.updated_at >= since)).slice(0, limit ?? 100).map(v => v.base)));
  server.registerTool('show_session', { description: 'Inspect a session.', inputSchema: { sessionId: sid }, annotations: { readOnlyHint: true } }, async ({ sessionId }) => { const v = requireView(sessionId); return result({ ...v.base, prompt: reportExcerpt(readReportFile(join(LOGS_DIR, sessionId, 'supervisor.prompt')), 12000), summary: reportExcerpt(sessionSummaryText(v.session), 12000), contract: reportExcerpt(readArtifact(latestSharedContext(sessionId)?.body_ref), 12000), agents: v.agents, prs: v.prs, tickets: v.tickets, amendments: v.amendments }); });
  server.registerTool('read_session_conversation', { description: 'Read the supervisor conversation.', inputSchema: { sessionId: sid, tailChars: tail }, annotations: { readOnlyHint: true } }, async ({ sessionId, tailChars }) => { const s = requireView(sessionId).session, path = claudeReportTranscriptPath(s), transcript = path ? readReportFile(path, true) : ''; return result({ source: transcript ? 'transcript' : 'pane', text: reportExcerpt(transcript ? extractReportTranscript(transcript) : tmuxCapturePane(sessionId), tailChars ?? 12000, true) }); });
  server.registerTool('read_agent_output', { description: 'Read an agent artifact.', inputSchema: { sessionId: sid, agentId: sid, kind: z.enum(['output','diff','prompt','transcript','review']), tailChars: tail }, annotations: { readOnlyHint: true } }, async ({ sessionId, agentId, kind, tailChars }) => { requireView(sessionId); const a = getAgent(agentId); if (!a || a.session_id !== sessionId) throw new Error('Agent does not belong to session'); const ref = kind === 'transcript' ? null : a[`${kind}_ref`]; return result(reportExcerpt((ref ? readReportFile(ref, true) : '') || readReportFile(agentArtifactPath(sessionId, agentId, kind), true), tailChars ?? 12000, true)); });
  server.registerTool('search_sessions', { description: 'Search session history.', inputSchema: { query: z.string().optional(), project: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }, annotations: { readOnlyHint: true } }, async args => result(searchPastSessions(args)));
  server.registerTool('read_session_history', { description: 'Read session history.', inputSchema: { sessionId: sid }, annotations: { readOnlyHint: true } }, async ({ sessionId }) => result(readPastSession(sessionId)));
  server.registerTool('recent_activity', { description: 'Recent and in-flight work.', inputSchema: { since: z.string() }, annotations: { readOnlyHint: true } }, async ({ since }) => { const all = views(true); const agent = (a: typeof all[number]['agents'][number]) => ({ id: a.id, session_id: a.session_id, project: a.project_name, status: a.status, finished_at: a.finished_at }); return result({ sessions: all.filter(v => v.session.created_at >= since || (v.session.status === 'archived' && v.session.updated_at >= since)).map(v => v.base), agents: all.flatMap(v => v.agents.filter(a => a.finished_at && a.finished_at >= since).map(agent)), prs: all.flatMap(v => v.prs.filter(p => p.created_at >= since || (p.merged_at && p.merged_at >= since)).map(p => ({ id: p.id, session_id: p.session_id, url: p.url, state: p.state, created_at: p.created_at, merged_at: p.merged_at }))), inFlight: { sessions: all.filter(v => v.base.live || v.base.working).map(v => v.base), agents: all.flatMap(v => v.agents.filter(a => a.status === 'running').map(agent)) } }); });
  server.registerTool('operational_cost', { description: "What Tack costs to run: operational LLM spend (titles, summaries, Jira checks, projections, publishing, ops) by kind, beside session-work cost (supervisor + agents). Operational cost is never part of session cost.", inputSchema: { days: z.number().int().min(1).max(3650).optional() }, annotations: { readOnlyHint: true } }, async ({ days }) => result(costReport(days)));
  server.registerTool('list_personas', { description: 'List personas with their models, runtimes and permissions.', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => result((await loadConfig()).personas));
  server.registerTool('list_todos', { description: 'List to-dos and their session status.', inputSchema: { includeDone: z.boolean().optional() }, annotations: { readOnlyHint: true } }, async ({ includeDone }) => {
    reconcileTodos();
    const todos = listTodos({ includeDone });
    const tmux = todos.some(t => t.session_id) ? tmuxListSessions() : undefined;
    return result(todos.map(t => ({ id: t.id, position: t.position, title: t.title, session_id: t.session_id, completed_at: t.completed_at, completed_reason: t.completed_reason, status: t.session_id ? todoSessionStatus({ session: getSession(t.session_id), agents: listAgents(t.session_id), prs: listSessionPrs(t.session_id), tmuxSessions: tmux }).label : null })));
  });
  server.registerTool('add_todo', { description: 'Add a to-do.', inputSchema: { text: z.string().trim().min(1) } }, async ({ text }) => result(createTodo(text)));
  server.registerTool('move_todo', { description: 'Reorder a to-do by position or ID.', inputSchema: { ref: sid, position: z.number().int().min(1) } }, async ({ ref, position }) => result(moveTodo(resolveTodoRef(ref).id, position)));
  server.registerTool('create_session', { description: 'Create and park a session for human plan approval.', inputSchema: { problem: sid } }, async ({ problem }) => { const config = await loadConfig(); const model = modelForRole(config, 'supervisor'); if (model.runtime !== 'claude') throw new Error('Session creation requires a supervisor runtime that supports human plan approval.'); const session = createSupervisorSession(problem, config, model); writeSupervisorPrompt(session.id, problem); spawnSessionTitler(session.id); const r = await superviseInteractive({ session, prompt: problem, resume: false, config, park: true }); return result({ id: session.id, parked: r.detached }); });
  server.registerTool('hold_session', { description: 'Hold a session.', inputSchema: { sessionId: sid } }, async ({ sessionId }) => { holdSession(sessionId); return result('ok'); });
  server.registerTool('unhold_session', { description: 'Unhold a session.', inputSchema: { sessionId: sid } }, async ({ sessionId }) => { await unholdSession(sessionId, await loadConfig()); return result('ok'); });
  server.registerTool('unarchive_session', { description: 'Unarchive a session.', inputSchema: { sessionId: sid } }, async ({ sessionId }) => result(unarchiveSession(sessionId, await loadConfig().catch(() => null))));
  server.registerTool('start_review', { description: 'Start a requested review.', inputSchema: { sessionId: sid, persona: sid, prompt: z.string().optional(), prId: z.string().optional() } }, async ({ sessionId, persona, prompt, prId }) => result(startRemoteReview(await loadConfig(), sessionId, { persona, prompt, prId })));
  server.registerTool('set_pr_fix', { description: 'Set automatic PR fixes.', inputSchema: { sessionId: sid, enabled: z.boolean(), prId: z.string().optional() } }, async ({ sessionId, enabled, prId }) => { await setPrFix(sessionId, enabled, await loadConfig(), { prId }); return result('ok'); });
  server.registerTool('poll_prs', { description: 'Poll PRs.', inputSchema: { sessionId: sid, prId: z.string().optional() } }, async ({ sessionId, prId }) => result(await triggerPrWatch(sessionId, await loadConfig(), undefined, { prId })));
  const closePrsFor = async (sessionId: string, reason: 'archived' | 'deleted') => { const { closed, failed } = await closeSessionPrs(sessionId, await loadConfig(), reason); return { closedPrs: closed.map(pr => pr.url), failedPrs: failed.map(f => ({ url: f.pr.url, error: f.error })) }; };
  const requireApprovalSupport = () => { if (process.env.TACK_OPS_GATED_DISABLED === '1') throw new Error('This runtime cannot enforce per-call approval for this action.'); };
  server.registerTool('complete_todo', { description: 'Complete a to-do by position or ID.', inputSchema: { ref: sid } }, async ({ ref }) => { requireApprovalSupport(); return result(completeTodo(resolveTodoRef(ref).id, 'manual')); });
  server.registerTool('promote_todo', { description: 'Promote a to-do to a supervisor session.', inputSchema: { ref: sid } }, async ({ ref }) => { requireApprovalSupport(); return result(await promoteTodo(ref, await loadConfig())); });
  server.registerTool('archive_session', { description: "Archive a session. Closes the session's open PRs that Tack opened (adopted PRs stay open) before archiving.", inputSchema: { sessionId: sid } }, async ({ sessionId }) => { requireApprovalSupport(); const prs = await closePrsFor(sessionId, 'archived'); archiveSession(sessionId); return result({ archived: sessionId, ...prs }); });
  server.registerTool('stop_session', { description: 'Stop a session.', inputSchema: { sessionId: sid } }, async ({ sessionId }) => { requireApprovalSupport(); stopSession(sessionId); return result('ok'); });
  server.registerTool('restart_session', { description: 'Restart a session.', inputSchema: { sessionId: sid } }, async ({ sessionId }) => { requireApprovalSupport(); const config = await loadConfig(), restart = await restartSession(sessionId, config), parked = await parkRestartedSupervisor(sessionId, config); return result({ restart, parked }); });
  server.registerTool('delete_session', { description: "Delete a session. Closes the session's open PRs that Tack opened (adopted PRs stay open) before deleting.", inputSchema: { sessionId: sid } }, async ({ sessionId }) => { requireApprovalSupport(); const prs = await closePrsFor(sessionId, 'deleted'); deleteSession(sessionId, await loadConfig().catch(() => null)); return result({ deleted: sessionId, ...prs }); });
  await server.connect(new StdioServerTransport());
}
