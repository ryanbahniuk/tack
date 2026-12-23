import type { TackConfig } from "../config/schema";
import type { AgentRow } from "../db";
import { bootDependencies } from "./dependencies";
import { resolveBootTarget } from "./resolve";

export function bootPickGroups(config: TackConfig, projects: string[], agents: AgentRow[], running: string[], exists: (path: string) => boolean, pinned: string[] = []): { project: string; agents: AgentRow[] }[] {
  const names = new Set<string>();
  for (const project of projects) {
    for (const name of bootDependencies(config, project)) names.add(name);
    names.add(project);
  }
  return [...names].flatMap(project => {
    if (running.includes(project) || pinned.includes(project)) return [];
    const target = resolveBootTarget(agents, project, undefined, exists);
    return !target.ok && target.reason === "ambiguous" ? [{ project, agents: target.candidates ?? [] }] : [];
  });
}
