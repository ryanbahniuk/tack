import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addModelsToConfig, addProjectsToConfig, pinRuntimeInConfig, replaceTopLevelProperty, setRoleInConfig, toTsLiteral } from "../src/config/edit";
import { formatConfigSource } from "../src/config/format";
import { loadConfig } from "../src/config/load";
import {
  commitConfigChange,
  formatConfigPath,
  prepareConfigChange,
  readAuthoredConfig,
  unifiedDiff,
  type ConfigChange,
} from "../src/config/mutate";
import { STARTER_CONFIG } from "../src/config/starter";

const dirs: string[] = [];
function configFile(src: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-mutate-")));
  dirs.push(dir);
  const path = join(dir, "config.ts");
  writeFileSync(path, src);
  return path;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BASE = `// Top comment, kept.
export default {
  models: [
    { key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" },
    { key: "gpt-5.1", provider: "openai", name: "GPT", version: "5.1", runtime: "codex", id: "gpt-5.1", effort: "low" },
  ],
  roles: { supervisor: "a", agent: "gpt-5.1", summary: "a" },
  personas: [{ name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } }],
  // A comment between blocks, kept.
  projects: [
    { name: "penny", path: "~/penny", description: "Penny.", boot: { up: ["make up"], url: "http://x" } },
    { name: "tack", path: "~/tack", description: "Tack." },
  ],
  runtimes: {
    // claude: { version: "1" },
  },
  draftPrs: true, // trailing comment, kept
};
`;

const fmt = async (src: string) => (await formatConfigSource(src)).output;

const UNFORMATTED = BASE.replace('roles: { supervisor: "a", agent: "gpt-5.1", summary: "a" }', 'roles: {supervisor:"a",agent:"gpt-5.1",summary:"a"}');

async function apply(path: string, changes: ConfigChange[]) {
  const prepared = await prepareConfigChange(path, changes);
  await commitConfigChange(prepared);
  return prepared;
}

describe("path resolution", () => {
  test("model keys containing dots are a single segment", async () => {
    const path = configFile(BASE);
    const p = await apply(path, [{ op: "set", path: ["models", "gpt-5.1", "effort"], value: "high" }]);
    expect(p.changedPaths).toEqual(['models["gpt-5.1"].effort']);
    const config = await loadConfig(path);
    expect(config.models.find((m) => m.key === "gpt-5.1")!.effort).toBe("high");
  });

  test("projects are addressed by name and object keys walk normally", async () => {
    const path = configFile(BASE);
    await apply(path, [
      { op: "set", path: ["projects", "tack", "description"], value: "New." },
      { op: "set", path: ["prWatch", "autoReady"], value: false },
    ]);
    const config = await loadConfig(path);
    expect(config.projects.find((p) => p.name === "tack")!.description).toBe("New.");
    expect(config.prWatch.autoReady).toBe(false);
    // An absent block is created from just the authored key, not filled with defaults.
    expect((await readAuthoredConfig(path)).prWatch).toEqual({ autoReady: false });
  });

  test("sets and unsets global and project allowed authors", async () => {
    const path = configFile(BASE);
    const paths = [["prWatch", "allowAuthors"], ["projects", "tack", "prWatch", "allowAuthors"]];
    await apply(path, paths.map(path => ({ op: "set" as const, path, value: { bots: ["bot"], humans: ["alice"] } })));
    let config = await loadConfig(path);
    expect(config.prWatch.allowAuthors).toEqual({ bots: ["bot"], humans: ["alice"] });
    expect(config.projects.find(p => p.name === "tack")!.prWatch?.allowAuthors).toEqual({ bots: ["bot"], humans: ["alice"] });
    await apply(path, paths.flatMap(path => ["bots", "humans"].map(section => ({ op: "set" as const, path: [...path, section], value: [section] }))));
    config = await loadConfig(path);
    expect(config.prWatch.allowAuthors).toEqual({ bots: ["bots"], humans: ["humans"] });
    expect(config.projects.find(p => p.name === "tack")!.prWatch?.allowAuthors).toEqual({ bots: ["bots"], humans: ["humans"] });
    await apply(path, paths.flatMap(path => ["bots", "humans"].map(section => ({ op: "unset" as const, path: [...path, section] }))));
    config = await loadConfig(path);
    expect(config.prWatch.allowAuthors).toEqual({ bots: ["cursor", "coderabbitai", "copilot-pull-request-reviewer", "copilot"], humans: [] });
    expect(config.projects.find(p => p.name === "tack")!.prWatch?.allowAuthors).toEqual({ bots: [], humans: [] });
    await apply(path, paths.map(path => ({ op: "set" as const, path, value: ["legacy"] })));
    await apply(path, paths.map(path => ({ op: "set" as const, path: [...path, "humans"], value: ["alice"] })));
    config = await loadConfig(path);
    expect(config.prWatch.allowAuthors).toEqual({ bots: ["legacy"], humans: ["alice"] });
    expect(config.projects.find(p => p.name === "tack")!.prWatch?.allowAuthors).toEqual({ bots: ["legacy"], humans: ["alice"] });

  });

  test("unknown identifiers and settings are errors", async () => {
    const path = configFile(BASE);
    await expect(prepareConfigChange(path, [{ op: "set", path: ["projects", "nope", "description"], value: "x" }]))
      .rejects.toThrow('No projects entry with name "nope"');
    await expect(prepareConfigChange(path, [{ op: "set", path: ["madeUp"], value: 1 }])).rejects.toThrow("Unknown config setting");
    await expect(prepareConfigChange(path, [{ op: "set", path: ["models", "b"], value: { key: "c" } }]))
      .rejects.toThrow('whose key is "b"');
  });

  test("formats display paths", () => {
    expect(formatConfigPath(["models", "gpt-5.1", "effort"])).toBe('models["gpt-5.1"].effort');
    expect(formatConfigPath(["prWatch", "autoReady"])).toBe("prWatch.autoReady");
  });
});

describe("set / unset", () => {
  test("replaces a present scalar, keeping its trailing comment", async () => {
    const path = configFile(BASE);
    await apply(path, [{ op: "set", path: ["draftPrs"], value: false }]);
    expect(readFileSync(path, "utf8")).toBe(await fmt(BASE.replace("draftPrs: true,", "draftPrs: false,")));
  });

  test("inserts an absent key before the closing brace at top-level indentation", async () => {
    const path = configFile(BASE);
    await apply(path, [{ op: "set", path: ["autoOpenPrs"], value: false }]);
    expect(readFileSync(path, "utf8")).toBe(await fmt(BASE.replace("};\n", "  autoOpenPrs: false,\n};\n")));
  });

  test("appends a new persona and model; unset removes them again", async () => {
    const path = configFile(BASE);
    await apply(path, [
      { op: "set", path: ["models", "b.2"], value: { key: "b.2", provider: "p", name: "B", version: "2", runtime: "claude", id: "b" } },
      { op: "set", path: ["personas", "strict"], value: { name: "strict", description: "Be strict.", model: "b.2", runtime: "claude", permissions: {} } },
    ]);
    let src = readFileSync(path, "utf8");
    expect(src).toContain('    { key: "b.2", provider: "p", name: "B", version: "2", runtime: "claude", id: "b" },\n  ],');
    expect(src).toContain('name: "strict"');
    expect((await loadConfig(path)).personas.map((p) => p.name).sort()).toEqual(["builder", "fixer", "monitor", "strict"]);

    await apply(path, [
      { op: "unset", path: ["personas", "strict"] },
      { op: "unset", path: ["models", "b.2"] },
    ]);
    src = readFileSync(path, "utf8");
    expect(src).not.toContain('name: "strict"');
    expect(src).not.toContain("b.2");
  });

  test("unset of a top-level key removes its line, falling back to the default", async () => {
    const path = configFile(BASE);
    await apply(path, [{ op: "unset", path: ["draftPrs"] }]);
    // The trailing comment stays with the line, so only the property goes.
    expect(readFileSync(path, "utf8")).toBe(await fmt(BASE.replace("  draftPrs: true, // trailing comment, kept\n", "  // trailing comment, kept\n")));
    expect((await loadConfig(path)).draftPrs).toBe(true);
  });

  test("a no-op change is refused", async () => {
    const path = configFile(BASE);
    await expect(prepareConfigChange(path, [{ op: "set", path: ["draftPrs"], value: true }])).rejects.toThrow("unchanged");
  });

  test("a no-op change on an unformatted config is still refused", async () => {
    const path = configFile(UNFORMATTED);
    expect(await fmt(UNFORMATTED)).not.toBe(UNFORMATTED);
    await expect(prepareConfigChange(path, [{ op: "set", path: ["draftPrs"], value: true }])).rejects.toThrow("unchanged");
    expect(readFileSync(path, "utf8")).toBe(UNFORMATTED);
  });
});

describe("text preservation", () => {
  test("comments and untouched blocks survive byte for byte", async () => {
    const starter = await fmt(STARTER_CONFIG);
    const path = configFile(starter);
    await apply(path, [{ op: "set", path: ["roles", "supervisor"], value: ["opus-5", "sonnet-5"] }]);
    const after = readFileSync(path, "utf8");
    const start = starter.indexOf("  roles: {");
    const end = starter.indexOf("}", start) + 1;
    expect(after.slice(0, start)).toBe(starter.slice(0, start));
    expect(after.slice(after.indexOf("}", start) + 1)).toBe(starter.slice(end));
    expect((await loadConfig(path)).roles.supervisor).toEqual(["opus-5", "sonnet-5"]);
  });

  test("replaceTopLevelProperty ignores nested keys, strings and comments", () => {
    const src = 'export default defineConfig({\n  a: { draftPrs: 1 }, // draftPrs: 2\n  s: "draftPrs: 3",\n  draftPrs: true,\n});\n';
    expect(replaceTopLevelProperty(src, "draftPrs", "false")).toBe(src.replace("draftPrs: true", "draftPrs: false"));
    expect(replaceTopLevelProperty("export default { a: 1 };\n", "b", "2")).toBe("export default { a: 1,\n  b: 2,\n};\n");
  });

  test("toTsLiteral renders the config's style", () => {
    expect(toTsLiteral({ enabled: true, "odd-key": [1, 2], list: [{ a: "x" }] }, "  ")).toBe(
      '{\n    enabled: true,\n    "odd-key": [1, 2],\n    list: [\n      { a: "x" },\n    ],\n  }',
    );
  });

  test("unified diff shows hunks with context", () => {
    expect(unifiedDiff("a\nb\nc\n", "a\nB\nc\n")).toBe("--- a/config.ts\n+++ b/config.ts\n@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n ");
  });
});

describe("formatted writes", () => {
  test("prepareConfigChange returns prettier-formatted text and commit writes exactly those bytes", async () => {
    const path = configFile(UNFORMATTED);
    const prepared = await prepareConfigChange(path, [{ op: "set", path: ["draftPrs"], value: false }]);
    expect(prepared.after).toBe(await fmt(prepared.after));
    expect(prepared.after).not.toContain("{supervisor:");
    expect(prepared.diff).toContain("+");
    await commitConfigChange(prepared);
    expect(readFileSync(path, "utf8")).toBe(prepared.after);
    expect((await loadConfig(path)).draftPrs).toBe(false);
  });

  test("addProjectsToConfig spreads a project over 120 chars across lines and the file still loads", async () => {
    const path = configFile(BASE);
    const description = "A very long description that pushes the one-line project literal well past the print width of 120.";
    await addProjectsToConfig(path, [{ name: "long", path: "~/long", description }]);
    const src = readFileSync(path, "utf8");
    expect(src).not.toContain(`{ name: "long", path: "~/long", description: "${description}" }`);
    expect(src).toContain('    {\n      name: "long",\n      path: "~/long",\n');
    expect(src).toBe(await fmt(src));
    expect((await loadConfig(path)).projects.find((p) => p.name === "long")!.description).toBe(description);
  });

  test("setRoleInConfig writes prettier-formatted output", async () => {
    const path = configFile(UNFORMATTED);
    await setRoleInConfig(path, "supervisor", ["a", "gpt-5.1"]);
    const src = readFileSync(path, "utf8");
    expect(src).toBe(await fmt(src));
    expect((await loadConfig(path)).roles.supervisor).toEqual(["a", "gpt-5.1"]);
  });

  test("pinRuntimeInConfig writes prettier-formatted output", async () => {
    const path = configFile(UNFORMATTED);
    await pinRuntimeInConfig(path, "claude", "2.0.0");
    const src = readFileSync(path, "utf8");
    expect(src).toBe(await fmt(src));
    expect((await loadConfig(path)).runtimes.claude?.version).toBe("2.0.0");
  });

  test("addModelsToConfig writes prettier-formatted output", async () => {
    const path = configFile(UNFORMATTED);
    await addModelsToConfig(path, [{ key: "c", provider: "p", name: "C", version: "1", runtime: "claude", id: "c" }]);
    const src = readFileSync(path, "utf8");
    expect(src).toBe(await fmt(src));
    expect((await loadConfig(path)).models.map((m) => m.key)).toContain("c");
  });
});

describe("boot changes", () => {
  for (const [label, change, expected] of [
    ["set project boot", { op: "set", path: ["projects", "tack", "boot"], value: { up: ["x"] } }, true],
    ["unset boot url", { op: "unset", path: ["projects", "penny", "boot", "url"] }, true],
    ["add recipe", { op: "set", path: ["bootRecipes", "shared"], value: { up: ["x"] } }, true],
    ["add project with boot", { op: "set", path: ["projects", "new"], value: { name: "new", path: "/n", description: "N", boot: { up: ["x"] } } }, true],
    ["replace projects array with boot", { op: "set", path: ["projects"], value: [{ name: "tack", path: "/t", description: "T", boot: { up: ["x"] } }] }, true],
    ["replace project with different boot", { op: "set", path: ["projects", "penny"], value: { name: "penny", path: "/p", description: "P", boot: { up: ["x"] } } }, true],
    ["unrelated setting", { op: "set", path: ["draftPrs"], value: false }, false],
    ["replace project retaining boot", { op: "set", path: ["projects", "penny"], value: { name: "penny", path: "/p", description: "P" } }, false],
  ] as [string, ConfigChange, boolean][]) {
    test(`${label} reports changesBoot as ${expected}`, async () => {
      expect((await prepareConfigChange(configFile(BASE), [change])).changesBoot).toBe(expected);
    });
  }

  test("sets and unsets project boot settings", async () => {
    const path = configFile(BASE);
    await apply(path, [
      { op: "set", path: ["projects", "tack", "boot"], value: { up: ["make up"] } },
      { op: "unset", path: ["projects", "penny", "boot", "url"] },
    ]);
    const projects = (await loadConfig(path)).projects;
    expect(projects.find((p) => p.name === "tack")!.boot).toEqual({ up: ["make up"] });
    expect(projects.find((p) => p.name === "penny")!.boot).toEqual({ up: ["make up"] });
    await apply(path, [{ op: "unset", path: ["projects", "penny", "boot"] }]);
    expect((await loadConfig(path)).projects.find((p) => p.name === "penny")!.boot).toBeUndefined();
  });

  test("adds a recipe and a project boot that references it", async () => {
    const path = configFile(BASE);
    await apply(path, [
      { op: "set", path: ["bootRecipes", "shared"], value: { up: ["make up"] } },
      { op: "set", path: ["projects", "tack", "boot"], value: { recipe: "shared" } },
    ]);
    const config = await loadConfig(path);
    expect(config.bootRecipes.shared).toEqual({ up: ["make up"] });
    expect(config.projects.find((p) => p.name === "tack")!.boot).toEqual({ recipe: "shared" });
  });

  test("rejects a missing boot recipe without writing", async () => {
    const path = configFile(BASE);
    await expect(prepareConfigChange(path, [{ op: "set", path: ["projects", "tack", "boot"], value: { recipe: "missing" } }]))
      .rejects.toThrow("is not a bootRecipes entry");
    expect(readFileSync(path, "utf8")).toBe(BASE);
    expect(readdirSync(join(path, ".."))).toEqual(["config.ts"]);
  });

});

describe("access settings", () => {
  const permitted = [
    { op: "set", path: ["connections"], value: [{ name: "server", kind: "mcp", mcpServers: [{ name: "server", command: "echo" }] }] },
    { op: "set", path: ["runtimes", "claude", "version"], value: "1.0.0" },
    { op: "set", path: ["runtimes", "claude", "bin"], value: "/bin/sh" },
    { op: "set", path: ["readAllowlist"], value: ["/"] },
    { op: "set", path: ["agentSandbox"], value: { allowedDomains: ["*"] } },
    { op: "set", path: ["agentSandbox", "unsandboxedCommands"], value: ["bundle install"] },
    { op: "set", path: ["projects", "tack", "agentSandbox", "unsandboxedCommands"], value: [] },
    { op: "set", path: ["agentSandbox", "writePaths"], value: ["/"] },
    { op: "set", path: ["projects", "tack", "agentSandbox"], value: { allowedDomains: ["*.jfrog.io"] } },
    { op: "set", path: ["projects", "tack", "agentSandbox", "readPaths"], value: ["~/.bundle"] },
    { op: "set", path: ["projects", "new"], value: { name: "new", path: "/n", description: "N.", agentSandbox: { writePaths: ["/"] } } },
    { op: "set", path: ["projects"], value: [{ name: "tack", path: "/t", description: "T.", agentSandbox: { writePaths: ["/"] } }] },
  ] as ConfigChange[];
  for (const change of permitted) {
    test(`allows ${change.op} ${JSON.stringify(change.path)}`, async () => {
      const path = configFile(BASE);
      await apply(path, [change]);
    });
  }

  test("allows dropping or unsetting a project sandbox", async () => {
    const src = BASE.replace('description: "Tack." }', 'description: "Tack.", agentSandbox: { allowedDomains: ["rubygems.org"] } }');
    const path = configFile(src);
    expect((await prepareConfigChange(path, [{ op: "unset", path: ["projects", "tack"] }])).changesAccess).toEqual(["projects.tack.agentSandbox"]);
    await apply(path, [{ op: "unset", path: ["projects", "tack", "agentSandbox"] }]);
    expect((await loadConfig(path)).projects.find(p => p.name === "tack")?.agentSandbox).toBeUndefined();
  });

  test("addresses connections by name and reports changed access", async () => {
    const path = configFile(BASE);
    const prepared = await prepareConfigChange(path, [
      { op: "set", path: ["connections", "Atlassian"], value: { name: "Atlassian", kind: "mcp", mcpServers: [{ name: "Atlassian", command: "uvx" }] } },
      { op: "set", path: ["readAllowlist"], value: ["/tmp"] },
    ]);
    expect(prepared.changesAccess).toEqual(["connections", "readAllowlist"]);
    await commitConfigChange(prepared);
    expect((await readAuthoredConfig(path)).connections).toEqual([{ name: "Atlassian", kind: "mcp", mcpServers: [{ name: "Atlassian", command: "uvx" }] }]);
  });

  test("rejects redacted values at any depth", async () => {
    const path = configFile(BASE);
    await expect(prepareConfigChange(path, [{ op: "set", path: ["connections"], value: [{ name: "s", kind: "mcp", mcpServers: [{ name: "s", command: "echo", env: { TOKEN: "<redacted>" } }] }] }])).rejects.toThrow("redacted");
  });

  test("rejects rewriting computed MCP values", async () => {
    const path = configFile(BASE.replace("export default {", 'export default { connections: [{ name: "s", kind: "mcp", mcpServers: [{ name: "s", command: "echo", env: { TOKEN: process.env.TEST_TOKEN ?? "secret" } }] }],'));
    await expect(prepareConfigChange(path, [{ op: "set", path: ["connections", "s", "description"], value: "x" }])).rejects.toThrow("tack config edit");
  });

  test("replacing a project keeps its agentSandbox block", async () => {
    const src = BASE.replace('description: "Tack." }', 'description: "Tack.", agentSandbox: { allowedDomains: ["rubygems.org"] } }');
    const path = configFile(src);
    await apply(path, [{ op: "set", path: ["projects", "tack"], value: { name: "tack", path: "~/tack", description: "T2." } }]);
    const tack = (await loadConfig(path)).projects.find((p) => p.name === "tack")!;
    expect(tack.agentSandbox).toEqual({ allowedDomains: ["rubygems.org"], readPaths: [], writePaths: [] });
  });

  test("replacing a project keeps its boot block", async () => {
    const path = configFile(BASE);
    await apply(path, [{ op: "set", path: ["projects", "penny"], value: { name: "penny", path: "~/penny2", description: "P2." } }]);
    const penny = (await loadConfig(path)).projects.find((p) => p.name === "penny")!;
    expect(penny.description).toBe("P2.");
    expect(penny.boot).toEqual({ up: ["make up"], url: "http://x" });
  });

  test("a project with boot round-trips when the projects block is rewritten", async () => {
    const path = configFile(BASE);
    await apply(path, [{ op: "set", path: ["projects", "tack", "description"], value: "T2." }]);
    expect(readFileSync(path, "utf8")).toContain(
      '{ name: "penny", path: "~/penny", description: "Penny.", boot: { up: ["make up"], url: "http://x" } },',
    );
    expect((await readAuthoredConfig(path)).projects).toEqual([
      { name: "penny", path: "~/penny", description: "Penny.", boot: { up: ["make up"], url: "http://x" } },
      { name: "tack", path: "~/tack", description: "T2." },
    ]);
  });
});

describe("validation and concurrency", () => {
  test("a change loadConfig rejects leaves the file untouched and cleans up", async () => {
    const path = configFile(BASE);
    await expect(prepareConfigChange(path, [{ op: "set", path: ["roles", "supervisor"], value: "missing" }]))
      .rejects.toThrow('roles.supervisor = "missing" is not a defined model');
    await expect(prepareConfigChange(path, [{ op: "unset", path: ["models", "a"] }])).rejects.toThrow("nothing was written");
    expect(readFileSync(path, "utf8")).toBe(BASE);
    expect(readdirSync(join(path, ".."))).toEqual(["config.ts"]);
  });

  test("an edit made while confirming aborts the commit", async () => {
    const path = configFile(BASE);
    const prepared = await prepareConfigChange(path, [{ op: "set", path: ["draftPrs"], value: false }]);
    const human = BASE.replace("// Top comment, kept.", "// Edited by the human.");
    writeFileSync(path, human);
    await expect(commitConfigChange(prepared)).rejects.toThrow("config changed since");
    expect(readFileSync(path, "utf8")).toBe(human);
    expect(readdirSync(join(path, ".."))).toEqual(["config.ts"]);
  });
});
