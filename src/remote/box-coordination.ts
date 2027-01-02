import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { assertFeedbackReport, feedbackReportAck, type FeedbackReportItem } from "../mcp/feedback-report";
import type { AgentSnapshot, RunSpec } from "./run-spec";
import type { PrReport } from "../agent/pr-lifecycle";
import type { FixItem } from "./run-spec";

type Result = { content: Array<{ type: "text"; text: string }> };
const text = (value: string): Result => ({ content: [{ type: "text", text: value }] });

export interface BoxReports {
  review?: unknown;
  prDescription?: string;
  prReport?: PrReport;
  feedback: Record<string, { decision: FeedbackReportItem["decision"]; reply: string }>;
}

export interface BoxVerdict { id: string; status: string; note: string; revised: string }

/** The coordination tools for a run on the box. They answer from the run spec, refreshed by inbox messages, and journal everything the laptop must record. */
export class BoxCoordination {
  private shared: string;
  private agents: AgentSnapshot[];
  private readonly verdicts: BoxVerdict[] = [];
  private readonly proposals = new Map<string, string>();
  private reports: BoxReports;
  constructor(private readonly spec: RunSpec, private readonly dir: string, private readonly journal: (record: string, data: unknown) => void) {
    this.shared = spec.contextInputs.sharedContext ?? "";
    this.agents = spec.agents;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.reports = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) as BoxReports : { feedback: {} };
  }
  private get path(): string { return join(this.dir, "reports.json"); }
  private save(): void {
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.reports), { mode: 0o600 });
    renameSync(temporary, this.path);
  }
  get current(): BoxReports { return this.reports; }

  refresh(sharedContext: string, agents: AgentSnapshot[]): void { this.shared = sharedContext; this.agents = agents; }
  addVerdict(verdict: BoxVerdict): void { this.verdicts.push(verdict); }

  async call(tool: string, args: unknown): Promise<Result> {
    const a = (args ?? {}) as Record<string, any>;
    switch (tool) {
      case "read_shared_context": return this.readSharedContext();
      case "list_agents": return text(JSON.stringify(this.agents.map(agent => ({
        id: agent.id, ...(agent.persona ? { persona: agent.persona } : {}), ...(agent.workspace_type ? { workspace_type: agent.workspace_type } : {}),
        project: agent.project, status: agent.status, model: agent.model, runtime: agent.runtime, cost: agent.cost,
      })), null, 2));
      case "propose_amendment": {
        const id = `amd_${randomUUID().slice(0, 8)}`;
        this.proposals.set(id, String(a.proposal ?? ""));
        this.journal("amendment", { id, proposal: String(a.proposal ?? "") });
        return text("Amendment recorded (pending supervisor review). Continue with the current contract meanwhile.");
      }
      case "report_review": {
        if (this.spec.role !== "review") throw new Error("report_review is only available to review agents in this session.");
        if (this.reports.review) throw new Error("Review already reported; call report_review exactly once.");
        this.reports.review = a; this.save(); this.journal("review", a);
        return text(JSON.stringify({ ok: true }));
      }
      case "report_pr": {
        if (this.spec.role !== "builder") throw new Error("report_pr is only available to builder agents.");
        this.reports.prReport = { title: String(a.title), body: String(a.body ?? ""), ...(typeof a.slug === "string" ? { slug: a.slug } : {}) };
        this.save(); this.journal("pr_report", this.reports.prReport);
        return text(JSON.stringify({ ok: true }));
      }
      case "report_pr_description": {
        if (this.spec.role !== "fixer") throw new Error("report_pr_description is only available to PR fix agents.");
        this.reports.prDescription = String(a.body); this.save(); this.journal("pr_description", { body: this.reports.prDescription });
        return text(JSON.stringify({ ok: true }));
      }
      case "report_pr_feedback": return this.reportFeedback(a.items as FeedbackReportItem[]);
      default: throw new Error(`Coordination tool ${tool} is not allowed`);
    }
  }

  private readSharedContext(): Result {
    const notices = this.verdicts.splice(0).map(v => [
      `Amendment ${v.id}${this.proposals.has(v.id) ? ` (${this.proposals.get(v.id)})` : ""} ${v.status} by the supervisor.`,
      ...(v.note ? [`Supervisor's note: ${v.note}`] : []),
      v.revised ? "The shared contract changed; the current version follows." : "The shared contract is unchanged; continue under it.",
    ].join("\n\n"));
    return text([...notices, this.shared || "(no shared context yet)"].join("\n\n---\n\n"));
  }

  private reportFeedback(items: FeedbackReportItem[]): Result {
    const fix = this.spec.fix;
    if (this.spec.role !== "fixer" || !fix) throw new Error("report_pr_feedback is only available to PR fix agents.");
    const open = new Map<string, FixItem>(fix.items.map(item => [item.sourceId, item]));
    assertFeedbackReport(items, new Map([...open].map(([id, item]) => [id, { kind: item.sourceKind }])), new Set(open.keys()));
    for (const item of items) this.reports.feedback[item.sourceId] = { decision: item.decision, reply: item.reply };
    this.save();
    this.journal("pr_feedback", { items });
    return feedbackReportAck(items, new Map([...open.keys()].map(id => [id, { decision: this.reports.feedback[id]?.decision ?? "pending" }])));
  }
}
