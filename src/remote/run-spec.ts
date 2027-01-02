import { z } from "zod";
import { ModelSchema, PricingSchema } from "../config/schema";

export const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);

export const ContextInputsSchema = z.object({
  sharedContext: z.string().optional(), review: z.boolean().optional(), prFix: z.boolean().optional(), bootConfigured: z.boolean().optional(),
  persona: z.object({ name: z.string(), description: z.string() }).optional(),
  reviewedAgent: z.object({ id: z.string(), branch: z.string(), base: z.string() }).optional(),
  reviewedPr: z.object({ number: z.number().nullable(), url: z.string(), headBranch: z.string(), base: z.string() }).optional(),
});

export const AgentSnapshotSchema = z.object({
  id: z.string(), persona: z.string().optional(), workspace_type: z.string().optional(), project: z.string(),
  status: z.string(), model: z.string().nullable(), runtime: z.string().nullable(), cost: z.number(),
});

export const PrInputsSchema = z.object({
  autoOpenPrs: z.boolean(),
  draft: z.boolean(),
  prBranch: z.string().min(1),
  base: z.string().optional(),
  jiraKey: z.string().optional(),
  takenBranches: z.array(z.string()),
  fallbackTitle: z.string(),
});

export const FixItemSchema = z.object({
  id: z.string(), sourceId: z.string(), sourceKind: z.string(), inReplyTo: z.string().nullable(), author: z.string().nullable(),
  isBot: z.boolean(), url: z.string().nullable(), original: z.string(),
});

export const FixInputsSchema = z.object({
  prHeadBranch: z.string().min(1),
  prNumber: z.number().nullable(),
  prUrl: z.string(),
  autoPush: z.boolean(),
  replies: z.boolean(),
  commitSubject: z.string(),
  diffBase: z.string().nullable(),
  baseDescription: z.string().nullable(),
  items: z.array(FixItemSchema),
});

export const RunSpecSchema = z.object({
  sessionId: identifier, agentId: identifier, projectName: z.string().min(1),
  worktree: z.object({ worktreePath: z.string().min(1), branch: z.string().min(1), base: z.string().min(1) }),
  prompt: z.string(), model: ModelSchema, pricing: z.record(z.string(), PricingSchema),
  sessionRef: z.string().optional(), resume: z.boolean(), fork: z.boolean(), continuation: z.boolean(),
  posture: z.object({ access: z.enum(["read", "write"]), network: z.enum(["none", "sandbox"]) }),
  contextInputs: ContextInputsSchema,
  sandboxOverlay: z.record(z.string(), z.unknown()),
  agents: z.array(AgentSnapshotSchema),
  role: z.enum(["builder", "review", "fixer"]),
  repoPath: z.string().optional(),
  pr: PrInputsSchema.optional(),
  fix: FixInputsSchema.optional(),
});

export type RunSpec = z.infer<typeof RunSpecSchema>;
export type PrInputs = z.infer<typeof PrInputsSchema>;
export type FixInputs = z.infer<typeof FixInputsSchema>;
export type FixItem = z.infer<typeof FixItemSchema>;
export type AgentSnapshot = z.infer<typeof AgentSnapshotSchema>;

export const BaseSyncSchema = z.object({
  status: z.string(), base: z.string().nullable().optional(), fetched: z.boolean().optional(),
  baseSha: z.string().optional(), conflictedFiles: z.array(z.string()).optional(), error: z.string().optional(),
});

export const PrResultSchema = z.object({
  status: z.enum(["opened", "pushed", "awaiting_signature", "failed"]),
  title: z.string().optional(), body: z.string().optional(), draft: z.boolean().optional(),
  url: z.string().optional(), number: z.number().nullable().optional(), headBranch: z.string().optional(), pushedSha: z.string().optional(),
  baseSync: BaseSyncSchema.optional(), error: z.string().optional(),
});
export type PrResult = z.infer<typeof PrResultSchema>;

export const FixReplyRecordSchema = z.object({
  feedbackId: z.string(),
  handled: z.enum(["posted", "skipped", "unreported", "failed"]),
  url: z.string().nullable().optional(),
});

export const PostFixResultSchema = z.object({
  outcome: z.enum(["pushed", "no_changes", "not_pushed", "push_rejected", "awaiting_signature"]),
  pushedSha: z.string().optional(),
  error: z.string().optional(),
  descriptionUpdated: z.boolean(),
  description: z.string().optional(),
  replies: z.array(FixReplyRecordSchema),
});
export type PostFixResult = z.infer<typeof PostFixResultSchema>;
export type FixReplyRecord = z.infer<typeof FixReplyRecordSchema>;
