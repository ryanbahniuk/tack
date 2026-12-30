import { afterEach, describe, expect, test, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRoleInConfig } from "../src/config/edit";
import { formatConfigSource } from "../src/config/format";
import { AGENT_HOST_DEPRECATION, loadConfig, modelForRole, roleModelKeys, modelForPersona, resolvePersona } from "../src/config/load";
import type { Roles } from "../src/config/schema";
import { STARTER_CONFIG } from "../src/config/starter";
import { QUIET_WARNINGS_ENV } from "../src/util/quiet-warnings";

const models = ["a", "b", "c"].map((key) => ({
  key, provider: "test", name: key, version: "1", runtime: "codex", id: key,
}));
const dirs: string[] = [];
const prefix = "// Preserve this comment.\nexport default {\n  models: " + JSON.stringify(models) + ",\n  ";
const suffix = ",\n  personas: [{ name: \"monitor\", description: \"Monitor\", model: \"a\", runtime: \"codex\", permissions: {} }, { name: \"fixer\", description: \"Fix\", model: \"a\", runtime: \"codex\", permissions: { access: \"write\" } }],\n  projects: [], // Preserve this too.\n};\n";
function configFile(roles: Roles): string {
  const dir = mkdtempSync(join(tmpdir(), "tack-roles-"));
  dirs.push(dir);
  const path = join(dir, "config.ts");
  writeFileSync(path, prefix + "roles: " + JSON.stringify(roles) + suffix);
  return path;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("role config", () => {
  test("normalizes legacy strings for every role", async () => {
    const config = await loadConfig(configFile({ supervisor: "a", agent: "b", summary: "c" }));
    expect(config.roles).toEqual({ supervisor: ["a"], summary: ["c"], projection: ["a"] });
    expect(config.draftPrs).toBe(true);
    expect(config.prWatch.autoReady).toBe(true);
    expect(resolvePersona(config, "builder").model).toEqual(["b"]);
  });

  test("projection role and default connection defaults and overrides", async () => {
    const path = configFile({ supervisor: ["a", "b"], agent: "b", summary: "c" });
    let config = await loadConfig(path);
    expect(config.roles.projection).toEqual(["a", "b"]);
    expect(config.projections?.defaultConnection).toBe(Bun.which("claude") ? "claude-artifact" : "local");
    expect(config.connections?.map(c => c.name)).toEqual(["claude-artifact", "confluence", "google-doc", "local"]);
    writeFileSync(path, readFileSync(path, "utf8").replace("export default {", 'export default { projections: { defaultConnection: "local" },'));
    config = await loadConfig(path);
    expect(config.projections?.defaultConnection).toBe("local");
    await setRoleInConfig(path, "projection", "c");
    expect((await loadConfig(path)).roles.projection).toEqual(["c"]);
  });

  const withExtra = (extra: string, roles: Record<string, unknown> = { supervisor: "a", agent: "b", summary: "c" }) => {
    const path = configFile(roles);
    writeFileSync(path, readFileSync(path, "utf8").replace("export default {", `export default { ${extra}`));
    return path;
  };

  test("the starter connection examples load with the original Atlassian launcher and Glean URL", async () => {
    const path = configFile({ supervisor: "a", agent: "b", summary: "c" });
    const starter = STARTER_CONFIG.replace(/  \/\/ connections: \[\n[\s\S]*?  \/\/ \],/, block => block.split("\n").map(line => line.replace(/^  \/\/ ?/, "  ")).join("\n"));
    writeFileSync(path, starter);
    const config = await loadConfig(path);
    expect(config.connections?.find(c => c.name === "jira")?.mcpServers).toEqual([{
      name: "Atlassian", command: "uvx",
      args: ["--refresh", "--from", "git+ssh://git@github.com/1debit/chime-atlassian-mcp@main", "chime-atlassian-mcp"],
      env: { CONFLUENCE_CLOUD_ID: "a40b7113-0103-4597-b693-76b66e0a4614", CONFLUENCE_SITE_URL: "https://chime.atlassian.net" },
    }]);
    expect(config.connections?.find(c => c.name === "glean")?.mcpServers).toEqual([{ name: "glean", url: "https://chime-prod-be.glean.com/mcp/default" }]);
  });

  test("rejects removed config keys with their replacements", async () => {
    for (const [extra, key, roles] of [
      ['supervisorConnectors: [],', 'supervisorConnectors', undefined],
      ['supervisorMcpServers: [],', 'supervisorMcpServers', undefined],
      ['readme: {},', 'readme', undefined],
      ['', 'roles.readme', { supervisor: "a", agent: "b", summary: "c", readme: "a" }],
      ['', 'roles.connector', { supervisor: "a", agent: "b", summary: "c", connector: "a" }],
      ['jira: { mcpServer: "x" },', 'jira.mcpServer', undefined],
      ['connections: [{ name: "x", kind: "confluence", mcpServer: "x" }],', 'connections[].mcpServer', undefined],
    ] as const) await expect(loadConfig(withExtra(extra, roles))).rejects.toThrow(key);
  });

  test("resolves connection runtimes and rejects incompatible models", async () => {
    const local = await loadConfig(withExtra('connections: [{ name: "local-custom", kind: "local", runtime: "codex" }],'));
    expect(local.connections?.find(c => c.name === "local-custom")?.model).toBe("a");
    await expect(loadConfig(withExtra('connections: [{ name: "wiki", kind: "confluence", model: "a" }],'))).rejects.toThrow("claude model without a gateway");
    await expect(loadConfig(withExtra('connections: [{ name: "local-custom", kind: "local", model: "a", runtime: "claude" }],'))).rejects.toThrow("runtime and model disagree");
  });

  test("falls back to a publish connection when a declared name suppresses the default kind", async () => {
    const which = spyOn(Bun, "which").mockReturnValue(null);
    try {
      const config = await loadConfig(withExtra('connections: [{ name: "local", kind: "confluence" }],'));
      expect(config.projections?.defaultConnection).toBe("local");
      expect(config.connections?.filter(c => c.name === "local")).toHaveLength(1);
      expect(config.connections?.find(c => c.name === "local")?.kind).toBe("confluence");
    } finally { which.mockRestore(); }
  });

  test("an MCP name can suppress a built-in without becoming the default", async () => {
    const config = await loadConfig(withExtra('runtimes: { claude: {} }, connections: [{ name: "claude-artifact", kind: "mcp" }, { name: "confluence", kind: "mcp" }],'));
    expect(config.connections?.filter(c => c.name === "confluence")).toHaveLength(1);
    expect(config.projections?.defaultConnection).toBe("google-doc");
    expect(config.connections?.find(c => c.name === config.projections?.defaultConnection)?.kind).not.toBe("mcp");
  });

  test("rejects a config whose names suppress every publish destination", async () => {
    await expect(loadConfig(withExtra('connections: ["claude-artifact", "confluence", "google-doc", "local"].map(name => ({ name, kind: "mcp" })),')))
      .rejects.toThrow("No publish connection is configured");
  });

  test("rejects duplicate connection names and an unknown default", async () => {
    await expect(loadConfig(withExtra('connections: [{ name: "x", kind: "local" }, { name: "x", kind: "confluence" }],'))).rejects.toThrow('Duplicate connection name "x"');
    await expect(loadConfig(withExtra('projections: { defaultConnection: "nope" },'))).rejects.toThrow('projections.defaultConnection = "nope"');
  });

  test("loads explicit draft and auto-ready opt-outs", async () => {
    const path = configFile({ supervisor: "a", agent: "b", summary: "c" });
    writeFileSync(path, readFileSync(path, "utf8").replace("export default {", "export default { draftPrs: false, prWatch: { autoReady: false },"));
    const config = await loadConfig(path);
    expect(config.draftPrs).toBe(false);
    expect(config.prWatch.autoReady).toBe(false);
  });

  test("normalizes arrays and removes duplicates in order", async () => {
    const config = await loadConfig(configFile({ supervisor: ["a"], agent: ["b", "a", "b", "c"], summary: ["c", "c"] }));
    expect(config.roles).toEqual({ supervisor: ["a"], summary: ["c"], projection: ["a"] });
  });

  test("rejects empty lists and empty keys", async () => {
    for (const agent of [[], [""]]) {
      await expect(loadConfig(configFile({ supervisor: "a", agent, summary: "c" }))).rejects.toThrow();
    }
  });

  test("validates every key and identifies the role, bad key, and known keys", async () => {
    await expect(loadConfig(configFile({ supervisor: "a", agent: ["b", "missing"], summary: "c" })))
      .rejects.toThrow('roles.agent = "missing" is not a defined model. Known: a, b, c');
  });

  test("picks equal-width random buckets including both ends", async () => {
    const config = await loadConfig(configFile({ supervisor: "a", agent: ["a", "b", "c"], summary: "c" }));
    for (const [rng, key] of [[0, "a"], [0.32, "a"], [1 / 3, "b"], [0.5, "b"], [2 / 3, "c"], [0.999999, "c"]] as const) {
      expect(modelForPersona(config, resolvePersona(config, "builder"), { rng: () => rng }).key).toBe(key);
    }
    expect(modelForRole(config, "supervisor", () => { throw new Error("single candidate must not roll"); }).key).toBe("a");
  });

  test("edits string to array to string and preserves content outside roles", async () => {
    const path = configFile({ supervisor: "a", agent: "a", summary: "c" });
    expect(await setRoleInConfig(path, "supervisor", ["b", "c"])).toBe("a");
    expect(readFileSync(path, "utf8")).toBe(
      (await formatConfigSource(prefix + 'roles: {\n    supervisor: ["b", "c"],\n    summary: "c",\n    agent: "a",\n  }' + suffix)).output,
    );
    expect((await loadConfig(path)).roles.supervisor).toEqual(["b", "c"]);
    expect(await setRoleInConfig(path, "supervisor", "a")).toEqual(["b", "c"]);
    expect((await loadConfig(path)).roles.supervisor).toEqual(["a"]);
    expect(readFileSync(path, "utf8")).toContain('supervisor: "a",');
  });
});

describe("agent host configuration", () => {
  test("a config that still sets agentHost loads and warns once", async () => {
    const path = configFile({ supervisor: "a", agent: "b", summary: "c" });
    writeFileSync(path, readFileSync(path, "utf8").replace("  projects:", '  agentHost: "missing",\n  projects:'));
    const previous = process.env[QUIET_WARNINGS_ENV];
    delete process.env[QUIET_WARNINGS_ENV];
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = await loadConfig(path);
      await loadConfig(path);
      expect(config).not.toHaveProperty("agentHost");
      expect(warn.mock.calls.filter(c => String(c[0]).includes(AGENT_HOST_DEPRECATION))).toHaveLength(1);
      expect(AGENT_HOST_DEPRECATION).toBe("agentHost is no longer used; agents run on the first entry in hosts");
    } finally {
      warn.mockRestore();
      if (previous === undefined) delete process.env[QUIET_WARNINGS_ENV];
      else process.env[QUIET_WARNINGS_ENV] = previous;
    }
  });

  test("requires hosts for a remote-only persona", async () => {
    const path = configFile({ supervisor: "a", agent: "b", summary: "c" });
    writeFileSync(path, readFileSync(path, "utf8").replace('name: "monitor",', 'placement: "remote", name: "monitor",'));
    await expect(loadConfig(path)).rejects.toThrow('requires at least one entry in hosts');
  });
});

test("loads hosts and remote placement", async () => {
  const path = configFile({ supervisor: "a", agent: "b", summary: "c" });
  const source = readFileSync(path, "utf8")
    .replace('name: "monitor",', 'placement: "remote", name: "monitor",')
    .replace("  projects:", '  hosts: [{ name: "box", ssh: "devbox" }],\n  projects:');
  writeFileSync(path, source);
  const config = await loadConfig(path);
  expect(config.hosts[0]?.name).toBe("box");
  expect(config.personas.find(p => p.name === "monitor")?.placement).toBe("remote");
});
