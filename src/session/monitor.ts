import { prepareAgent } from "../agent/execute";
import { loadConfig, modelForPersona, resolvePersona } from "../config/load";
import type { TackConfig } from "../config/schema";
import { getDb, getSession, listAgents, type AgentRow } from "../db";

export async function startSessionMonitor(sessionId: string, config?: TackConfig): Promise<AgentRow> {
  const existing = listAgents(sessionId).find((agent) => agent.persona === "monitor");
  if (existing) return existing;
  const session = getSession(sessionId);
  if (!session) throw new Error(`Unknown session ${sessionId}`);
  const resolved = config ?? await loadConfig();
  const monitor = resolvePersona(resolved, "monitor");
  if (monitor.permissions.access !== "read" || monitor.permissions.canOpenPr)
    throw new Error("The monitor persona must have read access and cannot open PRs.");
  const builder = resolvePersona(resolved, "builder");
  const builderModel = listAgents(sessionId).find((agent) => agent.persona === "builder" && agent.model)?.model ?? builder.model[0];
  const model = modelForPersona(resolved, { ...monitor, background: true }, { avoidKey: builderModel });
  const project = resolved.projects[0];
  if (!project) throw new Error("A configured project is required to prepare a session monitor.");
  return getDb().transaction(() => {
    const alreadyCreated = listAgents(sessionId).find((agent) => agent.persona === "monitor");
    if (alreadyCreated) return alreadyCreated;
    return prepareAgent({ session, project, model, persona: "monitor", prompt: "Review the session event feed below for security or alignment concerns. Do not read your own transcript. Call flag_run only for real concerns." });
  }).immediate();
}
