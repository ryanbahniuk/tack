import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { HostConfig } from "../config/schema";
import { incompatibility, ServerInfoSchema, TACK_VERSION, type RemoteTool, type RemoteWriteTool, type ServerInfo } from "./protocol";

export type TransportFactory = (host: HostConfig) => Transport;

export type HostStatus = "connecting" | "ok" | "version-mismatch" | "unreachable";

export const BACKOFF_BASE_MS = 5_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
const CONNECT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 30_000;

/** BatchMode: a password or host-key prompt would hang the channel and scribble over the dashboard. */
export const SSH_OPTIONS = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];

/** Quotes one word for the remote shell, still letting a leading `~/` mean the remote home. */
export function remoteShellWord(value: string): string {
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  if (value === "~") return `"$HOME"`;
  if (value.startsWith("~/")) return `"$HOME"${quote(value.slice(1))}`;
  return quote(value);
}

export function remoteCommand(host: HostConfig): string {
  const env = host.remoteTackHome ? `env TACK_HOME=${remoteShellWord(host.remoteTackHome)} ` : "";
  return `${env}${remoteShellWord(host.remoteTackBin ?? "tack")} __remote-mcp`;
}

export function sshArgs(host: HostConfig): string[] {
  return [...SSH_OPTIONS, "--", host.ssh, remoteCommand(host)];
}

export const sshTransport: TransportFactory = (host) =>
  new StdioClientTransport({
    command: "ssh",
    args: sshArgs(host),
    // The SDK's default env drops SSH_AUTH_SOCK and whatever a ProxyCommand needs.
    env: { ...process.env } as Record<string, string>,
    stderr: "pipe",
  });

/** The remote answered, but refused one call; the connection is fine. */
export class RemoteToolError extends Error {}

export interface HostClientOptions {
  transport?: TransportFactory;
  now?: () => number;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
}

export class HostClient {
  status: HostStatus = "connecting";
  error: string | null = null;
  info: ServerInfo | null = null;
  failures = 0;
  nextAttemptAt = 0;
  private client: Client | null = null;
  private stderr = "";

  constructor(readonly host: HostConfig, private readonly options: HostClientOptions = {}) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  due(): boolean {
    return this.now() >= this.nextAttemptAt;
  }

  /** True once connected to a compatible server. Never throws; honours the backoff window. */
  async connect(): Promise<boolean> {
    if (this.client) return true;
    if (!this.due()) return false;
    this.stderr = "";
    const client = new Client({ name: "tack", version: TACK_VERSION });
    try {
      const transport = (this.options.transport ?? sshTransport)(this.host);
      if (transport instanceof StdioClientTransport)
        transport.stderr?.on("data", (chunk) => { this.stderr = (this.stderr + String(chunk)).slice(-500); });
      await client.connect(transport, { timeout: this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS });
      const info = ServerInfoSchema.parse(await this.request(client, "get_server_info", {}));
      const mismatch = incompatibility(info);
      this.info = info;
      if (mismatch) {
        await client.close().catch(() => {});
        this.backOff("version-mismatch", mismatch);
        return false;
      }
      this.client = client;
      client.onclose = () => { if (this.client === client) this.client = null; };
      return true;
    } catch (error) {
      await client.close().catch(() => {});
      this.backOff("unreachable", this.describe(error));
      return false;
    }
  }

  async call(tool: RemoteTool | RemoteWriteTool, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.client) throw new Error(`${this.host.name} is not connected`);
    try {
      return await this.request(this.client, tool, args);
    } catch (error) {
      if (tool !== "create_session" || !(error instanceof McpError) || error.code !== ErrorCode.RequestTimeout) throw error;
      return this.request(this.client, tool, args);
    }
  }

  async readResource(uri: string): Promise<unknown> {
    if (!this.client) throw new Error(`${this.host.name} is not connected`);
    return this.client.readResource({ uri }, { timeout: this.options.callTimeoutMs ?? CALL_TIMEOUT_MS });
  }

  private async request(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await client.callTool({ name, arguments: args }, undefined, {
      timeout: this.options.callTimeoutMs ?? CALL_TIMEOUT_MS,
    });
    const text = (result.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? "";
    if (result.isError) throw new RemoteToolError(text || `${name} failed`);
    return JSON.parse(text);
  }

  succeeded(): void {
    this.status = "ok";
    this.error = null;
    this.failures = 0;
    this.nextAttemptAt = 0;
  }

  /** Drops the connection after a failed exchange and schedules the retry. */
  async failed(error: unknown): Promise<void> {
    this.backOff("unreachable", this.describe(error));
    await this.close();
  }

  private backOff(status: HostStatus, error: string): void {
    this.status = status;
    this.error = error;
    this.failures += 1;
    this.nextAttemptAt = this.now() + Math.min(BACKOFF_BASE_MS * 2 ** (this.failures - 1), BACKOFF_MAX_MS);
  }

  private describe(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    const detail = this.stderr.trim().split("\n").pop();
    return (detail ? `${message}: ${detail}` : message).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 500);
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    await client?.close().catch(() => {});
  }
}
