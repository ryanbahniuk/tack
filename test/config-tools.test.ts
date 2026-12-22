import { afterEach, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DEFAULT_UNSANDBOXED_COMMANDS } from "../src/config/schema";
import { loadConfig } from "../src/config/load";
import { STARTER_CONFIG } from "../src/config/starter";
import { createConfigReloader } from "../src/mcp/supervisor-server";
import { configUpdateForm, readConfigView, requestConfigUpdate } from "../src/mcp/config-tools";

const dirs: string[] = [];
function configFile(src = STARTER_CONFIG): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-config-tools-")));
  dirs.push(dir);
  const path = join(dir, "config.ts");
  writeFileSync(path, src);
  return path;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function client(result: unknown, capable = true) {
  const elicitInput = mock(async () => {
    if (result instanceof Error) throw result;
    return result;
  });
  return {
    elicitInput,
    getClientCapabilities: () => (capable ? { elicitation: {} } : {}),
  } as unknown as Pick<McpServer["server"], "getClientCapabilities" | "elicitInput"> & { elicitInput: typeof elicitInput };
}
const change = [{ op: "set" as const, path: ["models", "gpt-6.1-sol", "effort"], value: "high" }];

test("read_config redacts MCP server env and reports effective values without a denylist", async () => {
  const path = configFile(STARTER_CONFIG.replace(
    "supervisorMcpServers: [",
    'supervisorMcpServers: [\n    { name: "Atlassian", command: "uvx", env: { TOKEN: "s3cret", SITE: "x" } },',
  ));
  const view = await readConfigView(path);
  expect(JSON.stringify(view)).not.toContain("s3cret");
  expect((view.authored.supervisorMcpServers as { env: unknown }[])[0]!.env).toEqual({ TOKEN: "<redacted>", SITE: "<redacted>" });
  expect(view.effective).toMatchObject({ draftPrs: true, roles: { agent: ["gpt-6.1-sol"] }, prWatch: { autoReady: true } });
  expect(view.note).toContain("This session can't change the Tack config");
  expect((await readConfigView(path, { canWrite: true })).note).toContain("update_config");
  expect(view).not.toHaveProperty("denylisted");
  // Authored, not parsed: defaults the user never wrote aren't reported as authored.
  expect(view.authored.prWatch).toEqual({});
});

test("read_config reports the resolved agentSandbox, redundant entries and Claude Code read denies, per project only where set", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tack-config-tools-policy-")));
  dirs.push(root);
  mkdirSync(join(root, "managed"), { recursive: true });
  writeFileSync(join(root, "managed", "managed-settings.json"), JSON.stringify({
    env: { API_KEY: "managed-s3cret" },
    permissions: { deny: ["Read(//**/*.pem)", "Bash(rm:*)"] },
  }));
  const path = configFile(`export default {
  models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }],
  roles: { supervisor: "a", agent: "a", summary: "a" },
  agentSandbox: {
    allowedDomains: ["rubygems.org"],
    readPaths: ["/h/.rbenv/versions/3.4.10/lib/ruby/3.4.0/rubygems/ssl_certs", "/h/.config/gcloud"],
    writePaths: ["/h/.rbenv", "/h/.bundle"],
  },
  projects: [
    { name: "plain", path: "/p", description: "P." },
    { name: "ruby", path: "/r", description: "R.", agentSandbox: { readPaths: ["/h/.config/gcloud/creds"], writePaths: ["/h/.gem"] } },
  ],
};
`);
  const view = await readConfigView(path, { env: { SSL_CERT_FILE: "/cert/ca.pem" }, claudePolicy: { managedDir: join(root, "managed"), home: join(root, "home") } });
  const sandbox = (view.effective as { agentSandbox: Record<string, unknown> }).agentSandbox;
  expect(sandbox).toEqual({
    unsandboxedCommands: DEFAULT_UNSANDBOXED_COMMANDS,
    pathUnreadable: [],
    tlsTrustBlocked: [{ envVar: "SSL_CERT_FILE", path: "/cert/ca.pem", pattern: "/**/*.pem", source: join(root, "managed", "managed-settings.json") }],
    readable: ["/h/.config/gcloud", "/h/.rbenv", "/h/.bundle"],
    writable: ["/h/.rbenv", "/h/.bundle"],
    allowedDomains: ["rubygems.org"],
    redundant: [{ entry: "/h/.rbenv/versions/3.4.10/lib/ruby/3.4.0/rubygems/ssl_certs", coveredBy: "/h/.rbenv" }],
    claudeReadDenies: [{ pattern: "/**/*.pem", source: join(root, "managed", "managed-settings.json") }],
    projects: {
      ruby: {
        unsandboxedCommands: DEFAULT_UNSANDBOXED_COMMANDS,
        pathUnreadable: [],
        readable: ["/h/.config/gcloud", "/h/.rbenv", "/h/.bundle", "/h/.gem"],
        writable: ["/h/.rbenv", "/h/.bundle", "/h/.gem"],
        allowedDomains: ["rubygems.org"],
        redundant: [
          { entry: "/h/.rbenv/versions/3.4.10/lib/ruby/3.4.0/rubygems/ssl_certs", coveredBy: "/h/.rbenv" },
          { entry: "/h/.config/gcloud/creds", coveredBy: "/h/.config/gcloud" },
        ],
      },
    },
  });
  expect(JSON.stringify(view)).not.toContain("managed-s3cret");
});

test("read_config keeps its load error and reports no agentSandbox when the config doesn't load", async () => {
  const view = await readConfigView(configFile("export default { models: 42 };\n"));
  expect(view.effective).toEqual({ error: expect.stringContaining("The config doesn't load") });
});

test("update_config writes only on accept, after showing the diff", async () => {
  const path = configFile();
  const c = client({ action: "accept", content: { confirm: true } });
  const result = await requestConfigUpdate(c, change, "Human asked for more effort", path);
  expect(result).toMatchObject({ written: true, changedPaths: ['models["gpt-6.1-sol"].effort'] });
  expect(result.note).toContain("tack session restart");
  expect(result.note).toContain("next time it is opened with `tack ops` or dashboard `O`");
  expect(result.note).toContain("`tack ops --restart` forces a reload now");
  const [[request]] = c.elicitInput.mock.calls as unknown as [[ReturnType<typeof configUpdateForm>]];
  const body = request.requestedSchema.properties.confirm.description;
  expect(body).toContain("Reason: Human asked for more effort");
  expect(body).toContain('- models["gpt-6.1-sol"].effort');
  expect(body).toContain('+      effort: "high"');
  expect(request.message).not.toContain("\n");
  expect(request.message).not.toContain('effort: "high"');
  const config = await loadConfig(path);
  expect(config.models.find((m) => m.key === "gpt-6.1-sol")!.effort).toBe("high");
});

test("update_config writes a Google Doc folder while preserving the README publisher", async () => {
  const path = configFile(STARTER_CONFIG.replace("  // readme: {\n  //   publisher: \"confluence\",", "  readme: {\n    publisher: \"confluence\",\n  },\n  // readme: {\n  //   publisher: \"confluence\","));
  const c = client({ action: "accept", content: { confirm: true } });
  const result = await requestConfigUpdate(c, [{ op: "set", path: ["readme", "googleDoc"], value: { folderId: "abc" } }], "Set the Google Doc folder", path);
  expect(result.written).toBe(true);
  const config = await loadConfig(path);
  expect(config.readme.googleDoc.folderId).toBe("abc");
  expect(config.readme.publisher).toBe("confluence");
});

for (const [label, c] of [
  ["decline", client({ action: "decline" })],
  ["cancel", client({ action: "cancel" })],
  ["accept with confirm unticked", client({ action: "accept", content: { confirm: false } })],
  ["no elicitation capability", client({ action: "accept", content: { confirm: true } }, false)],
  ["elicitation error", client(new Error("timed out"))],
] as const) {
  test(`update_config writes nothing on ${label}`, async () => {
    const path = configFile();
    const result = await requestConfigUpdate(c, change, "why", path);
    expect(result.written).toBe(false);
    expect(result.note).toContain("tack config edit");
    expect(readFileSync(path, "utf8")).toBe(STARTER_CONFIG);
  });
}

test("update_config returns validation errors without prompting", async () => {
  const path = configFile();
  const c = client({ action: "accept", content: { confirm: true } });
  const invalid = await requestConfigUpdate(c, [{ op: "set", path: ["roles", "agent"], value: "nope" }], "why", path);
  expect(invalid.error).toContain("is not a defined model");
  expect(c.elicitInput).not.toHaveBeenCalled();
  expect(readFileSync(path, "utf8")).toBe(STARTER_CONFIG);
});

test("access changes prompt with a warning and are written", async () => {
  const path = configFile();
  const c = client({ action: "accept", content: { confirm: true } });
  const result = await requestConfigUpdate(c, [{ op: "set", path: ["readAllowlist"], value: ["/"] }], "why", path);
  expect(result.written).toBe(true);
  const [[request]] = c.elicitInput.mock.calls as unknown as [[ReturnType<typeof configUpdateForm>]];
  expect(request.requestedSchema.properties.confirm.description).toContain("readAllowlist");
  expect(request.requestedSchema.properties.confirm.description).toContain("review carefully");
});

test("no diff is returned to the agent when elicitation is unavailable", async () => {
  const path = configFile();
  const c = client({ action: "accept", content: { confirm: true } });
  c.getClientCapabilities = () => ({});
  const result = await requestConfigUpdate(c, [{ op: "set", path: ["supervisorMcpServers", "s"], value: { name: "s", command: "echo" } }], "why", path);
  expect(result).not.toHaveProperty("diff");
  const other = await requestConfigUpdate(c, [{ op: "set", path: ["readAllowlist"], value: ["/"] }], "why", path);
  expect(other.changedPaths).toEqual(["readAllowlist"]);
  expect(other).not.toHaveProperty("diff");
});

test("smoke: a scratch TACK_HOME starter config edited through the engine still loads", async () => {
  const path = configFile();
  const c = client({ action: "accept", content: { confirm: true } });
  const result = await requestConfigUpdate(c, [
    { op: "set", path: ["projects", "demo"], value: { name: "demo", path: "~/demo", description: "Demo repo." } },
    { op: "set", path: ["personas", "strict"], value: { name: "strict", description: "Be strict." } },
    { op: "set", path: ["roles", "agent"], value: ["gpt-6.1-sol", "opus-5"] },
    { op: "set", path: ["autoOpenPrs"], value: false },
  ], "setup", path);
  expect(result.written).toBe(true);
  const config = await loadConfig(path);
  expect(config.projects.map((p) => p.name)).toEqual(["demo"]);
  expect(config.personas.map((p) => p.name)).toEqual(["strict"]);
  expect(config.roles.agent).toEqual(["gpt-6.1-sol", "opus-5"]);
  expect(config.autoOpenPrs).toBe(false);
  // Comments outside the touched blocks survive.
  expect(readFileSync(path, "utf8")).toContain("// Pin the CLI runtimes.");
});


test("config reloader caches unchanged files, retains the last good edit, and recovers", async () => {
  const path = configFile();
  const initial = await loadConfig(path);
  const reloader = createConfigReloader(path, initial);
  expect(await reloader.get()).toBe(initial);
  let time = statSync(path).mtimeMs + 2000;
  const rewrite = (source: string) => {
    writeFileSync(path, source);
    utimesSync(path, time / 1000, time / 1000);
    time += 2000;
  };
  const valid = STARTER_CONFIG.replace("projects: [", 'projects: [\n    { name: "added", path: "/tmp/added", description: "Added" },');
  rewrite(valid);
  const updated = await reloader.get();
  expect(updated.projects.some((project) => project.name === "added")).toBe(true);
  expect(await reloader.get()).toBe(updated);
  rewrite("export default {");
  expect(await reloader.get()).toBe(updated);
  expect(await reloader.get()).toBe(updated);
  rewrite(valid.replace('name: "added"', 'name: "recovered"'));
  expect((await reloader.get()).projects.some((project) => project.name === "recovered")).toBe(true);
});

test("read_config reports the explicit installer opt-out and project additions", async () => {
  const path = configFile(`export default {
    models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }],
    roles: { supervisor: "a", agent: "a", summary: "a" },
    agentSandbox: { unsandboxedCommands: [] },
    projects: [{ name: "p", path: "/p", description: "P", agentSandbox: { unsandboxedCommands: ["npm ci"] } }],
  };`);
  const view = await readConfigView(path, { env: {}, claudePolicy: { managedDir: "/nonexistent", home: "/nonexistent" } });
  expect(view.effective.agentSandbox).toMatchObject({ unsandboxedCommands: [], tlsTrustBlocked: [], projects: { p: { unsandboxedCommands: ["npm ci"] } } });
});


test("confirmation warns about shell commands only when boot changes", () => {
  const warning = "This change sets shell commands Tack runs when booting session apps, so review them before accepting.";
  const body = (...args: Parameters<typeof configUpdateForm>) => configUpdateForm(...args).requestedSchema.properties.confirm.description;
  expect(body("reason", ["projects.new"], "DIFF", true)).toContain(warning + "\n\nDIFF");
  expect(body(warning, ["draftPrs"], "DIFF", false)).not.toContain(warning + "\n\nDIFF");
});

test("confirmation body normalizes line endings, trailing whitespace and outer blank lines", () => {
  const form = configUpdateForm("first  \r\nsecond\t", ["draftPrs"], "-a  \r\n+b\t\r\n \r\n\r\n", false);
  expect(form.requestedSchema.properties.confirm.description).toBe("Reason: first\nsecond\n\nChanges:\n- draftPrs\n\n-a\n+b");
});

test("read_config reports unreadable PATH directories for each project's effective access", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".tack-path-test-"));
  try {
    const path = configFile(`export default {
      models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }],
      roles: { supervisor: "a", agent: "a", summary: "a" },
      projects: [{ name: "p", path: "/p", description: "P", agentSandbox: { readPaths: [${JSON.stringify(dir)}] } }],
    };`);
    const view = await readConfigView(path, { env: { PATH: dir } });
    expect(view.effective.agentSandbox).toMatchObject({ pathUnreadable: [dir], projects: { p: { pathUnreadable: [] } } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
