import { afterEach, describe, expect, test, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRoleInConfig } from "../src/config/edit";
import { formatConfigSource } from "../src/config/format";
import { loadConfig, modelForRole, roleModelKeys } from "../src/config/load";
import type { Roles } from "../src/config/schema";

const models = ["a", "b", "c"].map((key) => ({
  key, provider: "test", name: key, version: "1", runtime: "codex", id: key,
}));
const dirs: string[] = [];
const prefix = "// Preserve this comment.\nexport default {\n  models: " + JSON.stringify(models) + ",\n  ";
const suffix = ",\n  projects: [], // Preserve this too.\n};\n";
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
    expect(config.roles).toEqual({ supervisor: ["a"], agent: ["b"], summary: ["c"], projection: ["a"] });
    expect(config.draftPrs).toBe(true);
    expect(config.prWatch.autoReady).toBe(true);
    expect(roleModelKeys(config, "agent")).toEqual(["b"]);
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

  test("legacy readme settings map onto the default and built-in connections with a warning", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = await loadConfig(withExtra('readme: { publisher: "confluence", confluence: { spaceKey: "ENG" }, googleDoc: { folderId: "F" } },', { supervisor: "a", agent: "b", summary: "c", readme: "b" }));
      expect(config.projections?.defaultConnection).toBe("confluence");
      expect(config.connections?.find(c => c.name === "confluence")?.spaceKey).toBe("ENG");
      expect(config.connections?.find(c => c.name === "google-doc")?.folderId).toBe("F");
      expect(config.roles.projection).toEqual(["b"]);
      const messages = warn.mock.calls.map(c => String(c[0])).join("\n");
      for (const key of ["readme.publisher", "readme.confluence", "readme.googleDoc", "roles.readme"]) expect(messages).toContain(`${key} is deprecated`);
    } finally { warn.mockRestore(); }
  });

  test("a declared connection replaces the legacy settings and takes the legacy default", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = await loadConfig(withExtra('connections: [{ name: "wiki", kind: "confluence" }], readme: { publisher: "confluence", confluence: { spaceKey: "OLD" } },'));
      expect(config.projections?.defaultConnection).toBe("wiki");
      expect(config.connections?.filter(c => c.kind === "confluence")).toEqual([{ name: "wiki", kind: "confluence" }]);
    } finally { warn.mockRestore(); }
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
    expect(config.roles).toEqual({ supervisor: ["a"], agent: ["b", "a", "c"], summary: ["c"], projection: ["a"] });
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
      expect(modelForRole(config, "agent", () => rng).key).toBe(key);
    }
    expect(modelForRole(config, "supervisor", () => { throw new Error("single candidate must not roll"); }).key).toBe("a");
  });

  test("edits string to array to string and preserves content outside roles", async () => {
    const path = configFile({ supervisor: ["a"], agent: "a", summary: "c" });
    expect(await setRoleInConfig(path, "agent", ["b", "c"])).toBe("a");
    expect(readFileSync(path, "utf8")).toBe(
      (await formatConfigSource(prefix + 'roles: {\n    supervisor: "a",\n    agent: ["b", "c"],\n    summary: "c",\n  }' + suffix)).output,
    );
    expect((await loadConfig(path)).roles.agent).toEqual(["b", "c"]);
    expect(await setRoleInConfig(path, "agent", "a")).toEqual(["b", "c"]);
    expect((await loadConfig(path)).roles.agent).toEqual(["a"]);
    expect(readFileSync(path, "utf8")).toContain('agent: "a",');
    await setRoleInConfig(path, "agent", ["b"]);
    expect(readFileSync(path, "utf8")).toContain('agent: "b",');
  });
});
