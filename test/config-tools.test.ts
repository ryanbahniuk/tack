import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DEFAULT_UNSANDBOXED_COMMANDS } from "../src/config/schema";
import { loadConfig } from "../src/config/load";
import { staleClaudePricingRepairs } from "../src/config/edit";
import { STARTER_CONFIG } from "../src/config/starter";
import { createConfigReloader } from "../src/mcp/supervisor-server";
import { confirmConfigUpdate, configUpdateForm, createConfigPreviews, previewConfigUpdate, readConfigView } from "../src/mcp/config-tools";
import { planApprovalForm } from "../src/mcp/supervisor-server";
import { prepareConfigChange, type ConfigChange } from "../src/config/mutate";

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
type Client = Parameters<typeof confirmConfigUpdate>[0];

async function preview(path: string, changes: ConfigChange[], reason = "why") {
  const previews = createConfigPreviews();
  const result = await previewConfigUpdate(previews, changes, reason, path);
  if (!("previewId" in result)) throw new Error(result.error);
  return { ...result, previews };
}

async function update(c: Client, changes: ConfigChange[], path: string) {
  const { previews, previewId } = await preview(path, changes);
  return confirmConfigUpdate(c, previews, previewId);
}

const change = [{ op: "set" as const, path: ["models", "gpt-6.1-sol", "effort"], value: "high" }];

test("read_config redacts MCP server env and reports effective values without a denylist", async () => {
  const path = configFile(STARTER_CONFIG.replace(
    "export default ({",
    'export default ({ connections: [{ name: "jira", kind: "mcp", mcpServers: [{ name: "Atlassian", command: "uvx", env: { TOKEN: "s3cret", SITE: "x" } }] }],',
  ));
  const view = await readConfigView(path);
  expect(JSON.stringify(view)).not.toContain("s3cret");
  expect((view.authored.connections as { mcpServers: { env: unknown }[] }[])[0]!.mcpServers[0]!.env).toEqual({ TOKEN: "<redacted>", SITE: "<redacted>" });
  expect(view.effective).toMatchObject({ draftPrs: true, roles: { supervisor: ["opus-5"] }, prWatch: { autoReady: true } });
  expect(view.note).toContain("This session can't change the Tack config");
  expect((await readConfigView(path, { canWrite: true })).note).toContain("preview_config_update");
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
  personas: [{ name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } }],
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

test("preview returns the change to show in chat and writes nothing", async () => {
  const path = configFile();
  const result = await preview(path, change, "Human asked for more effort");
  expect(result).toMatchObject({ reason: "Human asked for more effort", changedPaths: ['models["gpt-6.1-sol"].effort'], warnings: [] });
  expect(result.diff).toContain('+      effort: "high"');
  expect(result.diff).toBe((await prepareConfigChange(path, change)).diff);
  expect(result.note).toContain("```diff");
  expect(result.note).toContain("update_config");
  expect(readFileSync(path, "utf8")).toBe(STARTER_CONFIG);
});

test("update_config writes on accept of a field-less form", async () => {
  const path = configFile();
  const c = client({ action: "accept", content: {} });
  const result = await update(c, change, path);
  expect(result).toMatchObject({ written: true, changedPaths: ['models["gpt-6.1-sol"].effort'] });
  expect(result.note).toContain("tack session restart");
  expect(result.note).toContain("next time it is opened with `tack ops` or dashboard `O`");
  expect(result.note).toContain("`tack ops --restart` forces a reload now");
  expect(c.elicitInput.mock.calls as unknown[]).toEqual([[configUpdateForm(), { timeout: 24 * 60 * 60 * 1000 }]]);
  const config = await loadConfig(path);
  expect(config.models.find((m) => m.key === "gpt-6.1-sol")!.effort).toBe("high");
});

test("config and plan approval are both message-only Accept/Decline forms", () => {
  for (const form of [configUpdateForm(), planApprovalForm()]) {
    expect(form.requestedSchema).toEqual({ type: "object", properties: {} });
    expect(form.message).not.toContain("\n");
  }
});

test("update_config writes connections while preserving the default connection", async () => {
  const path = configFile(STARTER_CONFIG.replace("  // connections: [", '  projections: { defaultConnection: "drive" },\n  connections: [{ name: "drive", kind: "google-doc" }],\n  // connections: ['));
  const result = await update(client({ action: "accept" }), [{ op: "set", path: ["connections"], value: [{ name: "drive", kind: "google-doc", folderId: "abc" }] }], path);
  expect(result.written).toBe(true);
  const config = await loadConfig(path);
  expect(config.connections?.[0]).toMatchObject({ name: "drive", kind: "google-doc", folderId: "abc" });
  expect(config.projections?.defaultConnection).toBe("drive");
});

for (const [label, c, note] of [
  ["decline", client({ action: "decline" }), "what they want changed"],
  ["cancel", client({ action: "cancel" }), "whether they want changes"],
  ["no elicitation capability", client({ action: "accept" }, false), "tack config edit"],
  ["elicitation error", client(new Error("timed out")), "tack config edit"],
] as const) {
  test(`update_config writes nothing on ${label}`, async () => {
    const path = configFile();
    const result = await update(c, change, path);
    expect(result.written).toBe(false);
    expect(result.note).toContain(note);
    expect(readFileSync(path, "utf8")).toBe(STARTER_CONFIG);
  });
}

test("update_config neither prompts nor writes for an unknown previewId", async () => {
  const c = client({ action: "accept" });
  const result = await confirmConfigUpdate(c, createConfigPreviews(), "nope");
  expect(result).toMatchObject({ written: false, note: expect.stringContaining("No pending preview") });
  expect(c.elicitInput).not.toHaveBeenCalled();
});

test("a preview is used once, even when declined", async () => {
  const path = configFile();
  const { previews, previewId } = await preview(path, change);
  await confirmConfigUpdate(client({ action: "decline" }), previews, previewId);
  const c = client({ action: "accept" });
  expect(await confirmConfigUpdate(c, previews, previewId)).toMatchObject({ written: false, note: expect.stringContaining("used once") });
  expect(c.elicitInput).not.toHaveBeenCalled();
  expect(readFileSync(path, "utf8")).toBe(STARTER_CONFIG);
});

test("update_config refuses when the file changed since the preview", async () => {
  const path = configFile();
  const { previews, previewId } = await preview(path, change);
  const edited = STARTER_CONFIG + "// edited\n";
  writeFileSync(path, edited);
  expect(await confirmConfigUpdate(client({ action: "accept" }), previews, previewId)).toMatchObject({ written: false, error: expect.stringContaining("changed since") });
  expect(readFileSync(path, "utf8")).toBe(edited);
});

test("preview returns validation errors and no previewId", async () => {
  const path = configFile();
  const invalid = await previewConfigUpdate(createConfigPreviews(), [{ op: "set", path: ["roles", "supervisor"], value: "nope" }], "why", path);
  expect(invalid).toEqual({ error: expect.stringContaining("is not a defined model"), note: "Nothing was written." });
  expect(readFileSync(path, "utf8")).toBe(STARTER_CONFIG);
});

test("preview warns about access changes", async () => {
  const { warnings } = await preview(configFile(), [{ op: "set", path: ["readAllowlist"], value: ["/"] }]);
  expect(warnings).toEqual([expect.stringContaining("This change affects readAllowlist")]);
  expect(warnings[0]).toContain("review carefully");
});

test("preview warns about shell commands when boot changes", async () => {
  const path = configFile(STARTER_CONFIG.replace("projects: [", 'projects: [\n    { name: "demo", path: "/tmp/demo", description: "Demo" },'));
  const { warnings } = await preview(path, [{ op: "set", path: ["projects", "demo", "boot"], value: { command: "npm start" } }]);
  expect(warnings).toContain("This change sets shell commands Tack runs when booting session apps, so review them before accepting.");
});

const withSecrets = STARTER_CONFIG.replace(
  "export default ({",
  'export default ({ connections: [{ name: "s", kind: "mcp", mcpServers: [{ name: "s", command: "echo", env: { TOKEN: "s3cret" } }, { name: "h", url: "https://example.test", headers: { Authorization: "Bearer hunter2" } }] }],',
);

for (const [label, changes] of [
  ["a neighbouring key", [{ op: "set", path: ["draftPrs"], value: false }]],
  ["that server's args", [{ op: "set", path: ["connections", "s", "mcpServers", "0", "args"], value: ["hello"] }]],
  ["the secret itself", [{ op: "set", path: ["connections", "s", "mcpServers", "0", "env", "TOKEN"], value: "n3wsecret" }]],
  ["removing the block", [{ op: "unset", path: ["connections"] }]],
] as [string, ConfigChange[]][]) {
  test(`preview never returns env or header values when editing ${label}`, async () => {
    const result = JSON.stringify(await preview(configFile(withSecrets), changes));
    for (const secret of ["s3cret", "hunter2", "n3wsecret"]) expect(result).not.toContain(secret);
  });
}

test("preview redacts a secret declared outside the connections block", async () => {
  const path = configFile(`const TOKEN = "s3cret-value";
export default {
  draftPrs: true,
  models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }],
  roles: { supervisor: "a", agent: "a", summary: "a" },
  personas: [{ name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } }],
  connections: [{ name: "s", kind: "mcp", mcpServers: [{ name: "s", command: "echo", env: { TOKEN: TOKEN } }] }],
};
`);
  const { diff } = await preview(path, [{ op: "set", path: ["draftPrs"], value: false }]);
  expect(diff).toContain("draftPrs: false");
  expect(diff).not.toContain("s3cret-value");
});

test("smoke: a scratch TACK_HOME starter config edited through the engine still loads", async () => {
  const path = configFile();
  const result = await update(client({ action: "accept" }), [
    { op: "set", path: ["projects", "demo"], value: { name: "demo", path: "~/demo", description: "Demo repo." } },
    { op: "set", path: ["personas", "strict"], value: { name: "strict", description: "Be strict.", model: "opus-5", runtime: "claude", permissions: {} } },
    { op: "set", path: ["roles", "supervisor"], value: ["gpt-6.1-sol", "opus-5"] },
    { op: "set", path: ["autoOpenPrs"], value: false },
  ], path);
  expect(result.written).toBe(true);
  const config = await loadConfig(path);
  expect(config.projects.map((p) => p.name)).toEqual(["demo"]);
  expect(config.personas.map((p) => p.name)).toEqual(["builder", "fixer", "monitor", "strict"]);
  expect(config.roles.supervisor).toEqual(["gpt-6.1-sol", "opus-5"]);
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
  personas: [{ name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } }],
    agentSandbox: { unsandboxedCommands: [] },
    projects: [{ name: "p", path: "/p", description: "P", agentSandbox: { unsandboxedCommands: ["npm ci"] } }],
  };`);
  const view = await readConfigView(path, { env: {}, claudePolicy: { managedDir: "/nonexistent", home: "/nonexistent" } });
  expect(view.effective.agentSandbox).toMatchObject({ unsandboxedCommands: [], tlsTrustBlocked: [], projects: { p: { unsandboxedCommands: ["npm ci"] } } });
});


test("read_config reports unreadable PATH directories for each project's effective access", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".tack-path-test-"));
  try {
    const path = configFile(`export default {
      models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }],
      roles: { supervisor: "a", agent: "a", summary: "a" },
  personas: [{ name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } }],
      projects: [{ name: "p", path: "/p", description: "P", agentSandbox: { readPaths: [${JSON.stringify(dir)}] } }],
    };`);
    const view = await readConfigView(path, { env: { PATH: dir } });
    expect(view.effective.agentSandbox).toMatchObject({ pathUnreadable: [dir], projects: { p: { pathUnreadable: [] } } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const STALE_OPUS_SOURCE = "pricing: { inputPer1M: 15, outputPer1M: 75, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75 }";
const withStaleOpus = (tag: string) => configFile(STARTER_CONFIG.replace(
  '{ key: "opus-5", provider: "anthropic", name: "Opus", version: "5", runtime: "claude", id: "claude-opus-5", effort: "high" }',
  `{ key: "opus-5", provider: "anthropic", name: "Opus ${tag}", version: "5", runtime: "claude", id: "claude-opus-5", effort: "high", ${STALE_OPUS_SOURCE} }`,
));

test("loadConfig returns corrected Claude pricing, warns once on stderr naming the key, and leaves config.ts untouched", async () => {
  const path = withStaleOpus("load");
  const before = readFileSync(path, "utf8");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const first = await loadConfig(path);
    await loadConfig(path);
    expect(first.models.find(m => m.key === "opus-5")!.pricing).toEqual({ inputPer1M: 5, outputPer1M: 25, cacheReadPer1M: 0.5, cacheWritePer1M: 6.25 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("opus-5");
    expect(String(warn.mock.calls[0]![0])).toContain("tack models sync");
  } finally { warn.mockRestore(); }
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("loadConfig with nothing stale does not warn", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await loadConfig(configFile());
    expect(warn).not.toHaveBeenCalled();
  } finally { warn.mockRestore(); }
});

test("staleClaudePricingRepairs reads the authored values even though loadConfig corrects them", async () => {
  const path = withStaleOpus("authored");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect((await loadConfig(path)).models.find(m => m.key === "opus-5")!.pricing!.inputPer1M).toBe(5);
  } finally { warn.mockRestore(); }
  expect([...(await staleClaudePricingRepairs(path)).keys()]).toEqual(["opus-5"]);
});

test("read_config lists the stale Claude pricing keys and omits the field when none", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect((await readConfigView(withStaleOpus("view"))).effective).toMatchObject({ staleClaudePricing: ["opus-5"] });
    expect((await readConfigView(configFile())).effective).not.toHaveProperty("staleClaudePricing");
  } finally { warn.mockRestore(); }
});
