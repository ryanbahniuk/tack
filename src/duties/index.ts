import type { TackConfig } from "../config/schema";
import { getSession, hasUnresolvedDependencies, isSessionOpen, listSessionPrs, listSessions } from "../db";
import { jiraWatchFinished, spawnJiraWatcher } from "../jirawatch/watch";
import { isAlive } from "../process/self";
import { ensureSessionMonitorQuietly } from "../monitor/runner";
import { closeJiraClient, refreshSessionJiraTickets } from "../projects/jira";
import { refreshSessionPrs } from "../projects/prs";
import { isWatchablePr, spawnPrWatcher } from "../prwatch/watch";
import { pingAgentHosts } from "../remote/health";
import { handOffEligibleSessions } from "../watch/handoff";
import { startBaseCacheRefresher } from "../worktree/base-cache";
import { updateState } from "../dashboard/state";

function ensurePrWatchers(config: TackConfig, sessionIds: string[]): void {
  if (!config.prWatch.enabled) return;
  for (const id of sessionIds) {
    const s = getSession(id);
    if (!s || !isSessionOpen(s) || isAlive(s.pr_watch_pid)) continue;
    if (!(listSessionPrs(id).some(isWatchablePr) || hasUnresolvedDependencies(id))) continue;
    try {
      spawnPrWatcher(id, config);
    } catch {}
  }
}

function ensureMonitors(config: TackConfig, sessionIds: string[]): void {
  for (const id of sessionIds) ensureSessionMonitorQuietly(id, config);
}

function ensureJiraWatchers(config: TackConfig, sessionIds: string[]): void {
  for (const id of sessionIds) {
    try {
      const session = getSession(id);
      if (session && !isAlive(session.jira_watch_pid) && !jiraWatchFinished(id, config)) spawnJiraWatcher(id, config);
    } catch {}
  }
}

/** Periodic work for this box's sessions: PR and Jira refresh with their watchers, monitors,
 * the base cache and host health checks. Run it through `startExclusiveDuties` so only
 * one process per TACK_HOME does it. Warnings land in the shared dashboard state. */
export function startBackgroundDuties(config: TackConfig | null): () => Promise<void> {
  if (!config) return async () => {};
  const stopBaseCache = startBaseCacheRefresher(config);
  const activeIds = () => listSessions(false).filter((s) => s.status !== "archived").map((s) => s.id);
  let refreshingPrs = false;
  const prs = () => {
    if (refreshingPrs) return;
    refreshingPrs = true;
    const ids = activeIds();
    refreshSessionPrs(config, ids)
      .then((res) => {
        updateState({ ghMissing: res.ghMissing });
        if (!res.ghMissing) ensurePrWatchers(config, ids);
      })
      .catch(() => {})
      .finally(() => {
        void handOffEligibleSessions(config, ids).catch(() => {});
        ensureJiraWatchers(config, ids);
        ensureMonitors(config, ids);
        refreshingPrs = false;
      });
  };
  let refreshingJira = false;
  const jira = () => {
    if (refreshingJira) return;
    refreshingJira = true;
    refreshSessionJiraTickets(config, activeIds())
      .then((res) => { updateState({ jiraUnavailable: Boolean(config.jira) && res.unavailable }); })
      .catch(() => {})
      .finally(() => { refreshingJira = false; });
  };
  let pinging = false;
  const sync = () => {
    if (pinging || !config.hosts?.length) return;
    pinging = true;
    void pingAgentHosts(config.hosts).catch(() => {}).finally(() => { pinging = false; });
  };
  prs();
  jira();
  sync();
  const timers = [
    setInterval(prs, config.prWatch.intervalSeconds * 1000),
    setInterval(jira, 120_000),
    ...(config.hosts?.length ? [setInterval(sync, 60_000)] : []),
  ];
  return async () => {
    stopBaseCache();
    timers.forEach(clearInterval);
    await closeJiraClient();
  };
}
