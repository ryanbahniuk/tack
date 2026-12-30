import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./load";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function load(roles: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-grok-config-")));
  dirs.push(dir);
  const path = join(dir, "config.ts");
  writeFileSync(
    path,
    `export default {
  models: [
    { key: "opus", provider: "anthropic", name: "Opus", version: "5", runtime: "claude", id: "claude-opus-5" },
    { key: "grok", provider: "xai", name: "Grok", version: "4.7", runtime: "grok", id: "grok-4.7" },
  ],
  roles: ${roles},
  personas: [{ name: "monitor", description: "Monitor", model: "opus", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "opus", runtime: "claude", permissions: { access: "write" } }],
};
`,
  );
  return loadConfig(path);
}

test("grok is accepted for the headless agent and summary roles", async () => {
  const config = await load(`{ supervisor: "opus", agent: "grok", summary: "grok" }`);
  expect(config.personas.find(p => p.name === "builder")?.model).toEqual(["grok"]);
  expect(config.runtimes.grok).toBeUndefined();
});

test("grok on the supervisor role is rejected because its attended hooks are claude-only", async () => {
  await expect(load(`{ supervisor: ["opus", "grok"], agent: "opus", summary: "opus", projection: "opus" }`)).rejects.toThrow(
    /roles\.supervisor = "grok" uses the grok runtime.*headless runs only.*attended hooks/,
  );
});

test("grok on the projection role is rejected, including when projection inherits the supervisor pin", async () => {
  await expect(load(`{ supervisor: "opus", agent: "opus", summary: "opus", projection: "grok" }`)).rejects.toThrow(/roles\.projection = "grok"/);
  await expect(load(`{ supervisor: "grok", agent: "opus", summary: "opus" }`)).rejects.toThrow(/roles\.supervisor = "grok"/);
});
