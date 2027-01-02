import { createHash } from "node:crypto";
import type { AgentSandbox, JiraConfig, Model, PrWatch, ResolvedPersona } from "../config/schema";
import type { DutyInput } from "../remote/frames";

export type WatchSessionFrame = Extract<DutyInput, { type: "watch_session" }>;

/** What a box-side row's `watch_host` holds: rows it owns are marked with the box's own marker, never the laptop's host name. */
export const BOX_WATCH_MARKER = "box";

export interface WatchProjectSnapshot {
  name: string;
  repo: string;
  description: string;
  prWatch?: { allowAuthors: { bots: string[]; humans: string[] } };
  agentSandbox?: Pick<AgentSandbox, "allowedDomains" | "unsandboxedCommands">;
}

/** The slice of the laptop's config a box needs to act for one session: no secrets, no paths. */
export interface WatchConfigSnapshot {
  prWatch: PrWatch;
  jira?: Pick<JiraConfig, "connection" | "siteUrl" | "cloudId" | "watch">;
  agentReuse: { enabled: boolean; maxIdleHours: number };
  personas: ResolvedPersona[];
  models: Array<Omit<Model, "launcher">>;
  projects: WatchProjectSnapshot[];
  hosts: [];
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, canonical(v)]));
  return value;
}

/** Order-independent hash of everything in the frame except its request id. */
export function snapshotHash(frame: Omit<WatchSessionFrame, "id"> | WatchSessionFrame): string {
  const { id: _id, ...rest } = frame as WatchSessionFrame;
  return createHash("sha256").update(JSON.stringify(canonical(rest))).digest("hex");
}
