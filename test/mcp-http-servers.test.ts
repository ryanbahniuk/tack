import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/load";
import { redactConfig } from "../src/config/mutate";
import { McpServerSchema, type McpServer } from "../src/config/schema";
import { ClaudeRuntime, mcpConfig, supervisorAllowRules } from "../src/runtimes/claude";
import { CodexRuntime } from "../src/runtimes/codex";
import type { RunOptions } from "../src/runtimes/types";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function configFile(extra: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-mcp-http-")));
  dirs.push(dir);
  const path = join(dir, "config.ts");
  writeFileSync(path, `export default {
  models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }],
  roles: { supervisor: "a", summary: "a" },
  personas: [{ name: "builder", description: "Build", model: "a", runtime: "claude", permissions: {} }, { name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } }],
  ${extra}
};
`);
  return path;
}

const GLEAN_URL = "https://chime-prod-be.glean.com/mcp/default";
const model = { key: "a", provider: "p", name: "A", version: "1", runtime: "claude" as const, id: "a" };
const base: RunOptions = { bin: "x", cwd: "/w", prompt: "Go", model, logPath: "/tmp/log" };
const argv = (runtime: object, opts: RunOptions) => (runtime as { buildCmd(o: RunOptions): string[] }).buildCmd(opts);

const SERVERS: McpServer[] = [
  { name: "tack-supervisor", command: "tack", args: ["__supervisor-mcp"] },
  { name: "glean", url: GLEAN_URL },
  { name: "static", url: "http://localhost:9000/mcp", headers: { "X-Team": "eng" } },
];

describe("McpServerSchema", () => {
  test("a stdio entry parses exactly as before, with args defaulting to []", () => {
    expect(McpServerSchema.parse({ name: "Atlassian", command: "uvx" })).toEqual({ name: "Atlassian", command: "uvx", args: [] });
    expect(McpServerSchema.parse({ name: "a", command: "uvx", args: ["x"], env: { K: "v" } }))
      .toEqual({ name: "a", command: "uvx", args: ["x"], env: { K: "v" } });
  });

  test("an http entry parses with or without headers", () => {
    expect(McpServerSchema.parse({ name: "glean", url: GLEAN_URL })).toEqual({ name: "glean", url: GLEAN_URL });
    expect(McpServerSchema.parse({ name: "s", url: "http://localhost/mcp", headers: { A: "b" } }))
      .toEqual({ name: "s", url: "http://localhost/mcp", headers: { A: "b" } });
  });

  test("an entry with both command and url is rejected", () => {
    const r = McpServerSchema.safeParse({ name: "x", command: "uvx", url: GLEAN_URL });
    expect(r.success).toBe(false);
    expect(r.error!.message).toContain("both command and url");
  });

  test("an entry with neither command nor url is rejected", () => {
    const r = McpServerSchema.safeParse({ name: "x" });
    expect(r.success).toBe(false);
    expect(r.error!.message).toContain("needs either command (stdio) or url (HTTP)");
  });

  test("a non-http(s) or malformed url is rejected", () => {
    for (const url of ["ftp://example.com/mcp", "file:///tmp/mcp", "not a url"]) {
      const r = McpServerSchema.safeParse({ name: "x", url });
      expect(r.success).toBe(false);
      expect(r.error!.message).toContain("must be an http(s) URL");
    }
  });

  test("stdio-only fields on an http entry, and headers on a stdio entry, are rejected", () => {
    expect(McpServerSchema.safeParse({ name: "x", url: GLEAN_URL, env: { K: "v" } }).success).toBe(false);
    expect(McpServerSchema.safeParse({ name: "x", url: GLEAN_URL, args: [] }).success).toBe(false);
    expect(McpServerSchema.safeParse({ name: "x", command: "uvx", headers: { A: "b" } }).success).toBe(false);
  });
});

describe("claude --mcp-config for mixed stdio and http servers", () => {
  test("http servers emit {type:'http',url} plus headers only when set; stdio is unchanged", () => {
    expect(mcpConfig({ ...base, mcpServers: SERVERS })).toEqual({
      "tack-supervisor": { command: "tack", args: ["__supervisor-mcp"] },
      glean: { type: "http", url: GLEAN_URL },
      static: { type: "http", url: "http://localhost:9000/mcp", headers: { "X-Team": "eng" } },
    });
  });

  test("headless runs pass the same JSON via --mcp-config under --strict-mcp-config", () => {
    const cmd = argv(new ClaudeRuntime(), { ...base, mcpServers: SERVERS });
    expect(JSON.parse(cmd[cmd.indexOf("--mcp-config") + 1]!).mcpServers.glean).toEqual({ type: "http", url: GLEAN_URL });
    expect(cmd).toContain("--strict-mcp-config");
  });

  test("tool allowlists bound inline servers with or without inherited MCP", () => {
    for (const inheritUserMcp of [false, true]) {
      const opts: RunOptions = { ...base, readOnly: true, mcpServers: SERVERS, inheritUserMcp, allowTools: ["Read", "mcp__glean__search"] };
      const cmd = argv(new ClaudeRuntime(), opts);
      expect(cmd.includes("--strict-mcp-config")).toBe(!inheritUserMcp);
      expect(cmd.filter((_, i) => cmd[i - 1] === "--allowedTools")).toEqual(["Read", "mcp__glean__search"]);
      expect(supervisorAllowRules(opts)).toEqual([]);
    }
  });

  test("the read-only supervisor auto-allows http servers through the hook, settings rules and --allowedTools", () => {
    const opts: RunOptions = { ...base, readOnly: true, mcpServers: SERVERS, approvalTools: ["mcp__tack-supervisor__open_pr"] };
    expect(supervisorAllowRules(opts)).toEqual(["mcp__tack-supervisor", "mcp__glean", "mcp__static"]);

    const { args } = new ClaudeRuntime().interactiveCommand({ ...opts, prompt: "" });
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    expect(settings.permissions.allow).toEqual(expect.arrayContaining(["mcp__glean", "mcp__static"]));
    expect(settings.permissions.ask).toEqual(["mcp__tack-supervisor__open_pr"]);
    expect(args.filter((_, i) => args[i - 1] === "--allowedTools")).toEqual(["mcp__tack-supervisor", "mcp__glean", "mcp__static"]);

    const allowMatchers = (settings.hooks.PreToolUse as Array<{ matcher: string; hooks: Array<{ command: string }> }>)
      .filter((e) => e.hooks.some((h) => h.command.includes('"permissionDecision":"allow"')))
      .map((e) => new RegExp(e.matcher));
    expect(allowMatchers.some((re) => re.test("mcp__glean__search"))).toBe(true);
    expect(allowMatchers.some((re) => re.test("mcp__tack-supervisor__open_pr"))).toBe(false);
  });
});

describe("codex -c flags for http servers", () => {
  const codex = { ...base, model: { ...model, runtime: "codex" as const, id: "gpt" } };

  test("an http server without headers sets only its url", () => {
    const cmd = argv(new CodexRuntime(), { ...codex, mcpServers: [{ name: "glean", url: GLEAN_URL }] });
    const flags = cmd.filter((a) => a.startsWith("mcp_servers."));
    expect(flags).toEqual([`mcp_servers.glean.url="${GLEAN_URL}"`]);
  });

  test("each header becomes an http_headers entry, quoting keys that aren't bare TOML keys", () => {
    const cmd = argv(new CodexRuntime(), {
      ...codex,
      mcpServers: [{ name: "s", url: "http://localhost/mcp", headers: { "X-Team": "eng", "a.b": "c" } }],
    });
    expect(cmd.filter((a) => a.startsWith("mcp_servers."))).toEqual([
      'mcp_servers.s.url="http://localhost/mcp"',
      'mcp_servers.s.http_headers.X-Team="eng"',
      'mcp_servers.s.http_headers."a.b"="c"',
    ]);
  });

  test("stdio servers keep their command/args/env flags", () => {
    const cmd = argv(new CodexRuntime(), { ...codex, mcpServers: [{ name: "t", command: "tack", args: ["x"], env: { K: "v" } }] });
    expect(cmd.filter((a) => a.startsWith("mcp_servers.") && !a.startsWith("mcp_servers.t.env_vars="))).toEqual([
      'mcp_servers.t.command="tack"',
      'mcp_servers.t.args=["x"]',
      'mcp_servers.t.env.K="v"',
    ]);
  });
});

describe("codex env forwarding to stdio servers", () => {
  const model_ = { ...model, runtime: "codex" as const, id: "gpt" };
  const server: McpServer = { name: "t", command: "tack", args: [], env: { TACK_TEST_EXPLICIT: "set" } };
  const opts: RunOptions = {
    ...base,
    model: model_,
    env: { TACK_TEST_RUN_TOKEN: "run-s3cret", TACK_TEST_EXPLICIT: "explicit-s3cret" },
    mcpServers: [server, { name: "glean", url: GLEAN_URL }],
  };
  const forwarded = (args: string[]): string[] => {
    const flags = args.filter((a) => a.includes(".env_vars="));
    expect(flags).toHaveLength(1);
    expect(flags[0]).toStartWith("mcp_servers.t.env_vars=");
    return JSON.parse(flags[0]!.slice(flags[0]!.indexOf("=") + 1));
  };
  const withParentVar = <T>(fn: () => T): T => {
    process.env.TACK_TEST_PARENT_TOKEN = "parent-s3cret";
    try {
      return fn();
    } finally {
      delete process.env.TACK_TEST_PARENT_TOKEN;
    }
  };
  const commands = {
    run: (o: RunOptions) => argv(new CodexRuntime(), o),
    interactive: (o: RunOptions) => new CodexRuntime().interactiveCommand(o).args,
  };

  for (const [mode, command] of Object.entries(commands)) {
    test(`${mode} forwards parent and run variable names, never values`, () => {
      const args = withParentVar(() => command(opts));
      const names = forwarded(args);
      expect(names).toContain("TACK_TEST_PARENT_TOKEN");
      expect(names).toContain("TACK_TEST_RUN_TOKEN");
      expect(names).not.toContain("TACK_TEST_EXPLICIT");
      expect(args.join(" ")).not.toContain("s3cret");
    });
  }

  test("gateway models also forward the pre-gateway snapshot", () => {
    const launcher = { bin: "ori", args: ["launch", "codex"] };
    const args = argv(new CodexRuntime(), { ...opts, model: { ...model_, launcher } });
    expect(forwarded(args)).toContain("TACK_PRE_GATEWAY_ENV");
    expect(args.join(" ")).not.toContain("s3cret");
  });
});

describe("loadConfig with http servers", () => {
  test("jira.connection requires one inline stdio server", async () => {
    const bad = configFile(`connections: [{ name: "atl", kind: "mcp", mcpServers: [{ name: "atl", url: "https://mcp.example/mcp" }] }], jira: { connection: "atl", siteUrl: "https://jira.example" },`);
    await expect(loadConfig(bad)).rejects.toThrow("jira.connection");
    const good = configFile(`connections: [{ name: "atl", kind: "mcp", mcpServers: [{ name: "atl", command: "uvx" }] }], jira: { connection: "atl", siteUrl: "https://jira.example" },`);
    expect((await loadConfig(good)).jira?.connection).toBe("atl");
  });
  test("rejects duplicate mounted server names and inherited mounts", async () => {
    const duplicate = configFile(`connections: [{ name: "one", kind: "mcp", mcpServers: [{ name: "same", command: "a" }] }, { name: "two", kind: "mcp", mcpServers: [{ name: "same", command: "b" }] }],`);
    await expect(loadConfig(duplicate)).rejects.toThrow("Duplicate mounted MCP server");
    const inherited = configFile(`connections: [{ name: "one", kind: "mcp", mcpServers: [{ name: "existing" }] }],`);
    await expect(loadConfig(inherited)).rejects.toThrow("requires inline servers");
  });
  test("expands stdio commands and mounts tool-free connections only", async () => {
    const path = configFile(`connections: [{ name: "both", kind: "mcp", mcpServers: [{ name: "local", command: "~/bin/mcp" }, { name: "glean", url: "${GLEAN_URL}" }] }, { name: "wiki", kind: "confluence", mcpServers: [{ name: "hidden", command: "echo" }] }],`);
    const { mountedConnectionServers } = await import("../src/config/load");
    expect(mountedConnectionServers(await loadConfig(path))).toEqual([{ name: "local", command: join(homedir(), "bin/mcp"), args: [] }, { name: "glean", url: GLEAN_URL }]);
  });
});

test("read_config redaction covers http headers as well as stdio env", () => {
  const view = redactConfig({ connections: [{ name: "x", kind: "mcp", mcpServers: [
    { name: "s", url: "https://x/mcp", headers: { Authorization: "Bearer t0ken", "X-Team": "eng" } },
    { name: "a", command: "uvx", env: { TOKEN: "s3cret" } },
  ] }] });
  expect(JSON.stringify(view)).not.toContain("t0ken");
  expect(view.connections).toEqual([{ name: "x", kind: "mcp", mcpServers: [
    { name: "s", url: "https://x/mcp", headers: { Authorization: "<redacted>", "X-Team": "<redacted>" } },
    { name: "a", command: "uvx", env: { TOKEN: "<redacted>" } },
  ] }]);
});
