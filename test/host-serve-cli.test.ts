import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function tack(...args: string[]) {
  const home = join(realpathSync(mkdtempSync(join(tmpdir(), "tack-host-serve-"))), "tack");
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../bin/tack.ts"), ...args], {
    env: { ...process.env, TACK_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString(), configPath: join(home, "config.ts") };
}

describe("serve lives under the host group", () => {
  test("`tack host serve --check` reaches the serve handler, which requires a config", () => {
    const result = tack("host", "serve", "--check");
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(`No config at ${result.configPath}. Run \`tack init\` first.`);
  });

  test("`tack host serve stop` with nothing running exits 0 and says not running", () => {
    const result = tack("host", "serve", "stop");
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("not running");
  });

  test("`tack host serve status` with nothing running exits 1", () => {
    const result = tack("host", "serve", "status");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("not running");
  });

  test("top-level `tack serve` is no longer a command", () => {
    const result = tack("serve", "--check");
    expect(result.exitCode).not.toBe(0);
    expect(result.output).not.toContain("No config at");
    expect(result.output).toContain("Unknown command");
  });
});
