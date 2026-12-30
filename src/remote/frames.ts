import { z } from "zod";
import { ModelSchema, PricingSchema, RuntimeKind } from "../config/schema";

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const worktree = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fresh") }),
  z.object({ kind: z.literal("pr"), head: z.string().min(1) }),
  z.object({ kind: z.literal("review_pr"), head: z.string().min(1), base: z.string().min(1) }),
  z.object({ kind: z.literal("branch"), base: z.string().min(1) }),
  z.object({ kind: z.literal("continue"), remoteWorktreePath: z.string().min(1) }),
]);

export const AgentExecInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), protocolVersion: z.number().int(), tackVersion: z.string() }),
  z.object({ type: z.literal("ensure_project"), project: z.object({ name: z.string().min(1), repo: z.string().min(1), description: z.string().min(1) }) }),
  z.object({ type: z.literal("prepare"), sessionId: identifier, agentId: identifier, worktree }),
  z.object({ type: z.literal("run"), prompt: z.string(), model: ModelSchema, pricing: z.record(z.string(), PricingSchema), sessionRef: z.string().optional(), resume: z.boolean(), fork: z.boolean(), posture: z.object({ access: z.enum(["read", "write"]), network: z.enum(["none", "sandbox"]) }), contextInputs: z.record(z.string(), z.unknown()), sandboxOverlay: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal("rpc_result"), id: z.string(), ok: z.boolean(), result: z.unknown().optional(), error: z.string().optional() }),
  z.object({ type: z.literal("cancel") }),
  z.object({ type: z.literal("cleanup"), sessionId: identifier }),
]);

export const AgentExecOutputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), protocolVersion: z.number().int(), tackVersion: z.string(), hostName: z.string(), runtimes: z.partialRecord(RuntimeKind, z.string()) }),
  z.object({ type: z.literal("project"), repoPath: z.string() }),
  z.object({ type: z.literal("prepared"), worktreePath: z.string(), branch: z.string(), base: z.string() }),
  z.object({ type: z.literal("phase"), label: z.string() }),
  z.object({ type: z.literal("event"), event: z.unknown() }),
  z.object({ type: z.literal("log"), chunk: z.string() }),
  z.object({ type: z.literal("rpc"), id: z.string(), method: z.enum(["coord", "gate"]), params: z.unknown() }),
  z.object({ type: z.literal("finished"), ok: z.boolean(), headSha: z.string() }),
  z.object({ type: z.literal("error"), message: z.string(), stage: z.enum(["hello", "ensure_project", "prepare", "run"]) }),
]);

export type AgentExecInput = z.infer<typeof AgentExecInputSchema>;
export type AgentExecOutput = z.infer<typeof AgentExecOutputSchema>;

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
