import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { McpServer, McpStdioServer, TackConfig } from "../config/schema";
import { isHttpMcpServer } from "../config/schema";
import { agentExecSshArgs } from "../agent/remote-backend";
import { selfCommand } from "../process/self";
import { TACK_HOME } from "../paths";

export type ResolvedStdioServer = { command: string; args: string[]; env?: Record<string, string>; preamble?: string };

export function stdioHostError(server: { name: string }, host: string, known: boolean): Error {
  return new Error(known
    ? `MCP server "${server.name}" runs on host "${host}" and has no local fallback: its login lives on that box.`
    : `MCP server "${server.name}" names host "${host}", which is not an entry in hosts.`);
}

/**
 * Without `host` the server is returned unchanged. With `host` it becomes an
 * `ssh … __stdio-exec` command, and `{command,args,env}` travels as `preamble`
 * (the first stdin line) so env values never reach any command line.
 */
export function resolveStdioServer(config: Pick<TackConfig, "hosts">, server: McpStdioServer): ResolvedStdioServer {
  if (!server.host) return { command: server.command, args: server.args, ...(server.env ? { env: server.env } : {}) };
  const host = config.hosts?.find(h => h.name === server.host);
  if (!host) throw stdioHostError(server, server.host, false);
  return {
    command: "ssh",
    args: agentExecSshArgs(host, "__stdio-exec"),
    preamble: JSON.stringify({ command: server.command, args: server.args, env: server.env ?? {} }),
  };
}

export type StdioForwardSpec = { host: string; server: string; command: string; args: string[]; preamble: string };

const STALE_SPEC_MS = 7 * 24 * 3600_000;

function sweepStaleSpecs(dir: string, keep: string, now = Date.now()): void {
  try {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (!name.endsWith(".json") || path === keep) continue;
      try { if (now - statSync(path).mtimeMs > STALE_SPEC_MS) unlinkSync(path); } catch { /* best effort */ }
    }
  } catch { /* best effort */ }
}

export function stdioForwardDir(home = TACK_HOME): string {
  return join(home, "run", "stdio");
}

/**
 * Callers that hand a stdio server to an MCP client that can't write a preamble
 * (runtime CLI configs, the MCP SDK's StdioClientTransport) get `tack __stdio-forward <file>`
 * instead. The spec file is 0600 in a 0700 dir and named by content hash; it is kept
 * (not deleted on read) because a runtime may respawn the server. Only the file path
 * is ever on a command line.
 */
export function mountStdioServer(config: Pick<TackConfig, "hosts">, server: McpStdioServer, home?: string): McpStdioServer;
export function mountStdioServer(config: Pick<TackConfig, "hosts">, server: McpServer, home?: string): McpServer;
export function mountStdioServer(config: Pick<TackConfig, "hosts">, server: McpServer, home?: string): McpServer {
  if (isHttpMcpServer(server) || !server.host) return server;
  const resolved = resolveStdioServer(config, server);
  const spec: StdioForwardSpec = { host: server.host, server: server.name, command: resolved.command, args: resolved.args, preamble: resolved.preamble! };
  const body = JSON.stringify(spec);
  const dir = stdioForwardDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, `${createHash("sha256").update(body).digest("hex").slice(0, 24)}.json`);
  writeFileSync(file, body, { mode: 0o600 });
  chmodSync(file, 0o600);
  sweepStaleSpecs(dir, file);
  const self = selfCommand(["__stdio-forward", file]);
  return { name: server.name, command: self.command, args: self.args, ...(server.toolTimeoutSec ? { toolTimeoutSec: server.toolTimeoutSec } : {}) };
}

export function mountStdioServers(config: Pick<TackConfig, "hosts">, servers: McpServer[], home?: string): McpServer[] {
  return servers.map(server => mountStdioServer(config, server, home));
}
