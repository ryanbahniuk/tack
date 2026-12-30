import { STARTER_CONFIG } from '../config/starter';
import { expect, spyOn, test, mock } from 'bun:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CommandDef } from 'citty';
import * as configTools from '../mcp/config-tools';
import { OPS_APPROVAL_TOOLS, runOpsServer } from '../mcp/ops-server';

test('ops exposes only the planned tools and gates destructive actions', async () => {
  const connect = spyOn(McpServer.prototype, 'connect').mockResolvedValue();
  const register = spyOn(McpServer.prototype, 'registerTool');
  try {
    await runOpsServer();
    const names: string[] = register.mock.calls.map(c => String(c[0])).sort();
    expect(names).toEqual(['list_tack_source', 'search_tack_source', 'read_tack_source', 'tack_docs_index', 'read_tack_docs', 'search_tack_docs', 'tack_cli_help', 'read_config', 'preview_config_update', 'update_config', 'list_sessions', 'show_session', 'read_session_conversation', 'read_agent_output', 'search_sessions', 'read_session_history', 'recent_activity', 'list_personas', 'operational_cost', 'tack_db_schema', 'query_tack_db', 'create_session', 'hold_session', 'unhold_session', 'unarchive_session', 'start_review', 'set_pr_fix', 'poll_prs', 'archive_session', 'stop_session', 'restart_session', 'delete_session', 'list_todos', 'add_todo', 'move_todo', 'complete_todo', 'promote_todo'].sort());
    for (const name of ['list_tack_source', 'search_tack_source', 'read_tack_source', 'tack_db_schema', 'query_tack_db', 'list_todos']) {
      const call = register.mock.calls.find(c => c[0] === name)!;
      expect((call[1] as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint).toBe(true);
      expect(OPS_APPROVAL_TOOLS).not.toContain(`mcp__tack-ops__${name}`);
    }
    expect(OPS_APPROVAL_TOOLS).toEqual(['archive_session', 'stop_session', 'restart_session', 'delete_session', 'complete_todo', 'promote_todo'].map(n => `mcp__tack-ops__${n}`));
  } finally { register.mockRestore(); connect.mockRestore(); }
});

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { addSharedContext, createAgent, createSession, getDb, setAgentRefs, setAgentStatus, setSessionStatus, upsertSessionPr, createTodo, getTodo, linkTodoSession } from '../db';
import { writeAgentArtifact, writeSharedContext } from '../artifacts/store';
import * as tmux from '../session/tmux';
import * as reports from '../session/bug-report';
import * as config from '../config/load';
import * as supervise from '../supervisor/supervise';
import * as title from '../session/title';
import { readPastSession, searchPastSessions } from '../session/summary';

async function handlers(cli?: CommandDef) {
  const connect = spyOn(McpServer.prototype, 'connect').mockResolvedValue();
  const register = spyOn(McpServer.prototype, 'registerTool');
  await runOpsServer({ cli });
  const map = new Map(register.mock.calls.map(c => [String(c[0]), c[2]]));
  register.mockRestore(); connect.mockRestore();
  return async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const handler = map.get(name) as unknown as (args: unknown) => Promise<{ content: { text: string }[] }>;
    return JSON.parse((await handler(args)).content[0]!.text);
  };
}

test('introspection reads session fixtures, artifacts, history and current activity', async () => {
  const call = await handlers();
  const token = `ops${Math.random().toString(36).slice(2)}`;
  const since = new Date().toISOString();
  const active = createSession({ title: `${token} active`, runtime: 'claude' });
  const archived = createSession({ title: `${token} archived` });
  setSessionStatus(archived.id, 'archived');
  getDb().run("UPDATE sessions SET updated_at = ? WHERE id = ?", ['2000-01-01', archived.id]);
  const agent = createAgent({ sessionId: active.id, projectName: 'ops-fixture' });
  const foreign = createAgent({ sessionId: archived.id, projectName: 'ops-fixture' });
  setAgentStatus(agent.id, 'running');
  setAgentStatus(foreign.id, 'done');
  const ref = writeAgentArtifact(active.id, agent.id, 'output', 'x'.repeat(2000));
  setAgentRefs(agent.id, { outputRef: ref });
  addSharedContext({ sessionId: active.id, authoredBy: 'supervisor', bodyRef: writeSharedContext(active.id, 1, 'fixture contract') });
  upsertSessionPr({ sessionId: active.id, url: 'https://example.test/pull/1', projectName: 'ops-fixture', title: 'fixture PR', state: 'open' });
  const listed = await call('list_sessions', { query: token });
  expect(listed.map((s: any) => s.id)).toContain(active.id);
  expect(listed.map((s: any) => s.id)).not.toContain(archived.id);
  expect((await call('list_sessions', { includeArchived: true, query: token.toUpperCase() })).map((s: any) => s.id)).toContain(archived.id);
  expect((await call('list_sessions', { includeArchived: true, query: token, since: '2020-01-01' })).map((s: any) => s.id)).not.toContain(archived.id);
  const shown = await call('show_session', { sessionId: active.id });
  expect(shown.summary).toContain('fixture contract');
  expect(shown.contract).toBe('fixture contract');
  expect(shown.agents.map((a: any) => a.id)).toContain(agent.id);
  expect(shown.prs[0].title).toBe('fixture PR');
  expect((await call('read_agent_output', { sessionId: active.id, agentId: agent.id, kind: 'output', tailChars: 100 })).length).toBeLessThanOrEqual(100);
  await expect(call('read_agent_output', { sessionId: active.id, agentId: foreign.id, kind: 'output' })).rejects.toThrow('does not belong');
  expect(await call('search_sessions', { query: token, project: 'ops-fixture' })).toEqual(searchPastSessions({ query: token, project: 'ops-fixture' }));
  expect(await call('read_session_history', { sessionId: active.id })).toEqual(readPastSession(active.id));
  const recent = await call('recent_activity', { since });
  expect(recent.inFlight.agents.map((a: any) => a.id)).toContain(agent.id);
  expect(recent.agents.map((a: any) => a.id)).toContain(foreign.id);
  expect(recent.prs.map((p: any) => p.session_id)).toContain(active.id);
  const future = await call('recent_activity', { since: '9999-01-01' });
  expect(future.prs).toEqual([]);
  expect(future.agents).toEqual([]);
  const dir = mkdtempSync(join(tmpdir(), 'ops-transcript-'));
  const path = join(dir, 'transcript.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ type: 'user', message: { content: 'hello transcript' } }));
  const pathSpy = spyOn(reports, 'claudeReportTranscriptPath').mockReturnValue(path);
  const paneSpy = spyOn(tmux, 'tmuxCapturePane').mockReturnValue('pane fallback');
  try {
    expect(await call('read_session_conversation', { sessionId: active.id })).toEqual({ source: 'transcript', text: 'user: hello transcript' });
    pathSpy.mockReturnValue(join(dir, 'missing'));
    expect(await call('read_session_conversation', { sessionId: active.id })).toEqual({ source: 'pane', text: 'pane fallback' });
  } finally { pathSpy.mockRestore(); paneSpy.mockRestore(); }
});

test('creation parks the selected Claude model and rejects Codex before inserting a session', async () => {
  const call = await handlers();
  const configPath = join(mkdtempSync(join(tmpdir(), 'ops-config-')), 'config.ts');
  writeFileSync(configPath, `export default ${JSON.stringify({ models: ['claude','codex'].map(runtime => ({ key: runtime, name: runtime, id: runtime, provider: 'test', runtime, version: '1' })), roles: { supervisor: ['claude','codex'], summary: 'claude' }, personas: [{ name: 'builder', description: 'Build', model: 'claude', runtime: 'claude', permissions: { access: 'write', canOpenPr: true, network: 'sandbox' } }, { name: 'monitor', description: 'Monitor', model: 'claude', runtime: 'claude', permissions: {} }, { name: 'fixer', description: 'Fix', model: 'claude', runtime: 'claude', permissions: { access: 'write' } }] })}`);
  const cfg = await config.loadConfig(configPath);
  const configSpy = spyOn(config, 'loadConfig').mockResolvedValue(cfg);
  const modelSpy = spyOn(config, 'modelForRole').mockReturnValue(cfg.models[0]!);
  const park = spyOn(supervise, 'superviseInteractive').mockResolvedValue({ code: 0, detached: true });
  const titler = spyOn(title, 'spawnSessionTitler').mockReturnValue(undefined as never);
  try {
    const created = await call('create_session', { problem: 'fixture problem' });
    expect(created.parked).toBe(true);
    expect(park.mock.calls[0]![0]).toMatchObject({ park: true, prompt: 'fixture problem', session: { supervisor_model: 'claude' } });
    modelSpy.mockReturnValue(cfg.models[1]!);
    const before = getDb().query('SELECT count(*) AS n FROM sessions').get();
    await expect(call('create_session', { problem: 'blocked' })).rejects.toThrow('human plan approval');
    expect(getDb().query('SELECT count(*) AS n FROM sessions').get()).toEqual(before);
  } finally { titler.mockRestore(); park.mockRestore(); modelSpy.mockRestore(); configSpy.mockRestore(); }
});

test('gated actions refuse when the runtime cannot enforce approval', async () => {
  const call = await handlers();
  const previous = process.env.TACK_OPS_GATED_DISABLED;
  process.env.TACK_OPS_GATED_DISABLED = '1';
  try {
    for (const name of ['archive_session', 'stop_session', 'restart_session', 'delete_session'])
      await expect(call(name, { sessionId: 'ses_invalid' })).rejects.toThrow('cannot enforce per-call approval');
    for (const name of ['complete_todo', 'promote_todo'])
      await expect(call(name, { ref: 'invalid' })).rejects.toThrow('cannot enforce per-call approval');
  } finally {
    if (previous === undefined) delete process.env.TACK_OPS_GATED_DISABLED;
    else process.env.TACK_OPS_GATED_DISABLED = previous;
  }
});


test('to-do tools reconcile, list in order, add, reorder and complete', async () => {
  const call = await handlers();
  const archived = createSession({ title: 'archived to-do session' });
  setSessionStatus(archived.id, 'archived');
  const reconciled = createTodo('reconciled item');
  linkTodoSession(reconciled.id, archived.id);
  const active = createSession({ title: 'active to-do session' });
  setSessionStatus(active.id, 'on_hold');
  const promoted = createTodo('promoted item');
  linkTodoSession(promoted.id, active.id);
  const added = await call('add_todo', { text: 'added item' });
  expect(getTodo(added.id)?.title).toBe('added item');
  const moved = await call('move_todo', { ref: added.id, position: 1 });
  expect(moved.position).toBe(1);
  const listed = await call('list_todos');
  expect(getTodo(reconciled.id)?.completed_reason).toBe('session_archived');
  expect(listed.map((t: any) => t.id)).not.toContain(reconciled.id);
  expect(listed.find((t: any) => t.id === promoted.id)).toMatchObject({ title: 'promoted item', session_id: active.id, status: 'on hold', completed_at: null, completed_reason: null });
  expect(listed.findIndex((t: any) => t.id === added.id)).toBeLessThan(listed.findIndex((t: any) => t.id === promoted.id));
  expect((await call('list_todos', { includeDone: true })).find((t: any) => t.id === reconciled.id).completed_reason).toBe('session_archived');
  const completed = await call('complete_todo', { ref: added.id });
  expect(completed.completed_reason).toBe('manual');
  expect(getTodo(added.id)?.completed_at).not.toBeNull();
});

test('CLI help resolves lazy nested commands and excludes hidden names', async () => {
  const cli: CommandDef = { meta: { name: 'tack', description: 'Root' }, subCommands: { group: async () => ({ meta: async () => ({ name: 'group', description: 'Group' }), subCommands: () => ({ child: { meta: { name: 'child', description: 'Child' } }, __x: { meta: { name: '__x' } } }) }), __x: { meta: { name: '__x' } } } };
  const call = await handlers(cli);
  expect(await call('tack_cli_help')).toContain('group');
  expect(await call('tack_cli_help')).not.toContain('__x');
  expect(await call('tack_cli_help', { command: ['group'] })).toContain('child');
  expect(await call('tack_cli_help', { command: ['group', 'child'] })).toContain('Child');
  await expect(call('tack_cli_help', { command: ['group', '__x'] })).rejects.toThrow('Valid subcommands: child');
  await expect((await handlers())('tack_cli_help')).rejects.toThrow('no command tree');
});

test('read_config returns the redacted view of a fixture config', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'ops-view-')), 'config.ts');
  writeFileSync(path, `export default { connections: [{ name: 'fixture', kind: 'mcp', mcpServers: [{ name: 'fixture', command: 'fixture', env: { SECRET: 'secret-value' } }] }] }`);
  const view = await configTools.readConfigView(path);
  const spy = spyOn(configTools, 'readConfigView').mockResolvedValue(view);
  try {
    const call = await handlers();
    const result = await call('read_config');
    expect(result.authored.connections[0].mcpServers[0].env.SECRET).toBe('<redacted>');
    expect(JSON.stringify(result)).not.toContain('secret-value');
  } finally { spy.mockRestore(); }
});


test('config updates preview first, then confirm by previewId', async () => {
  const preview = spyOn(configTools, 'previewConfigUpdate').mockResolvedValue({ previewId: 'p1', reason: 'asked', changedPaths: ['draftPrs'], warnings: [], diff: 'DIFF', note: 'show it' });
  const confirm = spyOn(configTools, 'confirmConfigUpdate').mockResolvedValue({ written: true, changedPaths: ['draftPrs'], note: 'written' });
  try {
    const call = await handlers();
    const changes = [{ op: 'set' as const, path: ['draftPrs'], value: false }];
    expect(await call('preview_config_update', { changes, reason: 'asked' })).toMatchObject({ previewId: 'p1' });
    expect(preview.mock.calls[0]!.slice(1, 3)).toEqual([changes, 'asked']);
    expect(await call('update_config', { previewId: 'p1' })).toMatchObject({ written: true });
    expect(confirm.mock.calls[0]![2]).toBe('p1');
    expect(confirm.mock.calls[0]![1]).toBe(preview.mock.calls[0]![0]);
    expect(OPS_APPROVAL_TOOLS).not.toContain('mcp__tack-ops__update_config');
  } finally { preview.mockRestore(); confirm.mockRestore(); }
});

test('preview_config_update is read-only', async () => {
  const register = spyOn(McpServer.prototype, 'registerTool');
  const connect = spyOn(McpServer.prototype, 'connect').mockResolvedValue();
  try {
    await runOpsServer();
    const def = register.mock.calls.find(c => c[0] === 'preview_config_update')![1] as { annotations?: { readOnlyHint?: boolean } };
    expect(def.annotations?.readOnlyHint).toBe(true);
  } finally { register.mockRestore(); connect.mockRestore(); }
});

test('update_config writes and prompts nothing when gated tools are disabled', async () => {
  const previous = process.env.TACK_OPS_GATED_DISABLED;
  process.env.TACK_OPS_GATED_DISABLED = '1';
  const path = join(mkdtempSync(join(tmpdir(), 'ops-gated-')), 'config.ts');
  writeFileSync(path, STARTER_CONFIG);
  const previews = configTools.createConfigPreviews();
  const preview = await configTools.previewConfigUpdate(previews, [{ op: 'set', path: ['draftPrs'], value: false }], 'asked', path);
  const elicitInput = mock(async () => ({ action: 'accept' as const }));
  try {
    const result = await configTools.confirmConfigUpdate({ elicitInput, getClientCapabilities: () => ({ elicitation: {} }) }, previews, (preview as { previewId: string }).previewId);
    expect(result).toMatchObject({ written: false, note: expect.stringContaining('tack config edit') });
    expect(elicitInput).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe(STARTER_CONFIG);
  } finally {
    if (previous === undefined) delete process.env.TACK_OPS_GATED_DISABLED;
    else process.env.TACK_OPS_GATED_DISABLED = previous;
  }
});

import { recordOperationalRun } from '../db';
import { costReport } from './cost';

test('operational_cost is read-only and reports operational spend by kind beside session work', async () => {
  const register = spyOn(McpServer.prototype, 'registerTool');
  const connect = spyOn(McpServer.prototype, 'connect').mockResolvedValue();
  try {
    await runOpsServer();
    const def = register.mock.calls.find(c => c[0] === 'operational_cost')![1] as { annotations?: { readOnlyHint?: boolean } };
    expect(def.annotations?.readOnlyHint).toBe(true);
    expect(OPS_APPROVAL_TOOLS).not.toContain('mcp__tack-ops__operational_cost');
  } finally { register.mockRestore(); connect.mockRestore(); }
  recordOperationalRun({ kind: 'jira_check', model: 'm', usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 }, usd: 0.125, source: 'runtime', ok: true });
  const call = await handlers();
  const all = await call('operational_cost');
  expect(all.since).toBeNull();
  expect(all.operational.byKind).toContainEqual(expect.objectContaining({ kind: 'jira_check', runs: expect.any(Number) }));
  expect(all).toEqual(JSON.parse(JSON.stringify(costReport())));
  expect(Object.keys(all.sessionWork).sort()).toEqual(['agents', 'connectors', 'supervisor', 'total']);
  const recent = await call('operational_cost', { days: 1 });
  expect(typeof recent.since).toBe('string');
  expect(recent.operational.total).toBeGreaterThanOrEqual(0.125);
});


test('SQL tools inspect state and enforce read-only access without approval', async () => {
  const call = await handlers();
  const session = createSession({ title: 'SQL fixture' });
  createSession({ title: 'SQL fixture 2' });
  const previous = process.env.TACK_OPS_GATED_DISABLED;
  process.env.TACK_OPS_GATED_DISABLED = '1';
  try {
    const schema = await call('tack_db_schema');
    for (const name of ['sessions', 'agents']) expect(schema.tables.find((table: any) => table.name === name).columns).toContainEqual(expect.objectContaining({ name: 'id' }));
    expect(await call('query_tack_db', { sql: 'SELECT id, title FROM sessions WHERE id = ?', params: [session.id] })).toEqual({ columns: ['id', 'title'], rows: [[session.id, 'SQL fixture']], rowCount: 1, truncated: false });
    expect(await call('query_tack_db', { sql: 'SELECT id FROM sessions', limit: 1 })).toMatchObject({ rowCount: 1, truncated: true, rows: [expect.any(Array)] });
    expect((await call('query_tack_db', { sql: 'WITH x AS (SELECT 1 AS n) SELECT n FROM x' })).rows).toEqual([[1]]);
    expect((await call('query_tack_db', { sql: 'EXPLAIN SELECT 1' })).rowCount).toBeGreaterThan(0);
    expect(await call('query_tack_db', { sql: 'SELECT 1 AS n, 2 AS n' })).toEqual({ columns: ['n', 'n'], rows: [[1, 2]], rowCount: 1, truncated: false });
    const count = await call('query_tack_db', { sql: 'SELECT count(*) FROM sessions' });
    for (const sql of ["INSERT INTO sessions (id) VALUES ('bad')", "UPDATE sessions SET title = 'bad'", 'DELETE FROM sessions', 'DROP TABLE sessions', 'CREATE TABLE bad (id)', "ATTACH DATABASE ':memory:' AS other", 'PRAGMA journal_mode = DELETE', 'SELECT 1; DELETE FROM sessions', 'WITH x AS (SELECT 1) DELETE FROM sessions', "SELECT load_extension('x')"]) {
      await expect(call('query_tack_db', { sql })).rejects.toThrow();
      expect(await call('query_tack_db', { sql: 'SELECT count(*) FROM sessions' })).toEqual(count);
    }
    expect((await call('query_tack_db', { sql: "/* start */ SELECT ';' AS value; -- end" })).rows).toEqual([[';']]);
    expect((await call('query_tack_db', { sql: "SELECT x'0102' AS data" })).rows).toEqual([['<blob 2 bytes>']]);
  } finally {
    if (previous === undefined) delete process.env.TACK_OPS_GATED_DISABLED;
    else process.env.TACK_OPS_GATED_DISABLED = previous;
  }
});
