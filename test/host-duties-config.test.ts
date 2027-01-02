import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/load";

const load = async (hosts: string) => {
  const dir = mkdtempSync(join(tmpdir(), "tack-duties-"));
  try {
    const path = join(dir, "config.ts");
    writeFileSync(path, `export default { models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }], roles: { supervisor: "a", summary: "a" }, personas: [{ name: "builder", description: "Build", model: "a", runtime: "claude", permissions: {} }, { name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } }], hosts: [${hosts}] }`);
    return await loadConfig(path);
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test("duties on the first host default both flags to false when omitted", async () => {
  expect((await load(`{ name: "box", ssh: "box", duties: {} }`)).hosts?.[0]?.duties).toEqual({ github: false, monitor: false, watch: false });
  expect((await load(`{ name: "box", ssh: "box" }`)).hosts?.[0]?.duties).toBeUndefined();
});

test("duties on the first host are accepted", async () => {
  expect((await load(`{ name: "box", ssh: "box", duties: { github: true } }`)).hosts?.[0]?.duties).toEqual({ github: true, monitor: false, watch: false });
});

test("duties on a host other than the first are rejected with a clear message", async () => {
  await expect(load(`{ name: "box", ssh: "box" }, { name: "other", ssh: "other", duties: { github: true } }`)).rejects.toThrow("hosts.other.duties is only supported on the first entry in hosts");
});

test("unknown duties keys are rejected", async () => {
  await expect(load(`{ name: "box", ssh: "box", duties: { jira: true } }`)).rejects.toThrow();
});

test("watch duties are opt-in and restricted to the first host", async () => {
  expect((await load(`{ name: "box", ssh: "box", duties: { watch: true } }`)).hosts?.[0]?.duties?.watch).toBe(true);
  await expect(load(`{ name: "box", ssh: "box" }, { name: "other", ssh: "other", duties: { watch: true } }`)).rejects.toThrow("hosts.other.duties is only supported on the first entry in hosts");
});
