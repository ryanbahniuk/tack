import { expect, test } from 'bun:test';
import { OPS_RESTART_MESSAGE, opsAttachEnv, opsContext, opsDecision, opsLaunchPlan, opsRunOptions, opsStale, opsState } from './launch';
import { statusHintText } from '../session/tmux';
import { TACK_HOME } from '../paths';
import { ClaudeRuntime } from '../runtimes/claude';
import type { Model } from '../config/schema';

test('ops re-checks session status instead of repeating earlier turns', () => {
  expect(OPS_RESTART_MESSAGE).toContain('state may have changed while you were down');
  expect(OPS_RESTART_MESSAGE).toContain('re-check it');
  expect(OPS_RESTART_MESSAGE).toContain('recent_activity');
  expect(opsContext()).toContain('status mentioned earlier may be stale');
  expect(opsContext()).toContain('re-checking it with tools');
  expect(opsContext()).toContain('in the same turn');
  for (const guidance of [OPS_RESTART_MESSAGE, opsContext()]) {
    expect(guidance).toContain('list_sessions');
    expect(guidance).toContain('show_session');
  }
});

test('ops attaches to a live TUI and otherwise resumes a stored conversation', () => {
  expect(opsDecision(true, 'ref', false)).toBe('attach');
  expect(opsDecision(false, 'ref', false)).toBe('resume');
  expect(opsDecision(false, undefined, false)).toBe('fresh');
  expect(opsLaunchPlan(true, 'ref', true)).toEqual({ kill: true, decision: 'resume', refreshed: false, notify: false });
  expect(opsLaunchPlan(true, 'ref', false)).toEqual({ kill: false, decision: 'attach', refreshed: false, notify: false });
});

test('stale live ops sessions refresh while explicit restarts are distinct', () => {
  expect(opsLaunchPlan(true, 'ref', false, true)).toEqual({ kill: true, decision: 'resume', refreshed: true, notify: true });
  expect(opsLaunchPlan(true, undefined, false, true)).toEqual({ kill: true, decision: 'fresh', refreshed: true, notify: false });
  expect(opsDecision(true, 'ref', false, true)).toBe('resume');
  expect(opsLaunchPlan(true, 'ref', true, true)).toEqual({ kill: true, decision: 'resume', refreshed: false, notify: true });
  expect(opsLaunchPlan(false, 'ref', false, false)).toEqual({ kill: false, decision: 'resume', refreshed: false, notify: false });
  expect(opsLaunchPlan(true, undefined, true, true)).toEqual({ kill: true, decision: 'fresh', refreshed: false, notify: false });
  expect(opsLaunchPlan(false, 'ref', false, true)).toEqual({ kill: false, decision: 'resume', refreshed: false, notify: true });
});

test('ops version stamps determine staleness, except unknown identities', () => {
  const probes = { code: 'code', config: 'config' };
  const state = opsState('model', 'ref', probes);
  expect(state).toEqual({ model: 'model', resumeRef: 'ref', codeVersion: 'code', configVersion: 'config' });
  expect(opsStale(undefined, probes)).toBe(true);
  expect(opsStale(state, probes)).toBe(false);
  expect(opsStale({ ...state, codeVersion: 'old' }, probes)).toBe(true);
  expect(opsStale({ ...state, configVersion: 'old' }, probes)).toBe(true);
  expect(opsStale({ ...state, codeVersion: 'unknown', configVersion: 'unknown' }, probes)).toBe(false);
  expect(opsStale(undefined, { code: 'unknown', config: 'unknown' })).toBe(false);
});

test('ops status points back to its launcher', () => {
  expect(statusHintText('ops', 'C-b', false, 'tack ops')).toContain('reopen: tack ops');
  expect(statusHintText('ops', 'C-b', false, 'tack ops')).not.toContain('session resume');
  expect(statusHintText('ops', 'C-b', false)).toContain('resume: C-b R');
});

import { dashboardLaunchCommand } from '../cli/dashboard';
import { selfCommand } from '../process/self';

test('dashboard launches ops through the CLI handoff', () => {
  expect(dashboardLaunchCommand({ kind: 'ops' })).toEqual(selfCommand(['ops']));
});


test('ops context uses documentation tools and preserves human plan approval', () => {
  const context = opsContext();
  expect(context).toContain("Never read a Tack project checkout or snapshot for Tack's own code");
  expect(context).toContain("Cite path:line");
  expect(context).toContain("tests in test/ capture intent");
  for (const tool of ['tack_cli_help', 'search_tack_docs', 'read_tack_docs', 'read_config', 'preview_config_update', 'update_config', 'operational_cost']) expect(context).toContain(tool);
  expect(context).toContain('Never approve plans');
  expect(context).toContain('read files under the Tack home directly with Read, Grep and Glob');
  expect(context).not.toContain('never edit them');
  expect(context).toContain('never edit files under the Tack home with file tools');
  expect(context).toContain('Change the Tack config only through update_config');
  expect(context).toContain('When the human asks to change a config setting, call preview_config_update');
  expect(context).toContain('```diff');
  expect(context).toContain('Accept/Decline');
  expect(context).toContain("A plain chat 'yes' is never approval");
  expect(context).toContain('Only direct them to tack config edit when the returned note says so');
  expect(context).toContain('not after a decline');
  expect(context).toContain('relay the error or note');
});

test('ops can read the Tack home while Claude retains its write restrictions', () => {
  const model = { key: 'test', provider: 'anthropic', name: 'Test', version: '1', runtime: 'claude', id: 'claude-test' } as Model;
  const cwd = '/tmp/ops';
  const opts = opsRunOptions({ cwd, model, bin: 'claude', prompt: '', resume: false, contextFile: '/tmp/context.md', mcp: { command: 'tack', args: [] } });
  expect(opts.addDirs).toEqual([TACK_HOME]);
  expect(opts.trustedDirs).toEqual([cwd, TACK_HOME]);
  expect(opts.readOnly).toBe(true);
  expect(opts.disallowShell).toBe(true);
  const { args } = new ClaudeRuntime().interactiveCommand(opts);
  expect(args[args.indexOf('--add-dir') + 1]).toBe(TACK_HOME);
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
  expect(settings.permissions.deny).toContain('Edit');
  expect(settings.permissions.deny).toContain('Write');
});

test('ops attach marks the client and clears the session marker', () => {
  expect(opsAttachEnv({ TACK_ATTACHED_SESSION: 'old', OTHER: 'value' }, true)).toEqual({ TACK_ATTACHED_OPS: '1', OTHER: 'value' });
  expect(opsAttachEnv({ TACK_ATTACHED_SESSION: 'old', TACK_ATTACHED_OPS: '1', OTHER: 'value' }, false)).toEqual({ OTHER: 'value' });
  expect(statusHintText('ops', 'C-b', false, 'tack ops')).toContain('tack bug: C-b B');
  expect(statusHintText('ops', 'C-b', false, 'tack ops')).not.toContain('C-b R');
});
