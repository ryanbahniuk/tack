import { join } from "node:path";
import { agentRole } from "../db";
import { agentArtifactPath } from "../artifacts/store";
import { latestSharedContext, listAgents, listSessionJiraTickets, listSessionPrs, type SessionRow } from "../db";
import { LOGS_DIR } from "../paths";
import { claudeReportTranscriptPath, extractReportTranscript, readReportFile, reportExcerpt } from "../session/bug-report";
import { parseDiffStat } from "../util/diffstat";

const defaults = { read: readReportFile, agents: listAgents, contract: latestSharedContext, prs: listSessionPrs, tickets: listSessionJiraTickets, date: () => new Date().toISOString().slice(0, 10) };

export function buildSessionDigest(session: SessionRow, sources: Partial<typeof defaults> = {}): string {
  const src = { ...defaults, ...sources };
  const safe = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };
  const read = (path: string | null | undefined, tail = false) => path ? safe(() => src.read(path, tail), "") : "";
  const parts = ["# Session digest"];
  const add = (title: string, body: string, cap: number, tail = false) => { if (body) parts.push(`## ${title}\n\n${reportExcerpt(body, cap, tail)}`); };
  add("Session", `Id: ${session.id}\nTitle: ${session.title ?? ""}\nStatus: ${session.status}\nCreated: ${session.created_at}\nUpdated: ${session.updated_at}\nSupervisor model/runtime: ${session.supervisor_model ?? ""} / ${session.runtime ?? ""}`, 1500);
  add("Seed prompt", read(join(LOGS_DIR, session.id, "supervisor.prompt")), 4000);
  const contract = safe(() => src.contract(session.id), null);
  if (contract) add(`Shared contract (v${contract.version})`, read(contract.body_ref), 7000);
  add("Jira tickets", safe(() => src.tickets(session.id), []).map(t => `${t.key} ${t.title ?? ""} ${t.status ?? ""} ${t.url ?? ""} ${t.check_result ?? ""} ${t.check_reason ?? ""}`).join("\n"), 3000);
  const agents = safe(() => src.agents(session.id), []).slice(-25);
  add("Agents", agents.map(a => `### ${a.id}\nProject: ${a.project_name}\nKind: ${agentRole(a) ?? "worker"}\nStatus: ${a.status}\nModel/runtime: ${a.model ?? ""} / ${a.runtime ?? ""}\nError: ${reportExcerpt(a.error ?? "", 250)}\nPrompt: ${reportExcerpt(read(a.prompt_ref ?? agentArtifactPath(session.id, a.id, "prompt")), 400)}\nOutput: ${reportExcerpt(read(a.output_ref ?? agentArtifactPath(session.id, a.id, "output"), true), 650, true)}\nDiff stat:\n${reportExcerpt(parseDiffStat(read(a.diff_ref ?? agentArtifactPath(session.id, a.id, "diff"))), 450)}`).join("\n\n"), 30000);
  add("Pull requests", safe(() => src.prs(session.id), []).slice(-30).map(p => `${p.title ?? ""}\nProject: ${p.project_name ?? ""}\nURL: ${p.url}\nState: ${p.state ?? "unknown"}\nMerged: ${p.merged_at ?? ""}\nHead: ${p.head_branch ?? ""}\nBody: ${reportExcerpt(read(p.body_ref), 1200)}`).join("\n\n"), 7000);
  const transcript = claudeReportTranscriptPath(session);
  if (transcript) add("Supervisor conversation tail", extractReportTranscript(read(transcript, true)), 6000, true);
  parts.push(`As of: ${src.date()}`);
  return parts.join("\n\n") + "\n";
}
