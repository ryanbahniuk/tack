import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/load";
import { STARTER_CONFIG } from "../src/config/starter";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const model = (key: string, runtime: string) => ({ key, runtime, provider: "test", name: key, version: "1", id: key });
const persona = (name: string) => ({ name, description: name, model: "c", runtime: "claude", permissions: {} });
const base = () => ({ models: [model("c", "claude"), model("d", "codex"), model("g", "grok")], roles: { supervisor: "c", summary: "c" }, personas: [persona("builder"), persona("monitor")] });
async function load(value: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "tack-persona-config-")); dirs.push(dir);
  const path = join(dir, "config.ts"); writeFileSync(path, `export default ${JSON.stringify(value)}`);
  return loadConfig(path);
}

test("persona fields are required and permission defaults are applied", async () => {
  const config = await load(base());
  expect(config.personas[0]!.permissions).toEqual({ access: "read", canOpenPr: false, network: "none" });
  for (const field of ["model", "runtime", "permissions"]) {
    const value = base(); delete (value.personas[0] as Record<string, unknown>)[field];
    await expect(load(value)).rejects.toThrow(field);
  }
});

test("every persona model must match its declared runtime", async () => {
  const value = base(); (value.personas[0] as any).model = ["c", "d"];
  await expect(load(value)).rejects.toThrow('personas.builder.model = "d" uses runtime "codex"');
});

test("write access requires claude", async () => {
  for (const [key, runtime] of [["d", "codex"], ["g", "grok"]]) {
    const value = base(); value.personas[0] = { ...persona("builder"), model: key!, runtime: runtime!, permissions: { access: "write" } };
    await expect(load(value)).rejects.toThrow('personas.builder: write access requires runtime "claude"');
  }
  const value = base(); value.personas[0]!.permissions = { access: "write" };
  expect((await load(value)).personas[0]!.permissions.access).toBe("write");
});

test("builder and monitor are both required", async () => {
  for (const name of ["builder", "monitor"]) {
    const value = base(); value.personas = value.personas.filter(p => p.name !== name);
    await expect(load(value)).rejects.toThrow(`Required persona "${name}" is missing`);
  }
});

test("legacy roles.agent migrates to builder and warns once", async () => {
  const value = base(); value.personas = [persona("monitor")]; (value.roles as any).agent = ["d", "d"];
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const config = await load(value);
    expect(config.personas.find(p => p.name === "builder")).toMatchObject({ model: ["d"], runtime: "codex" });
    expect(config.roles).not.toHaveProperty("agent");
    expect(warning).toHaveBeenCalledTimes(1);
    expect(String(warning.mock.calls[0]![0])).toContain("roles.agent is deprecated");
  } finally { warning.mockRestore(); }
});

test("an explicit builder takes precedence over the legacy role", async () => {
  const value = base(); (value.roles as any).agent = "d";
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try { expect((await load(value)).personas[0]!.model).toEqual(["c"]); expect(warning).not.toHaveBeenCalled(); }
  finally { warning.mockRestore(); }
});

test("starter config contains valid builder and monitor personas", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-persona-starter-")); dirs.push(dir);
  const path = join(dir, "config.ts"); writeFileSync(path, STARTER_CONFIG);
  const config = await loadConfig(path);
  expect(config.personas.map(p => p.name)).toEqual(["builder", "monitor"]);
});
