import { z } from "zod";
import type { HostConfig } from "../config/schema";
import {
  listMirrorSessions,
  markMirrorHostError,
  markMirrorOrphans,
  saveRemoteHost,
  upsertMirrorSession,
} from "../db";
import { nowIso } from "../util/id";
import { HostClient, RemoteToolError, type HostClientOptions } from "./client";
import { RemoteAgentSchema, RemotePrSchema, RemoteSessionSchema } from "./protocol";

const SessionsSchema = z.object({ sessions: z.array(RemoteSessionSchema) });
const AgentsSchema = z.object({ agents: z.array(RemoteAgentSchema) });
const PrsSchema = z.object({ prs: z.array(RemotePrSchema) });

/**
 * Read-only cache of remote hosts in the local DB. Each host syncs on its own, so a
 * slow or dead one never delays the others. Nothing is ever written to a remote.
 */
export class RemoteMirror {
  readonly clients: HostClient[];
  private readonly inFlight = new Map<string, Promise<void>>();
  private closed = false;

  constructor(hosts: HostConfig[], options: HostClientOptions = {}) {
    this.clients = hosts.map((host) => new HostClient(host, options));
  }

  /** Reconciles every host that is due. `onHost` fires as each one finishes. */
  async poll(onHost?: (name: string) => void): Promise<void> {
    await Promise.allSettled(this.clients.map((client) => {
      const name = client.host.name;
      const running = this.inFlight.get(name);
      if (running || this.closed || !client.due()) return running;
      const sync = this.sync(client)
        .finally(() => this.inFlight.delete(name))
        .then(() => onHost?.(name));
      this.inFlight.set(name, sync);
      return sync;
    }));
  }

  private async sync(client: HostClient): Promise<void> {
    const host = client.host.name;
    try {
      if (!(await client.connect())) return this.recordFailure(client);
      const { sessions } = SessionsSchema.parse(await client.call("list_sessions", { include_archived: true }));
      const known = new Map(listMirrorSessions().filter((s) => s.origin_host === host).map((s) => [s.id, s]));
      for (const session of sessions) {
        if (this.closed) return;
        const unchanged = session.status === "archived" && known.get(session.id)?.children_version === session.updated_at;
        if (unchanged) {
          upsertMirrorSession(host, session, null, nowIso());
          continue;
        }
        try {
          const { agents } = AgentsSchema.parse(await client.call("list_agents", { session_id: session.id }));
          const { prs } = PrsSchema.parse(await client.call("list_prs", { session_id: session.id }));
          upsertMirrorSession(host, session, { agents, prs }, nowIso());
        } catch (error) {
          if (!(error instanceof RemoteToolError)) throw error;
          upsertMirrorSession(host, session, null, nowIso(), error.message.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 500));
        }
      }
      markMirrorOrphans(host, sessions.map((s) => s.id), nowIso());
      client.succeeded();
      saveRemoteHost({ name: host, status: "ok", error: null, info: client.info, seenAt: nowIso() });
    } catch (error) {
      // A close() mid-sync is our own doing, not the host's.
      if (this.closed) return;
      await client.failed(error);
      this.recordFailure(client);
    }
  }

  private recordFailure(client: HostClient): void {
    if (this.closed) return;
    const name = client.host.name;
    saveRemoteHost({ name, status: client.status, error: client.error, info: client.info, seenAt: null });
    markMirrorHostError(name, client.error);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(this.clients.map((client) => client.close()));
  }
}
