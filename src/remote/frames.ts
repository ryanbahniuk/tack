import { z } from "zod";
import { ModelSchema, PricingSchema, RuntimeKind } from "../config/schema";

function dutyProjectShape() {
  return z.object({ name: z.string().min(1), repo: z.string().min(1), description: z.string().min(1) }).loose();
}

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const worktree = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fresh") }),
  z.object({ kind: z.literal("pr"), head: z.string().min(1) }),
  z.object({ kind: z.literal("review_pr"), head: z.string().min(1), base: z.string().min(1) }),
  z.object({ kind: z.literal("branch"), base: z.string().min(1) }),
  z.object({ kind: z.literal("continue"), remoteWorktreePath: z.string().min(1) }),
  z.object({ kind: z.literal("scratch") }),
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

const watchRow = z.record(z.string(), z.unknown());
export const WatchSessionSchema = z.object({
  type: z.literal("watch_session"),
  id: z.string(),
  sessionId: identifier,
  watchEpoch: z.number().int().positive(),
  session: watchRow,
  prs: z.array(watchRow),
  feedback: z.array(watchRow),
  dependencies: z.array(watchRow),
  jiraTickets: z.array(watchRow),
  contract: z.array(z.object({ version: z.number().int(), bodyRef: z.string().nullable(), authoredBy: z.string(), createdAt: z.string() })),
  config: z.object({ projects: z.array(dutyProjectShape()) }).loose(),
  evidence: z.unknown(),
  artifacts: z.array(z.object({ rel: z.string().min(1), content: z.string() })),
});

const dutyProject = z.object({ name: z.string().min(1), repo: z.string().min(1), description: z.string().min(1) });

/** Frames for `tack __duty-exec`: background duties' GitHub I/O on the box. Requests carry an `id` so many can be in flight on one connection. */
export const DutyInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), protocolVersion: z.number().int(), tackVersion: z.string() }),
  z.object({ type: z.literal("ensure_project"), id: z.string(), project: dutyProject }),
  z.object({ type: z.literal("gh"), id: z.string(), project: z.string().min(1), args: z.array(z.string()), stdin: z.string().optional() }),
  z.object({ type: z.literal("push"), id: z.string(), project: z.string().min(1), ref: z.string().min(1), expectSha: z.string().min(1), remoteBranch: z.string().min(1), sign: z.boolean() }),
  WatchSessionSchema,
  z.object({ type: z.literal("close") }),
]);

export const DutyOutputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), protocolVersion: z.number().int(), tackVersion: z.string(), hostName: z.string(), gh: z.boolean(), watch: z.boolean() }),
  z.object({ type: z.literal("project"), id: z.string(), repoPath: z.string() }),
  z.object({ type: z.literal("gh_result"), id: z.string(), code: z.number().int(), stdout: z.string(), stderr: z.string() }),
  z.object({ type: z.literal("push_result"), id: z.string(), ok: z.boolean(), pushedSha: z.string().optional(), error: z.string().optional(), signingError: z.string().optional(), refusal: z.enum(["missing_ref", "sha_mismatch"]).optional() }),
  z.object({ type: z.literal("watch_ack"), id: z.string(), sessionId: z.string(), watchEpoch: z.number().int(), snapshotHash: z.string(), projectPaths: z.record(z.string(), z.string()), refused: z.string().optional() }),
  z.object({ type: z.literal("error"), id: z.string().optional(), message: z.string() }),
]);

export type DutyInput = z.infer<typeof DutyInputSchema>;
export type DutyOutput = z.infer<typeof DutyOutputSchema>;

export function decodeDutyInput(line: string): DutyInput {
  return DutyInputSchema.parse(JSON.parse(line));
}

export function decodeDutyOutput(line: string): DutyOutput {
  return DutyOutputSchema.parse(JSON.parse(line));
}

export type AgentExecInput = z.infer<typeof AgentExecInputSchema>;
export type AgentExecOutput = z.infer<typeof AgentExecOutputSchema>;

export function encodeFrame(frame: AgentExecInput | AgentExecOutput | DutyInput | DutyOutput): string {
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
