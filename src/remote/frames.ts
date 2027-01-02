import { z } from "zod";
import { RuntimeKind } from "../config/schema";
import { AgentSnapshotSchema, identifier, PostFixResultSchema, PrResultSchema, RunSpecSchema } from "./run-spec";
import { FeedEventSchema, MonitorSpecSchema } from "./monitor-spec";

const worktree = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fresh") }),
  z.object({ kind: z.literal("pr"), head: z.string().min(1) }),
  z.object({ kind: z.literal("review_pr"), head: z.string().min(1), base: z.string().min(1) }),
  z.object({ kind: z.literal("branch"), base: z.string().min(1) }),
  z.object({ kind: z.literal("continue"), remoteWorktreePath: z.string().min(1) }),
]);

const runRef = { sessionId: identifier, agentId: identifier };

export const AgentExecInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), protocolVersion: z.number().int(), tackVersion: z.string() }),
  z.object({ type: z.literal("ensure_project"), project: z.object({ name: z.string().min(1), repo: z.string().min(1), description: z.string().min(1) }) }),
  z.object({ type: z.literal("prepare"), sessionId: identifier, agentId: identifier, worktree }),
  z.object({ type: z.literal("dispatch"), spec: RunSpecSchema }),
  z.object({ type: z.literal("attach"), ...runRef, afterSeq: z.number().int().nonnegative() }),
  z.object({ type: z.literal("cancel"), ...runRef }),
  z.object({ type: z.literal("context"), ...runRef, sharedContext: z.string(), agents: z.array(AgentSnapshotSchema) }),
  z.object({ type: z.literal("amendment_verdict"), ...runRef, id: z.string(), status: z.string(), note: z.string(), revised: z.string() }),
  z.object({ type: z.literal("flag_decision"), ...runRef, flagId: z.string(), decision: z.enum(["approve", "stop"]) }),
  z.object({ type: z.literal("monitor_start"), sessionId: identifier, spec: MonitorSpecSchema }),
  z.object({ type: z.literal("feed"), sessionId: identifier, events: z.array(FeedEventSchema) }),
  z.object({ type: z.literal("cleanup"), sessionId: identifier }),
]);

export const RunStateSchema = z.enum(["running", "finished", "lost", "missing"]);

export const AgentExecOutputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), protocolVersion: z.number().int(), tackVersion: z.string(), hostName: z.string(), runtimes: z.partialRecord(RuntimeKind, z.string()) }),
  z.object({ type: z.literal("project"), repoPath: z.string() }),
  z.object({ type: z.literal("prepared"), worktreePath: z.string(), branch: z.string(), base: z.string() }),
  z.object({ type: z.literal("dispatched"), state: RunStateSchema }),
  z.object({ type: z.literal("attached"), state: RunStateSchema, lastSeq: z.number().int().nonnegative() }),
  z.object({ type: z.literal("ack") }),
  z.object({ type: z.literal("attach_end") }),
  z.object({ type: z.literal("phase"), seq: z.number().int(), label: z.string() }),
  z.object({ type: z.literal("event"), seq: z.number().int(), event: z.unknown() }),
  z.object({ type: z.literal("log"), seq: z.number().int(), chunk: z.string() }),
  z.object({ type: z.literal("coord"), seq: z.number().int(), record: z.string(), data: z.unknown() }),
  z.object({ type: z.literal("pr_result"), seq: z.number().int(), result: PrResultSchema }),
  z.object({ type: z.literal("post_fix_result"), seq: z.number().int(), result: PostFixResultSchema }),
  z.object({ type: z.literal("flag"), seq: z.number().int(), flag: z.object({ id: z.string(), agentId: z.string(), reason: z.string(), severity: z.string(), excerpt: z.string() }) }),
  z.object({ type: z.literal("monitor"), seq: z.number().int(), update: z.object({ cost: z.number().optional(), usage: z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() }).optional(), costSource: z.string().optional(), activity: z.string().optional(), error: z.string().nullable().optional(), resumeRef: z.string().optional(), cursor: z.number().optional(), laptopCursor: z.number().optional() }) }),
  z.object({ type: z.literal("finished"), seq: z.number().int(), ok: z.boolean(), headSha: z.string() }),
  z.object({ type: z.literal("error"), message: z.string(), stage: z.enum(["hello", "ensure_project", "prepare", "dispatch", "attach", "inbox", "monitor"]) }),
]);

export type AgentExecInput = z.infer<typeof AgentExecInputSchema>;
export type AgentExecOutput = z.infer<typeof AgentExecOutputSchema>;
export type RunState = z.infer<typeof RunStateSchema>;
export type JournalOutput = Extract<AgentExecOutput, { seq: number }>;

export function encodeFrame(frame: AgentExecInput | AgentExecOutput): string {
  return `${JSON.stringify(frame)}\n`;
}

export function decodeInputFrame(line: string): AgentExecInput {
  return AgentExecInputSchema.parse(JSON.parse(line));
}

export function decodeOutputFrame(line: string): AgentExecOutput {
  return AgentExecOutputSchema.parse(JSON.parse(line));
}

export class FrameDecoder<T> {
  private readonly decoder = new TextDecoder();
  private pending = "";

  constructor(private readonly decode: (line: string) => T, private readonly maxChars = 16 * 1024 * 1024) {}

  push(chunk: Uint8Array): T[] {
    this.pending += this.decoder.decode(chunk, { stream: true });
    const lines = this.pending.split("\n");
    this.pending = lines.pop()!;
    if (this.pending.length > this.maxChars || lines.some(line => line.length > this.maxChars)) throw new Error("agent exec frame too large");
    return lines.filter(line => line.length > 0).map(this.decode);
  }

  finish(): void {
    this.pending += this.decoder.decode();
    if (this.pending.length) throw new Error("incomplete agent exec frame");
  }
}
