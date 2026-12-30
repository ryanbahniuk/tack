import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentPersona, fixerPersona, loadConfig, modelForPersona } from "../src/config/load";
import { STARTER_CONFIG } from "../src/config/starter";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const model = (key: string, runtime: string) => ({ key, runtime, provider: "test", name: key, version: "1", id: key });
const persona = (name: string) => ({ name, description: name, model: "c", runtime: "claude", permissions: {} });
const base = () => ({ models: [model("c", "claude"), model("d", "codex"), model("g", "grok")], roles: { supervisor: "c", summary: "c" }, personas: [persona("builder"), persona("monitor"), { ...persona("fixer"), permissions: { access: "write" } }] });
async function load(value: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "tack-persona-config-")); dirs.push(dir);
  const path = join(dir, "config.ts"); writeFileSync(path, `export default ${JSON.stringify(value)}`);
  return loadConfig(path);
}

test("persona fields are required and permission defaults are applied", async () => {
  const config = await load(base());
  expect(config.personas[0]!.permissions).toEqual({ access: "read", canOpenPr: false, network: "none" });
  for (const field of ["model", "permissions"]) {
    const value = base(); delete (value.personas[0] as Record<string, unknown>)[field];
    await expect(load(value)).rejects.toThrow(field);
  }
});

test("persona runtime is optional and runtimes lists the distinct model runtimes in config order", async () => {
  const value = base(); value.personas[0] = { ...persona("builder"), model: ["d", "c", "d", "g"] } as any; delete (value.personas[0] as any).runtime;
  const builder = (await load(value)).personas[0]!;
  expect(builder.runtime).toBeUndefined();
  expect(builder.model).toEqual(["d", "c", "g"]);
  expect(builder.runtimes).toEqual(["codex", "claude", "grok"]);
});

test("a persona with runtime set still rejects models of another runtime", async () => {
  const value = base(); (value.personas[0] as any).model = ["c", "d"];
  await expect(load(value)).rejects.toThrow('personas.builder.model = "d" uses runtime "codex", not persona runtime "claude"');
});

test("a mixed-runtime write builder loads and warns once that its non-claude models run ungated", async () => {
  const value = base();
  value.models.push(model("ungated-codex", "codex"), model("ungated-grok", "grok"));
  value.personas[0] = { name: "builder", description: "builder", model: ["c", "ungated-codex", "ungated-grok"], permissions: { access: "write" } } as any;
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const config = await load(value);
    expect(config.personas[0]).toMatchObject({ model: ["c", "ungated-codex", "ungated-grok"], runtimes: ["claude", "codex", "grok"], permissions: { access: "write" } });
    await load(value);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(String(warning.mock.calls[0]![0])).toBe("! personas.builder: models ungated-codex (codex), ungated-grok (grok) run without the pre-action gate; only claude models are gated.");
  } finally { warning.mockRestore(); }
});

test("claude-only and read-only personas load without the ungated write warning", async () => {
  const value = base(); value.personas[0]!.permissions = { access: "write" }; (value.personas[1] as any).model = "d"; delete (value.personas[1] as any).runtime;
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect((await load(value)).personas[0]!.permissions.access).toBe("write");
    expect(warning).not.toHaveBeenCalled();
  } finally { warning.mockRestore(); }
});

test("modelForPersona can pick a codex model from a mixed-runtime list", async () => {
  const value = base(); value.personas[0] = { name: "builder", description: "builder", model: ["c", "d"], permissions: {} } as any;
  const config = await load(value);
  const builder = config.personas[0]!;
  expect(modelForPersona(config, builder, { rng: () => 0 })).toMatchObject({ key: "c", runtime: "claude" });
  expect(modelForPersona(config, builder, { rng: () => 0.99 })).toMatchObject({ key: "d", runtime: "codex" });
  expect(modelForPersona(config, builder, { avoidKey: "c", rng: () => 0 })).toMatchObject({ key: "d", runtime: "codex" });
});

test("builder and monitor are both required", async () => {
  for (const name of ["builder", "fixer", "monitor"]) {
    const value = base(); value.personas = value.personas.filter(p => p.name !== name);
    await expect(load(value)).rejects.toThrow(`Required persona "${name}" is missing`);
  }
});

test("legacy roles.agent migration warns about deprecation and ungated writes", async () => {
  const value = base(); value.models.push(model("legacy-codex", "codex")); value.personas = [persona("monitor"), { ...persona("fixer"), permissions: { access: "write" } }]; (value.roles as any).agent = ["legacy-codex", "legacy-codex"];
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const config = await load(value);
    const builder = config.personas.find(p => p.name === "builder")!;
    expect(builder).toMatchObject({ model: ["legacy-codex"], runtimes: ["codex"], permissions: { access: "write", canOpenPr: true, network: "sandbox" } });
    expect(builder.runtime).toBeUndefined();
    expect(config.roles).not.toHaveProperty("agent");
    expect(warning.mock.calls.map(call => String(call[0]))).toEqual([
      "! roles.agent is deprecated; configure the builder persona instead.",
      "! personas.builder: models legacy-codex (codex) run without the pre-action gate; only claude models are gated.",
    ]);
  } finally { warning.mockRestore(); }
});

test("legacy roles.agent with mixed runtimes migrates to a builder without a runtime", async () => {
  const value = base(); value.personas = [persona("monitor"), { ...persona("fixer"), permissions: { access: "write" } }]; (value.roles as any).agent = ["c", "d", "g"];
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const builder = (await load(value)).personas.find(p => p.name === "builder")!;
    expect(builder).toMatchObject({ model: ["c", "d", "g"], runtimes: ["claude", "codex", "grok"], permissions: { access: "write", canOpenPr: true, network: "sandbox" } });
    expect(builder.runtime).toBeUndefined();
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
  expect(config.personas.map(p => p.name)).toEqual(["builder", "fixer", "monitor"]);
});


test("reserved fixer and verifier validate their permissions and models", async () => {
  const valid = base();
  valid.personas.push(persona("verifier"));
  expect((await load(valid)).personas.map(p => p.name)).toContain("verifier");
  const badFixer = base(); badFixer.personas[2] = persona("fixer");
  await expect(load(badFixer)).rejects.toThrow('Persona "fixer" requires write access');
  for (const change of [{ model: "d", runtime: undefined }, { permissions: { access: "write" } }, { permissions: { canOpenPr: true } }]) {
    const value = base(); value.personas.push({ ...persona("verifier"), ...change } as any);
    await expect(load(value)).rejects.toThrow('Persona "verifier"');
  }
  const gateway = base(); (gateway.models[0] as any).gateway = "openrouter"; gateway.personas.push(persona("verifier"));
  await expect(load(gateway)).rejects.toThrow('Persona "verifier" requires claude models without a gateway');
});

test("fix rows always resolve the fixer and never fall back to builder", async () => {
  const config = await load(base());
  expect(agentPersona(config, { persona: "builder", fix_target_pr_id: "pr", workspace_type: null }).name).toBe("fixer");
  expect(() => fixerPersona({ ...config, personas: config.personas.filter(p => p.name !== "fixer") })).toThrow('Unknown persona "fixer"');
});

test("missing fixer error includes a usable configuration example", async () => {
  const value = base(); value.personas = value.personas.filter(p => p.name !== "fixer");
  await expect(load(value)).rejects.toThrow('model: "c", permissions: { access: "write", canOpenPr: false, network: "sandbox" }');
});
