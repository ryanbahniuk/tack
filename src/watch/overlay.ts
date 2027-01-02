import { readFileSync } from "node:fs";
import { loadConfig } from "../config/load";
import type { Model, Project, TackConfig } from "../config/schema";
import { getWatchSnapshot } from "../db";
import type { WatchConfigSnapshot } from "./snapshot";

export interface StoredWatchSnapshot { config: WatchConfigSnapshot; projectPaths: Record<string, string> }

/** Merges a handed-off session's snapshot over the box's own config. Runtime bins and logins, sandbox paths, connections and baseCache always stay the box's. */
export function overlayConfig(base: TackConfig, stored: StoredWatchSnapshot): TackConfig {
  const { config: snap, projectPaths } = stored;
  const models = new Map<string, Model>(base.models.map(m => [m.key, m]));
  for (const model of snap.models) {
    const own = models.get(model.key);
    models.set(model.key, { ...model, ...(own?.launcher ? { launcher: own.launcher } : {}) });
  }
  const snapPersonas = new Map(snap.personas.map(p => [p.name, { ...p, placement: "local" as const }]));
  const personas = [...base.personas.filter(p => !snapPersonas.has(p.name)), ...snapPersonas.values()];
  const projects: Project[] = [...base.projects];
  for (const wanted of snap.projects) {
    const path = projectPaths[wanted.name];
    if (!path) continue;
    const idx = projects.findIndex(p => p.path === path);
    const own = idx >= 0 ? projects[idx]! : undefined;
    const merged: Project = {
      ...(own ?? { path }),
      name: wanted.name,
      path,
      repo: wanted.repo,
      description: wanted.description,
      ...(wanted.prWatch ? { prWatch: wanted.prWatch } : {}),
      agentSandbox: { readPaths: own?.agentSandbox?.readPaths ?? [], writePaths: own?.agentSandbox?.writePaths ?? [], allowedDomains: wanted.agentSandbox?.allowedDomains ?? [], ...(wanted.agentSandbox?.unsandboxedCommands ? { unsandboxedCommands: wanted.agentSandbox.unsandboxedCommands } : {}) },
    };
    if (own && own.name === wanted.name) projects[idx] = merged;
    else projects.push(merged);
  }
  const { jira: _jira, ...rest } = base;
  return {
    ...rest,
    prWatch: snap.prWatch,
    ...(snap.jira ? { jira: snap.jira } : {}),
    agentReuse: snap.agentReuse,
    models: [...models.values()],
    personas,
    projects,
    hosts: [],
  };
}

export function readStoredSnapshot(sessionId: string): StoredWatchSnapshot | null {
  const row = getWatchSnapshot(sessionId);
  if (!row) return null;
  try { return JSON.parse(readFileSync(row.snapshot_ref, "utf8")) as StoredWatchSnapshot; }
  catch { return null; }
}

/** The config a box-side process for `sessionId` runs under: the box's own, overlaid by the session's handed-off snapshot when it holds one. */
export async function loadConfigForSession(sessionId: string | undefined, load: () => Promise<TackConfig> = () => loadConfig()): Promise<TackConfig> {
  const base = await load();
  const stored = sessionId ? readStoredSnapshot(sessionId) : null;
  return stored ? overlayConfig(base, stored) : base;
}
