import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TackConfig } from "../config/schema";
import { runtimeAuth } from "./auth";
import { ensureRuntimeInstalled, installLatestRuntime, installRuntime, isVerifyOnlyRuntime } from "./install";
import { forgetRuntimeVersion, runtimeVersion } from "./resolve";

let dir: string;
let marker: string;
const savedPath = process.env.PATH;

function script(name: string, body: string): string {
  const path = join(dir, "bin", name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-grok-setup-")));
  mkdirSync(join(dir, "bin"));
  marker = join(dir, "installer-ran");
  // Any attempt to install through a package manager or a piped shell installer
  // leaves a marker behind.
  for (const tool of ["bun", "npm", "curl", "bash"]) script(tool, `: > "${marker}"; exit 1`);
  process.env.PATH = join(dir, "bin");
  forgetRuntimeVersion("grok");
});
afterEach(() => {
  process.env.PATH = savedPath;
  forgetRuntimeVersion("grok");
  rmSync(dir, { recursive: true, force: true });
});

const config = (grok?: TackConfig["runtimes"]["grok"]) => ({ runtimes: { grok } }) as unknown as TackConfig;

describe("grok install is verify-only", () => {
  test("grok has no package to install", () => {
    expect(isVerifyOnlyRuntime("grok")).toBe(true);
    expect(isVerifyOnlyRuntime("claude")).toBe(false);
  });

  test("a missing unpinned grok is reported with a do-it-yourself hint, and nothing is installed", () => {
    for (const res of [ensureRuntimeInstalled(config(), "grok"), installRuntime(config(), "grok"), installLatestRuntime("grok")]) {
      expect(res.action).toBe("unpinned-missing");
      expect(res.message).toContain("install Grok Build yourself");
      expect(res.message).toContain("grok login");
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("a missing pinned grok fails instead of installing the pin", () => {
    const res = installRuntime(config({ version: "2.1.0" }), "grok");
    expect(res.action).toBe("failed");
    expect(res.message).toContain("pinned 2.1.0");
    expect(res.message).toContain("install Grok Build yourself");
    expect(existsSync(marker)).toBe(false);
  });

  test("an installed grok is present when it satisfies the pin and a mismatch otherwise, never upgraded", () => {
    const bin = script("my-grok", 'echo "grok 2.1.0"');
    expect(ensureRuntimeInstalled(config({ bin, version: "2.1.0" }), "grok")).toMatchObject({ action: "present", bin, version: "grok 2.1.0" });
    expect(installRuntime(config({ bin, version: "2.2.0" }), "grok")).toMatchObject({ action: "mismatch" });
    expect(installRuntime(config({ bin }), "grok")).toMatchObject({ action: "present", bin });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("runtimeVersion", () => {
  test("falls back to `grok version` when --version isn't accepted", () => {
    const bin = script("grok-old", '[ "$1" = "version" ] && { echo "grok 2.0.9"; exit 0; }; exit 2');
    expect(runtimeVersion(bin, "grok")).toBe("grok 2.0.9");
  });

  test("never tries a positional argument for other runtimes", () => {
    const bin = script("claude-ish", '[ "$1" = "version" ] && { echo "should not run"; exit 0; }; exit 2');
    expect(() => runtimeVersion(bin, "claude")).toThrow(/Cannot run runtime binary/);
  });
});

describe("grok auth", () => {
  test("XAI_API_KEY counts as signed in", () => {
    expect(runtimeAuth("grok", { XAI_API_KEY: "xai-test" }, join(dir, "nohome"))).toEqual({ state: "signed-in", detail: "XAI_API_KEY set" });
  });

  test("a stored grok login counts as signed in", () => {
    const home = join(dir, ".grok");
    mkdirSync(home);
    writeFileSync(join(home, "auth.json"), "{}");
    expect(runtimeAuth("grok", {}, home).state).toBe("signed-in");
  });

  test("otherwise unknown, with a grok login nudge", () => {
    const auth = runtimeAuth("grok", { XAI_API_KEY: "  " }, join(dir, "nohome"));
    expect(auth.state).toBe("unknown");
    expect(auth.detail).toContain("grok login");
  });
});
