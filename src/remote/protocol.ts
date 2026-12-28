import { z } from "zod";
import pkg from "../../package.json";
import { parseGitHubRepo } from "../projects/clone";
import { ProjectMetadataSchema, ProjectSchema } from "../config/schema";

export const REMOTE_PROTOCOL_VERSION = 2;
export const TACK_VERSION: string = pkg.version;

export const REMOTE_TOOLS = [
  "get_server_info",
  "list_sessions",
  "get_session",
  "list_agents",
  "get_agent",
  "read_agent_status",
  "read_shared_context",
  "list_prs",
  "read_pr_feedback",
] as const;
export const REMOTE_WRITE_TOOLS = ["create_session", "continue_agent", "stop_agent", "stop_session"] as const;
export type RemoteWriteTool = (typeof REMOTE_WRITE_TOOLS)[number];

export const MAX_PROJECT_SOURCES = 500;
export const ProjectSourceSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/),
  repo: z.string().refine((r) => parseGitHubRepo(r) !== null, "repo must be a github.com repository"),
  description: z.string().min(1).max(4000),
  metadata: ProjectMetadataSchema.optional(),
  frontend: z.boolean().optional(),
  prWatch: ProjectSchema.shape.prWatch,
}).strict();
export type ProjectSource = z.infer<typeof ProjectSourceSchema>;

export const CreateSessionInputSchema = z.object({
  problem: z.string().trim().min(1),
  client_request_id: z.string().min(1),
  projects: z.array(z.string().min(1)).optional(),
  project_sources: z.array(ProjectSourceSchema).max(MAX_PROJECT_SOURCES).optional(),
});
export const ContinueAgentInputSchema = z.object({ session_id: z.string().min(1), agent_id: z.string().min(1), prompt: z.string().optional() });
export const StopAgentInputSchema = z.object({ session_id: z.string().min(1), agent_id: z.string().min(1) });
export const StopSessionInputSchema = z.object({ session_id: z.string().min(1) });

export type RemoteTool = (typeof REMOTE_TOOLS)[number];

// Remote strings end up in the local terminal, so control sequences are stripped on the way in.
const line = z.string().transform((s) => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 2000));
const nullableLine = line.nullable().default(null);

export const ServerInfoSchema = z.object({
  tackVersion: line,
  protocolVersion: z.number().int(),
  hostName: line,
  tackHome: line,
  projects: z.array(line).default([]),
  writesEnabled: z.boolean().default(false),
});
export type ServerInfo = z.infer<typeof ServerInfoSchema>;

export const RemoteSessionSchema = z.object({
  id: line,
  title: nullableLine,
  status: line,
  runtime: nullableLine,
  supervisor_model: nullableLine,
  cost: z.number().default(0),
  live: z.boolean().default(false),
  working: z.boolean().default(false),
  awaiting_reason: nullableLine,
  created_at: line,
  updated_at: line,
  archived_at: nullableLine,
});
export type RemoteSession = z.infer<typeof RemoteSessionSchema>;

export const RemoteAgentSchema = z.object({
  id: line,
  project_name: line,
  kind: nullableLine,
  status: line,
  display_status: line,
  model: nullableLine,
  runtime: nullableLine,
  branch: nullableLine,
  cost: z.number().default(0),
  activity: nullableLine,
  activity_at: nullableLine,
  error: nullableLine,
  attempt: z.number().default(0),
  created_at: line,
  updated_at: line,
  finished_at: nullableLine,
});
export type RemoteAgent = z.infer<typeof RemoteAgentSchema>;

export const RemotePrSchema = z.object({
  id: line,
  project_name: nullableLine,
  number: z.number().nullable().default(null),
  url: line,
  title: nullableLine,
  state: nullableLine,
  head_branch: nullableLine,
  ci_status: nullableLine,
  review_status: nullableLine,
  mergeable: nullableLine,
  created_at: line,
  updated_at: line,
});
export type RemotePr = z.infer<typeof RemotePrSchema>;

/** `package.json` semver: same major, and below 1.0 the same minor too. */
export function incompatibility(
  info: Pick<ServerInfo, "tackVersion" | "protocolVersion">,
  local = { tackVersion: TACK_VERSION, protocolVersion: REMOTE_PROTOCOL_VERSION },
): string | null {
  if (info.protocolVersion !== local.protocolVersion)
    return info.protocolVersion === 1 && local.protocolVersion === 2
      ? "upgrade remote tack to protocol 2"
      : `remote protocol ${info.protocolVersion}, local ${local.protocolVersion}`;
  const release = (v: string) => {
    const [major = "", minor = ""] = v.split(".");
    return major === "0" ? `0.${minor}` : major;
  };
  if (release(info.tackVersion) !== release(local.tackVersion))
    return `remote tack ${info.tackVersion}, local ${local.tackVersion}`;
  return null;
}

export const CreateSessionOutputSchema = RemoteSessionSchema;
export const ContinueAgentOutputSchema = RemoteAgentSchema;
export const StopAgentOutputSchema = RemoteAgentSchema;
export const StopSessionOutputSchema = RemoteSessionSchema;
