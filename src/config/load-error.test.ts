import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "./load";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function configFile(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "tack-config-error-")); dirs.push(dir);
  const path = join(dir, "config.ts");
  writeFileSync(path, source);
  return path;
}

test("schema issues identify their dotted path", async () => {
  const path = configFile('export default { projects: [{ name: 42 }] }');
  try {
    await loadConfig(path);
    throw new Error("expected invalid config");
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toStartWith(`Tack config at ${path} is invalid:\n`);
    expect((error as Error).message).toContain("projects.0.name:");
    expect((error as Error).message).not.toContain("\n    at ");
  }
});

test("syntax errors are reported as config errors", async () => {
  const path = configFile('export default { broken: ;');
  await expect(loadConfig(path)).rejects.toThrow(ConfigError);
  try { await loadConfig(path); } catch (error) {
    expect((error as Error).message).toStartWith(`Tack config at ${path} is invalid:\n  - (root): `);
    expect((error as Error).message).not.toContain("\n    at ");
  }
});

for (const args of [["projects", "list"], ["__run-agent", "test"], ["__title-session", "test"]]) {
  test(`CLI reports invalid config for ${args[0]}`, async () => {
    const path = configFile('export default { projects: [{ name: 42 }] }');
    const proc = Bun.spawn([process.execPath, "run", "bin/tack.ts", ...args], {
      env: { ...process.env, TACK_HOME: join(path, "..") }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toStartWith(`Tack config at ${path} is invalid:\n`);
    expect(stderr).toContain("projects.0.name:");
    expect(stderr).not.toMatch(/\n\s+at /);
  });
}
