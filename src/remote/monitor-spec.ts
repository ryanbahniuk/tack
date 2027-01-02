import { z } from "zod";
import { ModelSchema, PricingSchema } from "../config/schema";
import { identifier } from "./run-spec";

export const FEED_EVENT_TYPES = ["status", "prompt", "text", "tool_call", "tool_result", "output", "diff", "message", "denial", "flag"] as const;

export const FeedEventSchema = z.object({
  key: z.string().min(1),
  source: z.string(),
  agentId: z.string().nullable(),
  type: z.string(),
  summary: z.string(),
  body: z.unknown().optional(),
  createdAt: z.string(),
});
export type FeedEvent = z.infer<typeof FeedEventSchema>;

export const MonitorSpecSchema = z.object({
  sessionId: identifier,
  monitorId: identifier,
  model: ModelSchema,
  pricing: z.record(z.string(), PricingSchema),
  persona: z.object({ name: z.string(), description: z.string() }),
  resumeRef: z.string().nullable(),
  cursor: z.number().int().nonnegative(),
});
export type MonitorSpec = z.infer<typeof MonitorSpecSchema>;
