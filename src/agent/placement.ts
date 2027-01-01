import type { HostConfig, Project, ResolvedPersona, TackConfig } from "../config/schema";
import type { AgentRow } from "../db/repositories";

export type PlacementDecision = { want: "remote"; host: HostConfig } | { want: "local"; reason: string };

export function decidePlacement(
  config: Pick<TackConfig, "hosts">,
  agent: Pick<AgentRow, "persona" | "workspace_type">,
  persona: Pick<ResolvedPersona, "placement">,
  project: Pick<Project, "placement" | "repo">,
): PlacementDecision {
  if (agent.workspace_type) return { want: "local", reason: "agent runs locally" };
  if (agent.persona === "monitor") {
    const first = config.hosts?.[0];
    if (!first?.duties?.monitor) return { want: "local", reason: "agent runs locally" };
    return persona.placement === "local" ? { want: "local", reason: "persona pinned local" } : { want: "remote", host: first };
  }
  if (persona.placement === "local") return { want: "local", reason: "persona pinned local" };
  if (project.placement === "local") return { want: "local", reason: "project pinned local" };
  if (!project.repo) return { want: "local", reason: "project has no repo" };
  const host = config.hosts?.[0];
  return host ? { want: "remote", host } : { want: "local", reason: "no hosts configured" };
}
