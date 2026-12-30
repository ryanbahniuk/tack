import pc from "picocolors";
import type { HostConfig } from "../config/schema";
import { listRemoteHosts, saveRemoteHost, type RemoteHostRow } from "../db";
import { helloFrame, quietTransport, type AgentTransportFactory } from "./health";
import { incompatibility } from "./protocol";

export type HostListStatus = "ok" | "version-mismatch" | "unreachable" | "unknown";

export interface HostListRow {
  name: string;
  ssh: string;
  agentHost: boolean;
  status: HostListStatus;
  tackVersion: string | null;
  protocolVersion: number | null;
  hostName: string | null;
  runtimes: string[] | null;
  lastSeenAt: string | null;
  error: string | null;
}

export async function probeHosts(hosts: HostConfig[], options: { agentHost?: string; transport?: AgentTransportFactory } = {}): Promise<HostListRow[]> {
  const transport = options.transport ?? quietTransport;
  return Promise.all(hosts.map(async (host): Promise<HostListRow> => {
    const base = { name: host.name, ssh: host.ssh, agentHost: host.name === options.agentHost };
    try {
      const hello = await helloFrame(host, transport);
      const mismatch = incompatibility(hello);
      const seenAt = new Date().toISOString();
      const status = mismatch ? "version-mismatch" : "ok";
      saveRemoteHost({ name: host.name, status, error: mismatch, seenAt, info: { ...hello, tackHome: "", projects: [] } });
      return {
        ...base, status, error: mismatch, lastSeenAt: seenAt,
        tackVersion: hello.tackVersion, protocolVersion: hello.protocolVersion, hostName: hello.hostName, runtimes: Object.keys(hello.runtimes),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      saveRemoteHost({ name: host.name, status: "unreachable", error: message, seenAt: null, info: null });
      const previous = listRemoteHosts().find(row => row.name === host.name);
      return {
        ...base, status: "unreachable", error: message, lastSeenAt: previous?.last_seen_at ?? null,
        tackVersion: previous?.tack_version ?? null, protocolVersion: previous?.protocol_version ?? null, hostName: previous?.remote_host_name ?? null, runtimes: null,
      };
    }
  }));
}

export function cachedHostRows(hosts: HostConfig[], agentHost?: string, rows: RemoteHostRow[] = listRemoteHosts()): HostListRow[] {
  const byName = new Map(rows.map(row => [row.name, row]));
  return hosts.map(host => {
    const row = byName.get(host.name);
    return {
      name: host.name, ssh: host.ssh, agentHost: host.name === agentHost,
      status: row && row.status !== "connecting" ? row.status : "unknown",
      tackVersion: row?.tack_version ?? null, protocolVersion: row?.protocol_version ?? null, hostName: row?.remote_host_name ?? null,
      runtimes: null, lastSeenAt: row?.last_seen_at ?? null, error: row?.sync_error ?? null,
    };
  });
}

export function relativeAge(iso: string | null, now = Date.now()): string {
  const then = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(then)) return "never";
  const secs = Math.max(0, Math.floor((now - then) / 1000));
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const STATUS_COLOR: Record<HostListStatus, (text: string) => string> = { ok: pc.green, "version-mismatch": pc.yellow, unreachable: pc.red, unknown: pc.dim };
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

export function formatHostTable(rows: HostListRow[], now = Date.now()): string {
  const header = ["NAME", "SSH", "STATUS", "TACK", "PROTOCOL", "RUNTIMES", "LAST SEEN", "DETAIL"];
  const body = rows.map(row => [
    row.agentHost ? `${row.name} (agent host)` : row.name,
    row.ssh,
    STATUS_COLOR[row.status](row.status),
    row.tackVersion ?? "-",
    row.protocolVersion === null ? "-" : String(row.protocolVersion),
    row.runtimes === null ? "-" : row.runtimes.join(", ") || "none",
    relativeAge(row.lastSeenAt, now),
    row.error ?? "",
  ]);
  const widths = header.map((title, i) => Math.max(title.length, ...body.map(line => stripAnsi(line[i]!).length)));
  const render = (line: string[], last: number) => line.map((cell, i) => i === last ? cell : cell + " ".repeat(widths[i]! - stripAnsi(cell).length)).join("  ").trimEnd();
  return [pc.bold(render(header, header.length - 1)), ...body.map(line => render(line, header.length - 1))].join("\n");
}

export function hostListExitCode(rows: HostListRow[]): number {
  return rows.every(row => row.status === "ok") ? 0 : 1;
}
