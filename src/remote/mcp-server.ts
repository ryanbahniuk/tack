import { hostname } from "node:os";
import { agentRole } from "../db";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig, modelForRole } from "../config/load";
import { ensureStarterConfig } from "../config/ensure";
import type { TackConfig } from "../config/schema";
import { createSupervisorSession, superviseInteractive, writeSupervisorPrompt } from "../supervisor/supervise";
import { spawnSessionTitler } from "../session/title";
import { prepareContinuation } from "../agent/continue";
import { spawnAgentRunner } from "../agent/detached";
import { stopAgent, stopSession } from "../session/lifecycle";
import { readArtifact } from "../artifacts/store";
import { agentDisplayStatus, sessionLive, sessionWorking } from "../cli/liveness";
import {
  getDb,
  getAgent,
  getSession,
  getSessionPr,
  latestSharedContext,
  listAgents,
  listPrFeedback,
  listSessionPrs,
  listSessions,
  listSharedContext,
  sessionTotalCost,
  type AgentRow,
  type SessionPrRow,
  type SessionRow,
} from "../db";
import { TACK_HOME } from "../paths";
import { mergePending, pendingSources, writePending } from "./pending";
import { tmuxListSessions } from "../session/tmux";
import {
  CreateSessionInputSchema, ContinueAgentInputSchema, StopAgentInputSchema, StopSessionInputSchema,
  REMOTE_PROTOCOL_VERSION,
  TACK_VERSION,
  type RemoteAgent,
  type RemotePr,
  type RemoteSession,
  type RemoteTool,
} from "./protocol";

// Explicit field picks: pids, worktree paths, resume refs and *_ref paths never leave the host.
function sessionView(s: SessionRow, tmux: ReadonlySet<string>): RemoteSession {
  return {
    id: s.id,
    title: s.title,
    status: s.status,
    runtime: s.runtime,
    supervisor_model: s.supervisor_model,
    cost: sessionTotalCost(s.id).total,
    live: sessionLive(s, tmux),
    working: sessionWorking(s, tmux),
    awaiting_reason: s.awaiting_input_at ? (s.awaiting_reason ?? "input") : null,
    created_at: s.created_at,
    updated_at: s.updated_at,
    archived_at: s.archived_at,
  };
}

function agentView(a: AgentRow): RemoteAgent {
  return {
    id: a.id,
    project_name: a.project_name,
    kind: agentRole(a),
    status: a.status,
    display_status: agentDisplayStatus(a).label,
    model: a.model,
    runtime: a.runtime,
    branch: a.branch,
    cost: a.cost,
    activity: a.activity,
    activity_at: a.activity_at,
    error: a.error,
    attempt: a.attempt,
    created_at: a.created_at,
    updated_at: a.updated_at,
    finished_at: a.finished_at,
  };
}

function prView(p: SessionPrRow): RemotePr {
  return {
    id: p.id,
    project_name: p.project_name,
    number: p.number,
    url: p.url,
    title: p.title,
    state: p.state,
    head_branch: p.head_branch,
    ci_status: p.ci_status,
    review_status: p.review_status,
    mergeable: p.mergeable,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

function requireSession(id: string): SessionRow {
  const session = getSession(id);
  if (!session) throw new Error(`Unknown session ${id}`);
  return session;
}

function requireAgent(sessionId: string, agentId: string): AgentRow {
  const agent = getAgent(agentId);
  if (!agent || agent.session_id !== sessionId) throw new Error(`Unknown agent ${agentId} in session ${sessionId}`);
  return agent;
}

/** The remote surface is separate from the supervisor and ops servers. */
export function createRemoteServer(options: { config?: TackConfig; startSession?: typeof superviseInteractive; startAgent?: typeof spawnAgentRunner; startTitler?: typeof spawnSessionTitler } = {}): McpServer {
  const config = options.config;
  const writes = config?.remoteWrites === true;
  const server = new McpServer({ name: "tack-remote", version: TACK_VERSION });
  const tool = <S extends z.ZodRawShape>(
    name: RemoteTool,
    description: string,
    inputSchema: S,
    run: (args: z.infer<z.ZodObject<S>>) => unknown,
  ) =>
    server.registerTool(name, { description, inputSchema: inputSchema as z.ZodRawShape, annotations: { readOnlyHint: true } },
      async (args) => ({ content: [{ type: "text" as const, text: JSON.stringify(run(args as z.infer<z.ZodObject<S>>)) }] }));
  const session_id = z.string();
  const agent_id = z.string();

  tool("get_server_info", "Tack version, protocol version, host name and TACK_HOME.", {}, () => ({
    tackVersion: TACK_VERSION,
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    hostName: hostname(),
    tackHome: TACK_HOME,
    projects: config?.projects.map((p) => p.name) ?? [],
    writesEnabled: writes,
  }));
  tool("list_sessions", "Sessions on this host.", { include_archived: z.boolean().optional() }, ({ include_archived }) => {
    const tmux = tmuxListSessions();
    return { sessions: listSessions(include_archived ?? false).map((s) => sessionView(s, tmux)) };
  });
  tool("get_session", "One session.", { session_id }, (a) => sessionView(requireSession(a.session_id), tmuxListSessions()));
  tool("list_agents", "Agents of a session.", { session_id }, (a) => ({
    agents: listAgents(requireSession(a.session_id).id).map(agentView),
  }));
  tool("get_agent", "One agent.", { session_id, agent_id }, (a) => agentView(requireAgent(a.session_id, a.agent_id)));
  tool("read_agent_status", "An agent's current status and activity.", { session_id, agent_id }, (a) => {
    const { id, status, display_status, activity, activity_at, error, attempt, finished_at } =
      agentView(requireAgent(a.session_id, a.agent_id));
    return { id, status, display_status, activity, activity_at, error, attempt, finished_at };
  });
  tool("read_shared_context", "A session's shared contract (latest unless a version is given).",
    { session_id, version: z.number().int().optional() }, (a) => {
      const id = requireSession(a.session_id).id;
      const row = a.version === undefined ? latestSharedContext(id) : listSharedContext(id).find((c) => c.version === a.version);
      return row
        ? { version: row.version, authored_by: row.authored_by, body: readArtifact(row.body_ref) }
        : { version: null, authored_by: null, body: "" };
    });
  tool("list_prs", "PRs tracked by a session.", { session_id }, (a) => ({
    prs: listSessionPrs(requireSession(a.session_id).id).map(prView),
  }));
  tool("read_pr_feedback", "Review feedback ingested for one PR.", { session_id, pr_id: z.string() }, (a) => {
    const pr = getSessionPr(a.pr_id);
    if (!pr || pr.session_id !== a.session_id) throw new Error(`Unknown PR ${a.pr_id} in session ${a.session_id}`);
    return {
      feedback: listPrFeedback(pr.id).map((f) => ({
        source_id: f.source_id,
        kind: f.source_kind,
        author: f.author,
        url: f.url,
        path: f.path,
        line: f.line,
        decision: f.decision,
        created_at: f.created_at,
        handled_at: f.handled_at,
        body: readArtifact(f.body_ref),
        reply: readArtifact(f.reply_ref),
      })),
    };
  });
  const write = <S extends z.ZodRawShape>(name: string, schema: S, run: (args: z.infer<z.ZodObject<S>>) => unknown | Promise<unknown>) => {
    const registered = server.registerTool(name, { inputSchema: schema as z.ZodRawShape }, async (args) => ({
      content: [{ type: "text" as const, text: JSON.stringify(await run(args as z.infer<z.ZodObject<S>>)) }],
    }));
    if (!writes) registered.disable();
  };
  const requiredConfig = () => {
    if (!config || !writes) throw new Error("Remote writes are disabled on this host");
    return config;
  };
  write("create_session", CreateSessionInputSchema.shape, async ({ problem, client_request_id, projects, project_sources }) => {
    const box = requiredConfig();
    const prior = getDb().query("SELECT id FROM sessions WHERE client_request_id = ?").get(client_request_id) as { id: string } | null;
    if (prior) return sessionView(requireSession(prior.id), tmuxListSessions());
    const pending = pendingSources(box, project_sources ?? []);
    const available = mergePending(box, pending);
    if (!available.projects.length) throw new Error("No projects configured on this host");
    for (const project of projects ?? []) {
      if (!available.projects.some((p) => p.name === project)) throw new Error(`Unknown project ${project} on this host`);
    }
    const selectedPending = projects?.length ? pending.filter((p) => projects.includes(p.name)) : pending;
    const selected = projects?.length ? { ...available, projects: available.projects.filter((p) => projects.includes(p.name)) } : available;
    const db = getDb();
    const create = db.transaction(() => {
      const existing = db.query("SELECT id FROM sessions WHERE client_request_id = ?").get(client_request_id) as { id: string } | null;
      if (existing) return { session: requireSession(existing.id), created: false };
      const session = createSupervisorSession(problem, selected, modelForRole(selected, "supervisor"), client_request_id);
      return { session, created: true };
    });
    const { session, created } = create.immediate();
    if (created) {
      writePending(session.id, selectedPending);
      writeSupervisorPrompt(session.id, problem);
      (options.startTitler ?? spawnSessionTitler)(session.id);
      const started = await (options.startSession ?? superviseInteractive)({ session, prompt: problem, resume: false, config: selected, park: true });
      if (!started.detached) throw new Error(`Session ${session.id} was created but could not be parked; tmux is required`);
    }
    return sessionView(requireSession(session.id), tmuxListSessions());
  });
  write("continue_agent", ContinueAgentInputSchema.shape, ({ session_id, agent_id, prompt }) => {
    const box = requiredConfig();
    requireSession(session_id);
    const agent = requireAgent(session_id, agent_id);
    if (agent.status === "running" || agent.status === "pending") return agentView(agent);
    const queued = prepareContinuation(session_id, agent_id, prompt?.trim() || "Continue.", box);
    (options.startAgent ?? spawnAgentRunner)(session_id, agent_id);
    return agentView(getAgent(queued.id)!);
  });
  write("stop_agent", StopAgentInputSchema.shape, ({ session_id, agent_id }) => {
    requiredConfig();
    requireSession(session_id);
    const agent = requireAgent(session_id, agent_id);
    if (agent.status === "running" || agent.status === "pending") stopAgent(agent_id);
    return agentView(getAgent(agent_id)!);
  });
  write("stop_session", StopSessionInputSchema.shape, ({ session_id }) => {
    requiredConfig();
    requireSession(session_id);
    stopSession(session_id);
    return sessionView(requireSession(session_id), tmuxListSessions());
  });
  const limit = 1024 * 1024;
  const marker = "\n[truncated]";
  const capped = (body: string) => {
    const bytes = Buffer.from(body);
    if (bytes.length <= limit) return body;
    return bytes.subarray(0, limit - Buffer.byteLength(marker) - 3).toString("utf8").replace(/\uFFFD$/, "") + marker;
  };
  server.registerResource("agent-artifact", new ResourceTemplate("tack://{host}/sessions/{session}/agents/{agent}/{kind}", { list: undefined }), {}, async (uri, vars) => {
    const session = String(vars.session);
    const agent = requireAgent(session, String(vars.agent));
    const kind = String(vars.kind);
    if (kind !== "diff" && kind !== "output" && kind !== "prompt") throw new Error("Unknown artifact");
    return { contents: [{ uri: uri.href, mimeType: "text/plain", text: capped(readArtifact(agent[`${kind}_ref`])) }] };
  });
  server.registerResource("shared-context", new ResourceTemplate("tack://{host}/sessions/{session}/shared-context/{version}", { list: undefined }), {}, async (uri, vars) => {
    const session = requireSession(String(vars.session));
    const version = String(vars.version);
    if (!/^[1-9]\d*$/.test(version)) throw new Error("Invalid shared context version");
    const row = listSharedContext(session.id).find((c) => c.version === Number(version));
    if (!row) throw new Error("Unknown shared context version");
    return { contents: [{ uri: uri.href, mimeType: "text/plain", text: capped(readArtifact(row.body_ref)) }] };
  });
  return server;
}

export async function runRemoteServer(): Promise<void> {
  // stdout carries MCP frames only.
  console.log = console.info = console.debug = (...args: unknown[]) => console.error(...args);
  ensureStarterConfig();
  const config = await loadConfig().catch(() => undefined);
  await createRemoteServer({ config }).connect(new StdioServerTransport());
}
