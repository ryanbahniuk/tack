import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardChildEnv } from "../src/cli/dashboard";
import type { TackConfig } from "../src/config/schema";
import { resolveRuntime } from "../src/runtimes/resolve";
import { QUIET_WARNINGS_ENV, quietWarnings } from "../src/util/quiet-warnings";

let dir: string;
let previous: string | undefined;

beforeEach(() => {
  previous = process.env[QUIET_WARNINGS_ENV];
  delete process.env[QUIET_WARNINGS_ENV];
  dir = mkdtempSync(join(tmpdir(), "tack-drift-"));
});

afterEach(() => {
  if (previous === undefined) delete process.env[QUIET_WARNINGS_ENV];
  else process.env[QUIET_WARNINGS_ENV] = previous;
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
      quietWarnings();
      expect(resolveRuntime(drifted("1.0.2"), "claude")).toMatchObject({ satisfied: false, policy: "warn" });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("still throws under the strict policy, quieted or not", () => {
    const config = drifted("1.0.3", "strict");
    expect(() => resolveRuntime(config, "claude")).toThrow("runtime version drift");
    quietWarnings();
    expect(() => resolveRuntime(config, "claude")).toThrow("runtime version drift");
  });
});

describe("dashboard child env", () => {
  test("self-command launches stay quiet", () => {
    quietWarnings();
    for (const kind of ["create", "resume", "ops", "screenshot", "follow"] as const)
      expect(dashboardChildEnv(kind)[QUIET_WARNINGS_ENV]).toBe("1");
  });

  test("editors and pagers handed to the human warn again for typed tack commands", () => {
    quietWarnings();
    for (const kind of ["config", "edit", "output"] as const) {
      expect(dashboardChildEnv(kind)).not.toHaveProperty(QUIET_WARNINGS_ENV);
      expect(dashboardChildEnv(kind).PATH).toBe(process.env.PATH);
    }
    expect(process.env[QUIET_WARNINGS_ENV]).toBe("1");
  });
});

/** Runs `code` in a child whose PATH resolves `tmux` to a recorder. */
function recordTmux(code: string, quiet: boolean): string[] {
  const log = join(dir, "calls");
  writeFileSync(log, "");
  script("tmux", `case "$3" in
  has-session) exit 1 ;;
  new-session) echo "server:\${${QUIET_WARNINGS_ENV}-unset}" >> "$TACK_CAPTURE"; printf '%s\\n' "$@" >> "$TACK_CAPTURE" ;;
esac`);
  const env: Record<string, string | undefined> = { ...process.env, PATH: `${dir}:${process.env.PATH}`, TACK_HOME: dir, TACK_CAPTURE: log };
  if (quiet) env[QUIET_WARNINGS_ENV] = "1";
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
    expect(calls).toContain(`${QUIET_WARNINGS_ENV}=1`);
    expect(calls[calls.indexOf(`${QUIET_WARNINGS_ENV}=1`) - 1]).toBe("env");
  });

  test("a supervisor started from a plain terminal is not quieted", () => {
    expect(recordTmux(supervisor, false).join("\n")).not.toContain(`${QUIET_WARNINGS_ENV}=`);
  });

  test("a workspace shell opened from the dashboard is not quieted", () => {
    const calls = recordTmux(`tmux.tmuxEnsureWorkspaceSession("agt_x", "/work", {}, "/bin/sh");`, true);
    expect(calls[0]).toBe("server:unset");
    expect(calls.join("\n")).not.toContain(`${QUIET_WARNINGS_ENV}=`);
  });
});

describe("config warnings", () => {
  const base = {
    models: [
      { key: "claude", provider: "anthropic", name: "Opus", version: "5", runtime: "claude", id: "claude-opus-5" },
      { key: "codex", provider: "openai", name: "Codex", version: "1", runtime: "codex", id: "codex" },
    ],
    roles: { supervisor: "claude", summary: "claude" },
    personas: [
      { name: "builder", description: "Build", model: "claude", permissions: { access: "write" } },
      { name: "monitor", description: "Monitor", model: "claude", permissions: {} },
      { name: "fixer", description: "Fix", model: "claude", permissions: { access: "write" } },
    ],
    projects: [],
  };

  for (const [name, modify, message] of [
    ["ungated write persona", (config: typeof base) => { config.personas[0]!.model = "codex"; }, "run without the pre-action gate"],
    ["stale Claude pricing", (config: typeof base) => { Object.assign(config.models[0]!, { pricing: { inputPer1M: 15, outputPer1M: 75, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75 } }); }, "Stale Claude pricing"],
    ["deprecated Chrome path", (config: typeof base) => { Object.assign(config, { browser: { chromePath: "/chrome" } }); }, "browser.chromePath is ignored"],
    ["legacy agent role", (config: typeof base) => { Object.assign(config.roles, { agent: "claude" }); config.personas.shift(); }, "roles.agent is deprecated"],
  ] as const) {
    test(`${name} warns in a direct invocation and stays silent in the dashboard`, () => {
      const config = structuredClone(base);
      modify(config);
      const path = join(dir, "config.ts");
      writeFileSync(path, `export default ${JSON.stringify(config)};`);
      const modulePath = JSON.stringify(join(import.meta.dir, "../src/config/load.ts"));
      const command = `import { loadConfig } from ${modulePath}; await loadConfig(${JSON.stringify(path)});`;
      for (const quiet of [false, true]) {
        const env = { ...process.env };
        if (quiet) env[QUIET_WARNINGS_ENV] = "1";
        const result = Bun.spawnSync([process.execPath, "-e", command], { env, stdout: "pipe", stderr: "pipe" });
        expect(result.exitCode).toBe(0);
        const stderr = result.stderr.toString();
        if (quiet) expect(stderr).toBe("");
        else expect(stderr).toContain(message);
      }
    });
  }
});
