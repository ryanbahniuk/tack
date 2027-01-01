import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TackConfig } from "../config/schema";
import { runtimeAuth } from "./auth";
import { ensureRuntimeInstalled, installLatestRuntime, installRuntime, isVerifyOnlyRuntime } from "./install";
import * as resolve from "./resolve";

let dir: string;
const mocks: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-grok-setup-")));
});
afterEach(() => {
  for (const m of mocks.splice(0)) m.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const config = (grok?: TackConfig["runtimes"]["grok"]) => ({ runtimes: { grok } }) as unknown as TackConfig;

/** Stubs the version probe: `installed` maps a binary to the `--version` it reports; anything else is not found. */
function stubVersions(installed: Record<string, string>) {
  const probed: string[] = [];
  mocks.push(spyOn(resolve, "runtimeVersion").mockImplementation((bin: string) => {
    probed.push(bin);
    const version = installed[bin];
    if (version === undefined) throw new Error(`Cannot run runtime binary "${bin}": not found`);
    return version;
  }));
  return probed;
}

describe("grok install is verify-only", () => {
  test("grok has no package to install", () => {
    expect(isVerifyOnlyRuntime("grok")).toBe(true);
    expect(isVerifyOnlyRuntime("claude")).toBe(false);
  });

  test("a missing unpinned grok is reported with a do-it-yourself hint, and only the version probe runs", () => {
    const probed = stubVersions({});
    for (const res of [ensureRuntimeInstalled(config(), "grok"), installRuntime(config(), "grok"), installLatestRuntime("grok")]) {
      expect(res.action).toBe("unpinned-missing");
      expect(res.message).toContain("install Grok Build yourself");
      expect(res.message).toContain("grok login");
    }
    expect(new Set(probed)).toEqual(new Set(["grok"]));
  });

  test("a missing pinned grok fails instead of installing the pin", () => {
    const probed = stubVersions({});
    const res = installRuntime(config({ version: "2.1.0" }), "grok");
    expect(res.action).toBe("failed");
    expect(res.message).toContain("pinned 2.1.0");
    expect(res.message).toContain("install Grok Build yourself");
    expect(new Set(probed)).toEqual(new Set(["grok"]));
  });

  test("an installed grok is present when it satisfies the pin and a mismatch otherwise, never upgraded", () => {
    const bin = "/opt/grok/bin/grok";
    const probed = stubVersions({ [bin]: "grok 2.1.0" });
    expect(ensureRuntimeInstalled(config({ bin, version: "2.1.0" }), "grok")).toMatchObject({ action: "present", bin, version: "grok 2.1.0" });
    expect(installRuntime(config({ bin, version: "2.2.0" }), "grok")).toMatchObject({ action: "mismatch" });
    expect(installRuntime(config({ bin }), "grok")).toMatchObject({ action: "present", bin });
    expect(new Set(probed)).toEqual(new Set([bin]));
  });
});

describe("runtimeVersion", () => {
  const fakeRun = (answers: Record<string, { status: number; stdout?: string }>) => {
    const tried: string[][] = [];
    const run = ((_bin: string, argv: string[]) => {
      tried.push(argv);
      const answer = answers[argv.join(" ")] ?? { status: 2 };
      return { status: answer.status, stdout: answer.stdout ?? "", stderr: "", error: undefined };
    }) as unknown as resolve.VersionProbe;
    return { run, tried };
  };

  test("falls back to `grok version` when --version isn't accepted", () => {
    const { run, tried } = fakeRun({ version: { status: 0, stdout: "grok 2.0.9\n" } });
    expect(resolve.runtimeVersion("grok-old-stub", "grok", run)).toBe("grok 2.0.9");
    expect(tried).toEqual([["--version"], ["version"]]);
  });

  test("never tries a positional argument for other runtimes", () => {
    const { run, tried } = fakeRun({ version: { status: 0, stdout: "should not run" } });
    expect(() => resolve.runtimeVersion("claude-ish-stub", "claude", run)).toThrow(/Cannot run runtime binary/);
    expect(tried).toEqual([["--version"]]);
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
