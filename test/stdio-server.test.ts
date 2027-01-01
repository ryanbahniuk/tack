import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { loadConfig } from "../src/config/load";
import { McpServerSchema, type HostConfig, type McpStdioServer, type TackConfig } from "../src/config/schema";
import { resolveStdioServer, mountStdioServer } from "../src/remote/stdio-server";
import { runStdioForward, serveStdioExec } from "../src/remote/stdio-exec";
import { fetchJiraIssueDetail } from "../src/projects/jira";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-stdio-"))); dirs.push(dir); return dir; };

const box: HostConfig = { name: "box", ssh: "devbox", remoteTackBin: "/opt/tack", remoteTackHome: "/srv/tack" } as HostConfig;
const secretServer: McpStdioServer = { name: "atl", command: "uvx", args: ["mcp-atlassian", "--flag"], env: { JIRA_TOKEN: "s3cr3t-token" }, host: "box" };

function configFile(extra: string): string {
  const path = join(tmp(), "config.ts");
  writeFileSync(path, `export default {
  models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }],
  roles: { supervisor: "a", summary: "a" },
  personas: [{ name: "builder", description: "Build", model: "a", runtime: "claude", permissions: {} }, { name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } }],
  ${extra}
};
`);
  return path;
}

describe("stdio MCP server host config", () => {
  test("host is accepted on stdio servers and rejected on http servers", () => {
    expect(McpServerSchema.parse({ name: "a", command: "x", host: "box" })).toMatchObject({ host: "box" });
    expect(() => McpServerSchema.parse({ name: "a", url: "https://x/mcp", host: "box" })).toThrow("host");
  });
  test("a host that is not an entry in hosts is rejected at load", async () => {
    const bad = configFile(`hosts: [{ name: "box", ssh: "devbox" }], connections: [{ name: "c", kind: "mcp", mcpServers: [{ name: "s", command: "x", host: "ghost" }] }],`);
    await expect(loadConfig(bad)).rejects.toThrow('host "ghost"');
    const good = configFile(`hosts: [{ name: "box", ssh: "devbox" }], connections: [{ name: "c", kind: "mcp", mcpServers: [{ name: "s", command: "~/bin/x", host: "box" }] }],`);
    const loaded = await loadConfig(good);
    expect(loaded.connections?.[0]?.mcpServers?.[0]).toMatchObject({ command: "~/bin/x", host: "box" });
  });
});

describe("resolveStdioServer", () => {
  test("a server without host is returned unchanged", () => {
    const plain: McpStdioServer = { name: "s", command: "uvx", args: ["a"], env: { K: "v" } };
    expect(resolveStdioServer({ hosts: [box] }, plain)).toEqual({ command: "uvx", args: ["a"], env: { K: "v" } });
    expect(mountStdioServer({ hosts: [box] }, plain)).toBe(plain);
  });
  test("a host server becomes ssh __stdio-exec with command, args and env only in the preamble", () => {
    const resolved = resolveStdioServer({ hosts: [box] }, secretServer);
    expect(resolved.command).toBe("ssh");
    expect(resolved.args).toContain("devbox");
    expect(resolved.args.join(" ")).toContain("/opt/tack");
    expect(resolved.args.join(" ")).toContain("/srv/tack");
    expect(resolved.args[resolved.args.length - 1]).toContain("__stdio-exec");
    expect(resolved.env).toBeUndefined();
    expect(JSON.stringify(resolved.args)).not.toContain("s3cr3t-token");
    expect(JSON.parse(resolved.preamble!)).toEqual({ command: "uvx", args: ["mcp-atlassian", "--flag"], env: { JIRA_TOKEN: "s3cr3t-token" } });
  });
  test("an unknown host fails with a message naming it and never falls back to local", () => {
    expect(() => resolveStdioServer({ hosts: [] }, secretServer)).toThrow('host "box"');
  });
  test("mounting a host server puts only a 0600 spec file path on the command line", () => {
    const home = tmp();
    const mounted = mountStdioServer({ hosts: [box] }, secretServer, home) as McpStdioServer;
    expect(mounted.args).toContain("__stdio-forward");
    expect(mounted.env).toBeUndefined();
    expect(JSON.stringify(mounted)).not.toContain("s3cr3t-token");
    const file = mounted.args[mounted.args.length - 1]!;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8")).preamble).toContain("s3cr3t-token");
  });
});

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  return child;
}
const collect = (stream: PassThrough) => { const chunks: Buffer[] = []; stream.on("data", c => chunks.push(c)); return () => Buffer.concat(chunks); };

describe("__stdio-exec", () => {
  test("spawns the preamble command as argv with env merged over the box env and pipes bytes both ways", async () => {
    const io = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const child = fakeChild();
    const toChild = collect(child.stdin), toClient = collect(io.stdout), toErr = collect(io.stderr);
    let seen: { command: string; args: string[]; env: NodeJS.ProcessEnv } | undefined;
    const done = serveStdioExec(io, { env: { BOX: "1", OVERRIDE: "box" }, spawn: ((command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => { seen = { command, args, env: options.env }; return child; }) as never });
    io.stdin.write(`${JSON.stringify({ command: "uvx", args: ["a b", "$(x)"], env: { OVERRIDE: "laptop", TOKEN: "t" } })}\n{"jsonrpc"`);
    await Bun.sleep(10);
    io.stdin.write(':"2.0"}\n');
    child.stdout.write(Buffer.from([0, 255, 1]));
    child.stderr.write("log\n");
    await Bun.sleep(10);
    child.stdout.end(); child.emit("close", 7, null);
    expect(await done).toBe(7);
    expect(seen).toEqual({ command: "uvx", args: ["a b", "$(x)"], env: { BOX: "1", OVERRIDE: "laptop", TOKEN: "t" } });
    expect(toChild().toString()).toBe('{"jsonrpc":"2.0"}\n');
    expect([...toClient()]).toEqual([0, 255, 1]);
    expect(toErr().toString()).toBe("log\n");
  });
  test("a missing or invalid preamble exits 2 without spawning", async () => {
    const io = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const err = collect(io.stderr);
    let spawned = false;
    const done = serveStdioExec(io, { spawn: (() => { spawned = true; return fakeChild(); }) as never });
    io.stdin.end("not json\n");
    expect(await done).toBe(2);
    expect(err().toString()).toContain("invalid preamble");
    expect(spawned).toBe(false);
  });
});

describe("__stdio-forward", () => {
  test("writes the preamble line to ssh first, then pipes stdio through", async () => {
    const home = tmp();
    const mounted = mountStdioServer({ hosts: [box] }, secretServer, home) as McpStdioServer;
    const spec = mounted.args[mounted.args.length - 1]!;
    const io = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const child = fakeChild();
    const toSsh = collect(child.stdin), toClient = collect(io.stdout);
    let seen: { command: string; args: string[] } | undefined;
    const done = runStdioForward(spec, io, { spawn: ((command: string, args: string[]) => { seen = { command, args }; return child; }) as never });
    io.stdin.write('{"id":1}\n');
    child.stdout.write("reply\n");
    await Bun.sleep(10);
    child.emit("close", 0, null);
    expect(await done).toBe(0);
    expect(seen?.command).toBe("ssh");
    expect(JSON.stringify(seen)).not.toContain("s3cr3t-token");
    const lines = toSsh().toString().split("\n");
    expect(JSON.parse(lines[0]!)).toEqual({ command: "uvx", args: ["mcp-atlassian", "--flag"], env: { JIRA_TOKEN: "s3cr3t-token" } });
    expect(lines[1]).toBe('{"id":1}');
    expect(toClient().toString()).toBe("reply\n");
  });
  test("a failing ssh names the host and says there is no local fallback", async () => {
    const mounted = mountStdioServer({ hosts: [box] }, secretServer, tmp()) as McpStdioServer;
    const io = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const err = collect(io.stderr);
    const child = fakeChild();
    const done = runStdioForward(mounted.args[mounted.args.length - 1]!, io, { spawn: (() => child) as never });
    child.emit("close", 255, null);
    expect(await done).toBe(255);
    expect(err().toString()).toContain('host "box"');
    expect(err().toString()).toContain("no local fallback");
  });
});

describe("jira getConn", () => {
  test("goes through the stdio helper, so a host server naming an unknown host fails clearly instead of running locally", async () => {
    const config = { hosts: [], jira: { connection: "atl", siteUrl: "https://j.example" }, connections: [{ name: "atl", kind: "mcp", mcpServers: [{ name: "atl", command: "uvx", args: [], host: "ghost" }] }] } as unknown as TackConfig;
    await expect(fetchJiraIssueDetail(config, "ABC-1")).rejects.toThrow('host "ghost"');
  });
});

describe("spec file sweep", () => {
  test("mounting deletes spec files older than 7 days but keeps fresh ones and the one being written", () => {
    const home = tmp();
    const first = mountStdioServer({ hosts: [box] }, secretServer, home) as McpStdioServer;
    const dir = join(home, "run", "stdio");
    const oldFile = join(dir, "old.json"), freshFile = join(dir, "fresh.json"), other = join(dir, "notes.txt");
    for (const f of [oldFile, freshFile, other]) writeFileSync(f, "{}");
    const longAgo = new Date(Date.now() - 8 * 24 * 3600_000);
    utimesSync(oldFile, longAgo, longAgo); utimesSync(other, longAgo, longAgo);
    const current = first.args[first.args.length - 1]!;
    utimesSync(current, longAgo, longAgo);
    mountStdioServer({ hosts: [box] }, secretServer, home);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(freshFile)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(current)).toBe(true);
  });
});
