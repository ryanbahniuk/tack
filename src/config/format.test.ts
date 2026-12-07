import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatConfigFile } from "./format";
import { loadConfig } from "./load";
import { replaceTopLevelProperty } from "./edit";
import { STARTER_CONFIG } from "./starter";

const dirs: string[] = [];
function configFile(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "tack-format-"));
  dirs.push(dir);
  const path = join(dir, "config.ts");
  writeFileSync(path, source);
  return path;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("normalizes config TypeScript spacing", async () => {
  const path = configFile("export default {foo:'bar', nested:{value:1}}\n");
  expect(await formatConfigFile(path)).toEqual({ formatted: true });
  expect(readFileSync(path, "utf8")).toBe('export default { foo: "bar", nested: { value: 1 } };\n');
});

test("leaves already formatted bytes unchanged", async () => {
  const source = 'export default { foo: "bar" };\n';
  const path = configFile(source);
  expect(await formatConfigFile(path)).toEqual({ formatted: false });
  expect(readFileSync(path, "utf8")).toBe(source);
});

test("leaves invalid TypeScript untouched and returns an error", async () => {
  const source = "export default { foo: ;\n";
  const path = configFile(source);
  const result = await formatConfigFile(path);
  expect(result.formatted).toBe(false);
  expect(result.error).toBeTruthy();
  expect(readFileSync(path, "utf8")).toBe(source);
});

test("formatted starter config loads and supports top-level edits", async () => {
  const path = configFile(STARTER_CONFIG);
  expect((await formatConfigFile(path)).error).toBeUndefined();
  expect((await loadConfig(path)).models.length).toBeGreaterThan(0);
  const updated = replaceTopLevelProperty(readFileSync(path, "utf8"), "draftPrs", "false");
  writeFileSync(path, updated);
  expect((await loadConfig(path)).draftPrs).toBe(false);
});
