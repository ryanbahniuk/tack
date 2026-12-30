import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareConfigChange } from "../src/config/mutate";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("only human and Ops contexts can prepare edits to monitor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-persona-protection-"));
  dirs.push(dir);
  const path = join(dir, "config.ts");
  writeFileSync(path, `export default {
    models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }],
    roles: { supervisor: "a", summary: "a" },
    personas: [
      { name: "builder", description: "Build", model: "a", runtime: "claude", permissions: {} },
      { name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } },
    ],
  };`);
  const changes = [{ op: "set" as const, path: ["personas", "monitor", "description"], value: "Watch" }];
  for (const actor of ["worker", "supervisor"] as const)
    await expect(prepareConfigChange(path, changes, actor)).rejects.toThrow("Only the human or Ops can edit the monitor persona");
  for (const actor of ["human", "ops"] as const)
    expect((await prepareConfigChange(path, changes, actor)).after).toContain('"Watch"');
});
