import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import type { HostConfig } from "../src/config/schema";
import { getDb } from "../src/db";
import type { TransportFactory } from "../src/remote/client";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";

export interface FakeBox {
  down?: boolean;
  protocolVersion?: number;
  tackVersion?: string;
  sessions: Array<{ id: string; title: string; status?: string; agents?: string[] }>;
  /** Session ids whose `list_agents` returns a tool error. */
  broken?: string[];
  connects: number;
  calls: string[];
  requestIds?: string[];
  delayCreate?: boolean;
  projects?: string[];
  writesEnabled?: boolean;
}

export function box(sessions: FakeBox["sessions"] = [], extra: Partial<FakeBox> = {}): FakeBox {
  return { sessions, connects: 0, calls: [], ...extra };
}

export const host = (name: string): HostConfig => ({ name, ssh: name });

const at = "2026-01-01T00:00:00.000Z";

function server(state: FakeBox): McpServer {
  const fake = new McpServer({ name: "fake", version: "1" });
  const reply = (name: string, run: (id: string) => unknown) =>
    fake.registerTool(name, { inputSchema: { session_id: z.string().optional(), include_archived: z.boolean().optional() } },
      async ({ session_id }) => {
        state.calls.push(name);
        return { content: [{ type: "text" as const, text: JSON.stringify(run(session_id ?? "")) }] };
      });
  reply("get_server_info", () => ({
    tackVersion: state.tackVersion ?? TACK_VERSION,
    protocolVersion: state.protocolVersion ?? REMOTE_PROTOCOL_VERSION,
    hostName: "box",
    tackHome: "/home/dev/.tack",
    projects: state.projects ?? [],
    writesEnabled: state.writesEnabled ?? false,
  }));
  reply("list_sessions", () => ({
    sessions: state.sessions.map((s) => ({ id: s.id, title: s.title, status: s.status ?? "active", created_at: at, updated_at: at })),
  }));
  reply("list_agents", (id) => {
    if (state.broken?.includes(id)) throw new Error("boom");
    return {
      agents: (state.sessions.find((s) => s.id === id)?.agents ?? []).map((agent) => ({
        id: agent, project_name: "app", status: "running", display_status: "running", created_at: at, updated_at: at,
      })),
    };
  });
  reply("list_prs", () => ({ prs: [] }));
  fake.registerTool("create_session", { inputSchema: { problem: z.string(), client_request_id: z.string() } }, async ({ problem, client_request_id }) => {
    state.calls.push("create_session");
    state.requestIds ??= [];
    state.requestIds.push(client_request_id);
    let row = state.sessions.find((s) => s.id === client_request_id);
    if (!row) { row = { id: client_request_id, title: problem }; state.sessions.push(row); }
    if (state.delayCreate && state.requestIds.length === 1) await new Promise((resolve) => setTimeout(resolve, 80));
    return { content: [{ type: "text" as const, text: JSON.stringify({ ...row, status: "active", created_at: at, updated_at: at }) }] };
  });
  for (const name of ["stop_session", "stop_agent", "continue_agent"]) fake.registerTool(name, { inputSchema: { session_id: z.string(), agent_id: z.string().optional() } }, async () => {
    state.calls.push(name);
    return { content: [{ type: "text" as const, text: "{}" }] };
  });
  return fake;
}

export function fakeTransport(boxes: Record<string, FakeBox>): TransportFactory {
  return ({ name }) => {
    const state = boxes[name]!;
    state.connects += 1;
    if (state.down) throw new Error("Connection closed");
    const [client, remote] = InMemoryTransport.createLinkedPair();
    void server(state).connect(remote);
    return client;
  };
}

export function clearMirror(): void {
  getDb().exec("DELETE FROM mirror_sessions; DELETE FROM remote_hosts;");
}
