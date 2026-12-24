import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { agentArtifactPath } from "../artifacts/store";
import { claudeTranscriptPath } from "../runtimes/claude-paths";
import { latestSharedContext, listAgents, listSessionPrs, type SessionRow } from "../db";
import { LOGS_DIR, TACK_HOME, opsDir } from "../paths";
import { loadConfig, resolveModel } from "../config/load";
import { readFileSync } from "node:fs";
import { tmuxCapturePane } from "./tmux";

export { claudeProjectSlug, claudeTranscriptPath } from "../runtimes/claude-paths";

/** Bound disk reads too: a live transcript or log can be many megabytes. A partial
 * first JSONL record is harmless (the parser skips it). */
export function readReportFile(path: string, tail = false, maxBytes = 512 * 1024): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, tail ? size - length : 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* Best-effort evidence collection. */ }
    }
  }
}

/** Explicit character and line limits, including the omission marker. */
export function reportExcerpt(text: string, chars: number, tail = false, lines = 300): string {
  const rows = text.split("\n");
  const selected = (tail ? rows.slice(-lines) : rows.slice(0, lines)).join("\n");
  if (rows.length <= lines && selected.length <= chars) return selected;
  const marker = "\n[truncated]\n";
  return tail ? marker + selected.slice(-(chars - marker.length)) : selected.slice(0, chars - marker.length) + marker;
}

/** Same location convention as ClaudeRuntime.recoverUsage; no native session DB. */
export function claudeReportTranscriptPath(session: SessionRow, home = homedir(), tackHome = TACK_HOME): string | undefined {
  if (session.runtime !== "claude" || !session.resume_ref) return undefined;
  return claudeTranscriptPath(join(tackHome, "supervisor", session.id), session.resume_ref, home);
}

export function resolveTackBugSource(args: { "tack-bug-from"?: string; "tack-bug-from-ops"?: boolean; "tack-bug-from-env"?: boolean }, env: Record<string, string | undefined>): { kind: "session"; id: string } | { kind: "ops" } | undefined {
  if (args["tack-bug-from"] !== undefined && args["tack-bug-from-ops"]) throw new Error("Cannot combine --tack-bug-from and --tack-bug-from-ops");
  if (args["tack-bug-from"] !== undefined) return { kind: "session", id: args["tack-bug-from"] };
  if (args["tack-bug-from-ops"]) return { kind: "ops" };
  if (args["tack-bug-from-env"]) {
    if (env.TACK_ATTACHED_SESSION) return { kind: "session", id: env.TACK_ATTACHED_SESSION };
    if (env.TACK_ATTACHED_OPS === "1") return { kind: "ops" };
    throw new Error("Neither TACK_ATTACHED_SESSION nor TACK_ATTACHED_OPS is set");
  }
  return undefined;
}

export function extractRecentExchanges(jsonl: string, turns = 5): string {
  const exchanges: string[][] = [];
  for (const line of jsonl.split("\n")) {
    try {
      const event = JSON.parse(line);
      if ((event.type !== "user" && event.type !== "assistant") || event.isMeta) continue;
      const content = event.message?.content;
      const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
      if (!Array.isArray(blocks)) continue;
      const human = event.type === "user" && !blocks.some((b: any) => b?.type === "tool_result") && blocks.some((b: any) => b?.type === "text" && typeof b.text === "string");
      if (human) exchanges.push([]);
      const exchange = exchanges.at(-1);
      if (!exchange) continue;
      const texts = blocks.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n");
      if (texts) exchange.push(`${event.type}: ${reportExcerpt(texts, 3000, false, 100)}`);
      for (const block of blocks) {
        if (block?.type === "tool_use") exchange.push(`Tool call ${block.name}: ${reportExcerpt(JSON.stringify(block.input) ?? "", 300)}`);
        if (block?.type === "tool_result") exchange.push(`Tool result${block.is_error ? " (error)" : ""}: ${reportExcerpt(typeof block.content === "string" ? block.content : JSON.stringify(block.content) ?? "", 500)}`);
      }
    } catch { continue; }
  }
  return reportExcerpt((turns > 0 ? exchanges.slice(-turns) : []).map(exchange => exchange.join("\n")).join("\n\n"), 16000, true);
}

export interface TranscriptCaps {
  textChars: number;
  toolChars: number;
  lines?: number;
  skipMeta?: boolean;
}

/** Extract conversation only; omit usage, thinking and other runtime bookkeeping. */
export function transcriptMessages(jsonl: string, { textChars, toolChars, lines = Infinity, skipMeta = false }: TranscriptCaps): string[] {
  const messages: string[] = [];
  for (const line of jsonl.split("\n")) {
    try {
      const event = JSON.parse(line);
      if ((event.type !== "user" && event.type !== "assistant") || (skipMeta && event.isMeta)) continue;
      const content = event.message?.content;
      const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        let text = "";
        let cap = toolChars;
        if (block?.type === "text" && typeof block.text === "string") { text = block.text; cap = textChars; }
        if (block?.type === "tool_use") text = `Tool call ${block.name} (${block.id}): ${JSON.stringify(block.input)}`;
        if (block?.type === "tool_result") text = `Tool result ${block.tool_use_id}${block.is_error ? " (error)" : ""}: ${typeof block.content === "string" ? block.content : JSON.stringify(block.content)}`;
        if (text) messages.push(`${event.type}: ${reportExcerpt(text, cap, false, lines)}`);
      }
    } catch {
      /* Incomplete or malformed records are expected in a live JSONL tail. */
    }
  }
  return messages;
}

export function extractReportTranscript(jsonl: string): string {
  return reportExcerpt(transcriptMessages(jsonl, { textChars: 1500, toolChars: 1500, lines: 30 }).join("\n\n"), 12000, true);
}

const defaultSources = {
  read: readReportFile,
  agents: listAgents,
  contract: latestSharedContext,
  prs: listSessionPrs,
  capture: tmuxCapturePane,
};

function safely<T>(read: () => T, fallback: T): T {
  try { return read(); } catch { return fallback; }
}

/** Each section has its own budget, so large agent output cannot crowd out the
 * conversation or logs. Total is <45K characters (<180KB even with Unicode). */
export function buildTackBugReport(session: SessionRow, sources: Partial<typeof defaultSources> = {}): string {
  const src = { ...defaultSources, ...sources };
  const sections = ["# Tack bug report"];
  const add = (title: string, body: string, cap: number, tail = false) => {
    if (body) sections.push(`## ${title}\n\n${reportExcerpt(body, cap, tail)}`);
  };
  const read = (path: string, tail = false) => safely(() => src.read(path, tail), "");
  add("Source session", `Id: ${session.id}\nTitle: ${session.title ?? ""}\nStatus: ${session.status}\nModel/runtime: ${session.supervisor_model ?? ""}${session.supervisor_routed_model ? ` → ${session.supervisor_routed_model}` : ""} / ${session.runtime ?? ""}\nCreated: ${session.created_at}\nUpdated: ${session.updated_at}\nHeartbeat: ${session.heartbeat_at ?? ""}\nPlan approved: ${session.plan_approved_at ?? "not approved"}`, 2000);
  add("Original supervisor prompt", read(join(LOGS_DIR, session.id, "supervisor.prompt")), 4000);
  const contract = safely(() => src.contract(session.id), null);
  if (contract) add(`Shared contract (v${contract.version})`, read(contract.body_ref), 6000);
  const agents = safely(() => src.agents(session.id), []);
  const agentSections: string[] = [];
  // Bound count as well as bytes; newest agents usually carry the failure evidence.
  for (const agent of agents.slice(-20)) {
    const output = (agent.output_ref && read(agent.output_ref, true)) || read(agentArtifactPath(session.id, agent.id, "output"), true);
    agentSections.push(reportExcerpt(`### ${agent.id}\nProject: ${agent.project_name}\nStatus: ${agent.status}\nModel/runtime: ${agent.model ?? ""} / ${agent.runtime ?? ""}\nError: ${agent.error ?? ""}`, 800) + (output ? `\n\n${reportExcerpt(output, 2400, true, 80)}` : ""));
  }
  if (agents.length > 20) agentSections.unshift("[Earlier agents omitted]");
  add("Agents", agentSections.join("\n\n"), 14000);
  add("Session PRs", safely(() => src.prs(session.id), []).slice(-30).map(pr => reportExcerpt(`${pr.url} — ${pr.state ?? "unknown"} (${pr.project_name ?? ""})`, 400)).join("\n"), 2000);
  const transcriptPath = claudeReportTranscriptPath(session);
  const transcript = transcriptPath ? extractReportTranscript(read(transcriptPath, true)) : "";
  add(transcript ? "Supervisor conversation (tail)" : "Supervisor pane (tail)", transcript || safely(() => src.capture(session.id), ""), 12000, true);
  add("Supervisor log (tail)", read(join(LOGS_DIR, session.id, "supervisor.log"), true), 4000, true);
  return sections.join("\n\n") + "\n";
}

export function writeTackBugReport(newSessionId: string, source: SessionRow): string {
  const path = join(TACK_HOME, "supervisor", newSessionId, "tack-bug-report.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, buildTackBugReport(source), "utf8");
  return path;
}

/** Keep the seed small: it travels in tmux new-session argv. */
export function tackBugSeed(sourceId: string, description: string, hasTack: boolean): string {
  return `Diagnose and fix a bug in Tack itself (project tack). Source session: ${sourceId}.\nUser description:\n${description.trim() ? reportExcerpt(description, 2000, false, 20).split("\n").map(line => `> ${line}`).join("\n") : "> (skipped; infer the bug from the evidence)"}\nRead ./tack-bug-report.md first, then sync the tack project and proceed with the normal supervisor workflow.${hasTack ? "" : "\nWarning: no configured project is named tack; resolve that missing configuration before syncing."}`;
}

export type OpsReportState = { model: string; resumeRef?: string; costRef?: string; codeVersion?: string; configVersion?: string };
export function readOpsReportState(): OpsReportState | undefined {
  return JSON.parse(readFileSync(join(opsDir(), "state.json"), "utf8"));
}
const opsSources = {
  read: readReportFile,
  state: readOpsReportState,
  capture: tmuxCapturePane,
  runtime: async (model: string) => resolveModel(await loadConfig(), model).runtime as string,
};
export async function buildOpsBugReport(sources: Partial<typeof opsSources> = {}): Promise<string> {
  const src = { ...opsSources, ...sources };
  const state = safely(() => src.state(), undefined);
  let runtime = "";
  try { if (state?.model) runtime = await src.runtime(state.model); } catch { /* best-effort */ }
  const path = runtime === "claude" && state?.resumeRef ? claudeTranscriptPath(opsDir(), state.resumeRef) : undefined;
  const read = (path: string, tail = false) => safely(() => src.read(path, tail), "");
  const transcript = path ? extractRecentExchanges(read(path, true)) : "";
  const pane = transcript ? "" : safely(() => src.capture("ops"), "");
  const metadata = `Model: ${state?.model ?? ""}\nRuntime: ${runtime}\nResume ref: ${state?.resumeRef ?? ""}\nCost ref: ${state?.costRef ?? ""}\nCode version: ${state?.codeVersion ?? ""}\nConfig version: ${state?.configVersion ?? ""}\nFull transcript: ${path ?? "unavailable"}`;
  return `# Tack ops bug report\n\n## Source: Tack ops agent\n\n${reportExcerpt(metadata, 4000)}\n\n## ${transcript ? "Recent ops conversation (last 5 exchanges)" : "Ops pane (tail)"}\n\n${reportExcerpt(transcript || pane, 16000, true)}\n\n## Ops log (tail)\n\n${reportExcerpt(read(join(LOGS_DIR, "ops", "ops.log"), true), 4000, true)}\n`;
}
export async function writeOpsBugReport(newSessionId: string): Promise<string> {
  const path = join(TACK_HOME, "supervisor", newSessionId, "tack-bug-report.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, await buildOpsBugReport(), "utf8");
  return path;
}
export function tackOpsBugSeed(description: string, hasTack: boolean): string {
  return `Improve Tack itself (project tack) based on a recent conversation with the Tack ops agent: fix the bug or close the gap it exposed.\nUser description:\n${description.trim() ? reportExcerpt(description, 2000, false, 20).split("\n").map(line => `> ${line}`).join("\n") : "> (skipped; infer the problem from the ops conversation)"}\nRead ./tack-bug-report.md first, then sync the tack project and proceed with the normal supervisor workflow.${hasTack ? "" : "\nWarning: no configured project is named tack; resolve that missing configuration before syncing."}`;
}
