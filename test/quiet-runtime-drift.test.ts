import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardChildEnv } from "../src/cli/dashboard";
import type { TackConfig } from "../src/config/schema";
import { QUIET_RUNTIME_DRIFT_ENV, quietRuntimeDriftWarnings, resolveRuntime } from "../src/runtimes/resolve";

let dir: string;
let previous: string | undefined;

beforeEach(() => {
  previous = process.env[QUIET_RUNTIME_DRIFT_ENV];
  delete process.env[QUIET_RUNTIME_DRIFT_ENV];
  dir = mkdtempSync(join(tmpdir(), "tack-drift-"));
});

afterEach(() => {
  if (previous === undefined) delete process.env[QUIET_RUNTIME_DRIFT_ENV];
  else process.env[QUIET_RUNTIME_DRIFT_ENV] = previous;
  rmSync(dir, { recursive: true, force: true });
});

function script(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function drifted(version: string, versionPolicy?: "strict"): TackConfig {
  const bin = script("claude", "echo 2.0.0");
  return { runtimes: { claude: { bin, version, versionPolicy } } } as unknown as TackConfig;
}

describe("runtime version drift", () => {
  test("warns a direct CLI invocation", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(resolveRuntime(drifted("1.0.1"), "claude").satisfied).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("is silent once quieted, while still reporting the unsatisfied pin", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      quietRuntimeDriftWarnings();
      expect(resolveRuntime(drifted("1.0.2"), "claude")).toMatchObject({ satisfied: false, policy: "warn" });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("still throws under the strict policy, quieted or not", () => {
    const config = drifted("1.0.3", "strict");
    expect(() => resolveRuntime(config, "claude")).toThrow("runtime version drift");
    quietRuntimeDriftWarnings();
    expect(() => resolveRuntime(config, "claude")).toThrow("runtime version drift");
  });
});

describe("dashboard child env", () => {
  test("self-command launches stay quiet", () => {
    quietRuntimeDriftWarnings();
    for (const kind of ["create", "resume", "ops", "screenshot", "follow"] as const)
      expect(dashboardChildEnv(kind)[QUIET_RUNTIME_DRIFT_ENV]).toBe("1");
  });

  test("editors and pagers handed to the human warn again for typed tack commands", () => {
    quietRuntimeDriftWarnings();
    for (const kind of ["config", "edit", "output"] as const) {
      expect(dashboardChildEnv(kind)).not.toHaveProperty(QUIET_RUNTIME_DRIFT_ENV);
      expect(dashboardChildEnv(kind).PATH).toBe(process.env.PATH);
    }
    expect(process.env[QUIET_RUNTIME_DRIFT_ENV]).toBe("1");
  });
});

/** Runs `code` in a child whose PATH resolves `tmux` to a recorder. */
function recordTmux(code: string, quiet: boolean): string[] {
  const log = join(dir, "calls");
  writeFileSync(log, "");
  script("tmux", `case "$3" in
  has-session) exit 1 ;;
  new-session) echo "server:\${${QUIET_RUNTIME_DRIFT_ENV}-unset}" >> "$TACK_CAPTURE"; printf '%s\\n' "$@" >> "$TACK_CAPTURE" ;;
esac`);
  const env: Record<string, string | undefined> = { ...process.env, PATH: `${dir}:${process.env.PATH}`, TACK_HOME: dir, TACK_CAPTURE: log };
  if (quiet) env[QUIET_RUNTIME_DRIFT_ENV] = "1";
  const tmux = JSON.stringify(join(import.meta.dir, "../src/session/tmux.ts"));
  const result = Bun.spawnSync([process.execPath, "-e", `import * as tmux from ${tmux}; ${code}`], { env, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  return readFileSync(log, "utf8").trim().split("\n");
}

describe("tmux panes", () => {
  const supervisor = `tmux.tmuxEnsureSession("ses_x", "/work", { command: "claude", args: [] });`;

  test("a supervisor started by the dashboard gets the variable in its pane, not the server", () => {
    const calls = recordTmux(supervisor, true);
    expect(calls[0]).toBe("server:unset");
    expect(calls).toContain(`${QUIET_RUNTIME_DRIFT_ENV}=1`);
    expect(calls[calls.indexOf(`${QUIET_RUNTIME_DRIFT_ENV}=1`) - 1]).toBe("env");
  });

  test("a supervisor started from a plain terminal is not quieted", () => {
    expect(recordTmux(supervisor, false).join("\n")).not.toContain(`${QUIET_RUNTIME_DRIFT_ENV}=`);
  });

  test("a workspace shell opened from the dashboard is not quieted", () => {
    const calls = recordTmux(`tmux.tmuxEnsureWorkspaceSession("agt_x", "/work", {}, "/bin/sh");`, true);
    expect(calls[0]).toBe("server:unset");
    expect(calls.join("\n")).not.toContain(`${QUIET_RUNTIME_DRIFT_ENV}=`);
  });
});
