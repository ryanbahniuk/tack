import { prepareAgent } from "../agent/execute";
import { loadConfig, modelForPersona, resolvePersona } from "../config/load";
import type { TackConfig } from "../config/schema";
import { getDb, getSession, isMonitorAgent, listAgents, type AgentRow } from "../db";

export const MONITOR_PROMPT = "Review the session event feed below for security or alignment concerns. Do not read your own transcript. Call flag_run only for real concerns.";

export function sessionMonitor(sessionId: string): AgentRow | null {
  return listAgents(sessionId).find(isMonitorAgent) ?? null;
}

/** Creates the session's single monitor row, or returns the existing one. */
export function prepareSessionMonitor(sessionId: string, config: TackConfig): AgentRow {
  const existing = sessionMonitor(sessionId);
  if (existing) return existing;
  const session = getSession(sessionId);
  if (!session) throw new Error(`Unknown session ${sessionId}`);
  const monitor = resolvePersona(config, "monitor");
  if (monitor.permissions.access !== "read" || monitor.permissions.canOpenPr)
    throw new Error("The monitor persona must have read access and cannot open PRs.");
  const builder = resolvePersona(config, "builder");
  const builderModel = listAgents(sessionId).find((agent) => agent.persona === "builder" && agent.model)?.model ?? builder.model[0];
  const model = modelForPersona(config, { ...monitor, background: true }, { avoidKey: builderModel });
  const project = config.projects[0];
  if (!project) throw new Error("A configured project is required to prepare a session monitor.");
  return getDb().transaction(() => {
    const alreadyCreated = sessionMonitor(sessionId);
    if (alreadyCreated) return alreadyCreated;
    return prepareAgent({ session, project, model, persona: "monitor", prompt: MONITOR_PROMPT });
  }).immediate();
}

export async function startSessionMonitor(sessionId: string, config?: TackConfig): Promise<AgentRow> {
  return prepareSessionMonitor(sessionId, config ?? await loadConfig());
}
