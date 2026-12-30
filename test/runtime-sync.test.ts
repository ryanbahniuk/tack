import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/load";
import { syncRuntimePins } from "../src/runtimes/sync";

const dirs: string[] = [];
const version = "2.1.356 (Claude Code)";

function fixture(pin?: string, policy: "warn" | "strict" = "warn") {
  const dir = mkdtempSync(join(tmpdir(), "tack-runtime-sync-"));
  dirs.push(dir);
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\necho '${version}'\n`);
  chmodSync(bin, 0o755);
  const path = join(dir, "config.ts");
  const settings = { bin, version: pin, versionPolicy: policy };
  writeFileSync(path, `export default ${JSON.stringify({
    models: [{ key: "a", provider: "test", name: "a", version: "1", runtime: "claude", id: "a" }],
    roles: { supervisor: "a", summary: "a" },
    personas: [{ name: "builder", description: "Build", model: "a", runtime: "claude", permissions: { access: "write", canOpenPr: true, network: "sandbox" } }, { name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } }],
    projects: [], runtimes: { claude: settings },
  })};\n`);
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("syncRuntimePins", () => {
  test("re-pins warn drift without emitting a warning", async () => {
    const path = fixture("2.1.340 (Claude Code)");
    const warn = spyOn(console, "warn");
    try {
      expect(await syncRuntimePins(await loadConfig(path), path, ["claude"])).toEqual({
        results: [{ kind: "claude", status: "pinned", version }], changed: true,
      });
      expect(warn).not.toHaveBeenCalled();
      expect((await loadConfig(path)).runtimes.claude?.version).toBe(version);
    } finally {
      warn.mockRestore();
    }
  });

  test("re-pins strict drift", async () => {
    const path = fixture("2.1.340 (Claude Code)", "strict");
    expect(await syncRuntimePins(await loadConfig(path), path, ["claude"])).toEqual({
      results: [{ kind: "claude", status: "pinned", version }], changed: true,
    });
    expect((await loadConfig(path)).runtimes.claude?.version).toBe(version);
  });

  test("skips an unpinned runtime", async () => {
    const path = fixture();
    const before = readFileSync(path, "utf8");
    expect(await syncRuntimePins(await loadConfig(path), path, ["claude"])).toEqual({
      results: [{ kind: "claude", status: "unpinned" }], changed: false,
    });
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("reports an already matching pin without changing the config", async () => {
    const path = fixture(version);
    const before = readFileSync(path, "utf8");
    expect(await syncRuntimePins(await loadConfig(path), path, ["claude"])).toEqual({
      results: [{ kind: "claude", status: "already", version }], changed: false,
    });
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});
