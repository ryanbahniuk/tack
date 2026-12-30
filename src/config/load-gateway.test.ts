import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./load";
import type { Model } from "./schema";
import { resolveConnectorModel } from "../connectors/run";
import { publishModel } from "../publish/connector";
import { screenshotModel } from "../screenshot/session";
import { computePreflight } from "../agent/preflight";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const direct: Model = { key: "direct", provider: "anthropic", name: "Claude", version: "1", runtime: "claude", id: "sonnet" };
const claude: Model = { ...direct, key: "gateway", id: "openrouter/auto-code", gateway: "openrouter" };
const codex: Model = { ...claude, key: "codex", runtime: "codex", id: "openai/x" };
async function load(overrides: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tack-config-gateway-")); dirs.push(dir);
  const path = join(dir, "config.ts");
  const raw = { models: [claude, codex, direct], roles: { supervisor: "direct", agent: "gateway", summary: "codex" }, ...overrides };
  const monitorModel = raw.models[0]!;
  const personas = [{ name: "monitor", description: "Monitor", model: monitorModel.key, runtime: monitorModel.runtime, permissions: {} }, { name: "fixer", description: "Fix", model: monitorModel.key, runtime: monitorModel.runtime, permissions: { access: "write" } }];
  writeFileSync(path, `export default ${JSON.stringify({ ...raw, personas })}`);
  return loadConfig(path);
}

test("gateway launchers default independently per runtime and are internal", async () => {
  const config = await load({ models: [{ ...claude, launcher: { bin: "injected", args: [] } }, codex, direct] });
  expect(config.models[0]!.launcher).toEqual({ bin: "ori", args: ["claude"] });
  expect(config.models[1]!.launcher).toEqual({ bin: "ori", args: ["codex"] });
  expect(config.models[2]!.launcher).toBeUndefined();
});

test("gateway bins expand home and empty wrapper args remain empty", async () => {
  const config = await load({ gateways: { openrouter: { claude: { bin: "~/wrapper", args: [] }, codex: { args: ["custom", "codex"] } } } });
  expect(config.models[0]!.launcher).toEqual({ bin: join(homedir(), "wrapper"), args: [] });
  expect(config.models[1]!.launcher).toEqual({ bin: "ori", args: ["custom", "codex"] });
  const defaults = await load({ gateways: { openrouter: { claude: { bin: "custom" } } } });
  expect(defaults.models[0]!.launcher).toEqual({ bin: "custom", args: ["claude"] });
  expect(defaults.models[1]!.launcher).toEqual({ bin: "ori", args: ["codex"] });
});

test("grok gateway configurations fail load", async () => {
  await expect(load({ models: [{ ...claude, runtime: "grok" }, direct], roles: { supervisor: "direct", agent: "gateway", summary: "direct" } })).rejects.toThrow(/openrouter gateway.*grok/);
});
for (const role of ["supervisor", "projection"] as const) {
  test(`gateway models can serve the ${role} role`, async () => {
    const config = await load({ roles: { supervisor: "direct", agent: "direct", summary: "direct", [role]: "gateway" } });
    expect(config.roles[role]).toEqual(["gateway"]);
  });
  test(`grok models cannot serve the ${role} role`, async () => {
    await expect(load({ models: [{ ...direct, key: "grok", runtime: "grok" }, direct], roles: { supervisor: "direct", agent: "direct", summary: "direct", [role]: "grok" } }))
      .rejects.toThrow(new RegExp(`roles\\.${role}.*grok runtime`));
  });
}

for (const [name, resolve] of [["connector", resolveConnectorModel], ["publisher", publishModel], ["screenshot", screenshotModel]] as const) {
  test(`${name} default skips gateways and explicit gateway models are refused`, async () => {
    const config = await load();
    expect(resolve(config).key).toBe("direct");
    expect(() => resolve(config, "gateway")).toThrow(/gateway/);
  });
}

test("missing gateway launcher fails runner preflight before any runtime probes", async () => {
  const config = await load({ gateways: { openrouter: { claude: { bin: "/missing/ori-wrapper", args: [] } } } });
  expect(() => computePreflight(config, config.models[0]!)).toThrow(/\/missing\/ori-wrapper.*install ori \(OpenRouter's CLI\) and run `ori login`/);
});

test("gateway preflight still checks the underlying runtime version without running its launcher", async () => {
  const { chmodSync, existsSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "tack-gateway-version-")); dirs.push(dir);
  const bin = join(dir, "claude"), launcher = join(dir, "wrapper"), touched = join(dir, "touched");
  writeFileSync(bin, "#!/bin/sh\necho 'claude 1.0.0'\n");
  writeFileSync(launcher, `#!/bin/sh\ntouch '${touched}'\n`);
  chmodSync(bin, 0o755); chmodSync(launcher, 0o755);
  const config = await load({ runtimes: { claude: { bin, version: "2.0.0", versionPolicy: "strict" } }, gateways: { openrouter: { claude: { bin: launcher, args: [] } } } });
  expect(() => computePreflight(config, config.models[0]!)).toThrow(/2\.0\.0/);
  expect(existsSync(touched)).toBe(false);
});


test("a gateway claude model does not select the artifact publisher by default", async () => {
  const which = spyOn(Bun, "which").mockReturnValue(null);
  try {
    const config = await load({ models: [claude, { ...direct, runtime: "codex" }], roles: { supervisor: "direct", agent: "gateway", summary: "direct" } });
    expect(config.projections?.defaultConnection).toBe("local");
  } finally { which.mockRestore(); }
});
