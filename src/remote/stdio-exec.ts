import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { StdioForwardSpec } from "./stdio-server";

const Preamble = z.object({ command: z.string().min(1), args: z.array(z.string()), env: z.record(z.string(), z.string()).default({}) });

type Spawn = typeof nodeSpawn;
export interface StdioStreams { stdin: Readable; stdout: Writable; stderr: Writable }

function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
  return code ?? (signal ? 128 : 1);
}

/** Reads stdin up to the first newline without destroying the stream; returns that line and whatever followed it. */
function firstLine(stdin: Readable): Promise<{ line: string; rest: Buffer } | null> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    const cleanup = () => { stdin.off("data", onData); stdin.off("end", onEnd); stdin.off("error", onError); stdin.pause(); };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const at = buf.indexOf(0x0a);
      if (at < 0) {
        parts.push(buf); size += buf.length;
        if (size > 16 * 1024 * 1024) { cleanup(); reject(new Error("stdio preamble too large")); }
        return;
      }
      parts.push(buf.subarray(0, at));
      cleanup();
      resolve({ line: Buffer.concat(parts).toString("utf8"), rest: buf.subarray(at + 1) });
    };
    const onEnd = () => { cleanup(); resolve(null); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    stdin.on("data", onData); stdin.on("end", onEnd); stdin.on("error", onError);
  });
}

/** Box side of a host-bound stdio MCP server: the first stdin line carries `{command,args,env}`, the rest is piped through byte-for-byte. */
export async function serveStdioExec(io: StdioStreams, options: { spawn?: Spawn; env?: NodeJS.ProcessEnv } = {}): Promise<number> {
  let first: { line: string; rest: Buffer } | null;
  try { first = await firstLine(io.stdin); } catch (error) { io.stderr.write(`tack __stdio-exec: ${(error as Error).message}\n`); return 2; }
  if (!first) { io.stderr.write("tack __stdio-exec: no preamble on stdin\n"); return 2; }
  let spec: z.infer<typeof Preamble>;
  try { spec = Preamble.parse(JSON.parse(first.line)); } catch (error) { io.stderr.write(`tack __stdio-exec: invalid preamble: ${error instanceof Error ? error.message : String(error)}\n`); return 2; }
  const child = (options.spawn ?? nodeSpawn)(spec.command, spec.args, { stdio: ["pipe", "pipe", "pipe"], env: { ...(options.env ?? process.env), ...spec.env } });
  return await pipeChild(child, io, first.rest);
}

function pipeChild(child: ReturnType<Spawn>, io: StdioStreams, pending: Buffer): Promise<number> {
  return new Promise<number>(resolve => {
    let settled = false;
    const done = (code: number) => { if (!settled) { settled = true; resolve(code); } };
    child.stdout!.pipe(io.stdout, { end: false });
    child.stderr!.pipe(io.stderr, { end: false });
    child.stdin!.on("error", () => {});
    if (pending.length) child.stdin!.write(pending);
    io.stdin.pipe(child.stdin!);
    child.on("error", error => { io.stderr.write(`tack __stdio-exec: ${error.message}\n`); done(127); });
    child.on("close", (code, signal) => { io.stdin.unpipe(child.stdin!); done(exitCode(code, signal)); });
  });
}

/**
 * Laptop side: spawned by an MCP client as the "server". Starts ssh, writes the preamble
 * as the first stdin line, then pipes stdio through. Failures name the host; there is no local fallback.
 */
export async function runStdioForward(specPath: string, io: StdioStreams, options: { spawn?: Spawn } = {}): Promise<number> {
  let spec: StdioForwardSpec;
  try { spec = JSON.parse(readFileSync(specPath, "utf8")) as StdioForwardSpec; }
  catch (error) { io.stderr.write(`tack __stdio-forward: cannot read ${specPath}: ${(error as Error).message}\n`); return 2; }
  const child = (options.spawn ?? nodeSpawn)(spec.command, spec.args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });
  child.stdin!.on("error", () => {});
  child.stdin!.write(`${spec.preamble}\n`);
  const code = await pipeChild(child, io, Buffer.alloc(0));
  if (code !== 0) io.stderr.write(`tack: MCP server "${spec.server}" on host "${spec.host}" exited with code ${code}; it has no local fallback (its login lives on that box).\n`);
  return code;
}

function exitAfterFlush(code: number): void {
  process.exitCode = code;
  process.stdout.write("", () => process.exit(code));
}

export async function runStdioExec(): Promise<void> {
  exitAfterFlush(await serveStdioExec({ stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }));
}

export async function runStdioForwardCli(specPath: string): Promise<void> {
  exitAfterFlush(await runStdioForward(specPath, { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }));
}
