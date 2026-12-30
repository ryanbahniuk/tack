import type { HostConfig, Project, ResolvedPersona, TackConfig } from "../config/schema";
import type { AgentRow } from "../db/repositories";

export type PlacementDecision = { want: "remote"; host: HostConfig } | { want: "local"; reason: string };

export function decidePlacement(
  config: Pick<TackConfig, "agentHost" | "hosts">,
  agent: Pick<AgentRow, "persona" | "workspace_type">,
  persona: Pick<ResolvedPersona, "placement">,
  project: Pick<Project, "placement" | "repo">,
): PlacementDecision {
  if (agent.workspace_type || agent.persona === "monitor") return { want: "local", reason: "agent runs locally" };
  if (persona.placement === "local") return { want: "local", reason: "persona pinned local" };
  if (project.placement === "local") return { want: "local", reason: "project pinned local" };
  if (!project.repo) return { want: "local", reason: "project has no repo" };
  const host = config.hosts?.find(h => h.name === config.agentHost);
  return host ? { want: "remote", host } : { want: "local", reason: "no agent host configured" };
}
