import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeRuntime } from "./claude";
import { CodexRuntime } from "./codex";
import { freshAgentEnv, gatewayEnv, launchArgv, PRE_GATEWAY_ENV, preGatewayEnv, restorePreGatewayEnv } from "./gateway";
import type { RunOptions } from "./types";
import { withoutQuietWarnings } from "../util/quiet-warnings";
import { tmuxEnsureWorkspaceSession } from "../session/tmux";
import type { Model } from "../config/schema";

const dirs: string[] = [];
delete process.env[PRE_GATEWAY_ENV];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temp() { const dir = mkdtempSync(join(tmpdir(), "tack-gateway-env-")); dirs.push(dir); return dir; }

test("restore puts back the human's values, removes gateway additions and retains the marker", () => {
  const human = { ANTHROPIC_API_KEY: "mine", ENABLE_TOOL_SEARCH: "false", PATH: "/bin" };
  const env: Record<string, string | undefined> = {
    ...human,
    [PRE_GATEWAY_ENV]: preGatewayEnv(human),
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_BASE_URL: "https://gateway.example",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "routed",
    CLAUDE_CODE_SUBAGENT_MODEL: "routed",
    CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK: "1",
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
    ENABLE_TOOL_SEARCH: "true",
    PATH: "/changed",
  };
  restorePreGatewayEnv(env);
  expect(env).toEqual({ ...human, PATH: "/changed", [PRE_GATEWAY_ENV]: preGatewayEnv(human) });
});

test("without a marker the human's own gateway variables are untouched", () => {
  const env = { ANTHROPIC_BASE_URL: "https://mine.example", ANTHROPIC_API_KEY: "mine" };
  const before = { ...env };
  restorePreGatewayEnv(env);
  expect(env).toEqual(before);
});

test("an unreadable marker leaves the environment unchanged", () => {
  const env = { [PRE_GATEWAY_ENV]: "", ANTHROPIC_BASE_URL: "https://mine.example" };
  restorePreGatewayEnv(env);
  expect(env as object).toEqual({ [PRE_GATEWAY_ENV]: "", ANTHROPIC_BASE_URL: "https://mine.example" });
});

for (const kind of ["claude", "codex"] as const) {
  for (const gateway of [false, true]) {
    test(`${kind} ${gateway ? "gateway launches carry" : "direct launches omit"} the marker`, async () => {
      const dir = temp(), bin = join(dir, "bin"), seen = join(dir, "seen");
      writeFileSync(bin, `#!/bin/sh\nprintf %s "\${${PRE_GATEWAY_ENV}-unset}" > '${seen}'\n`);
      chmodSync(bin, 0o755);
      const model: Model = { key: "m", name: "M", provider: "p", version: "1", runtime: kind, id: "m",
        ...(gateway ? { gateway: "openrouter" as const, launcher: { bin, args: [] } } : {}) };
      const runtime = kind === "claude" ? new ClaudeRuntime() : new CodexRuntime();
      const opts: RunOptions = { model, bin, prompt: "p", cwd: dir, logPath: join(dir, "log"), readOnly: true, env: { ANTHROPIC_BASE_URL: "https://mine.example" } };
      for await (const _ of runtime.run(opts));
      const marker = readFileSync(seen, "utf8");
      if (gateway) expect(JSON.parse(marker).ANTHROPIC_BASE_URL).toBe("https://mine.example");
      else expect(marker).toBe("unset");
      expect(runtime.interactiveCommand(opts).gateway ?? false).toBe(gateway);
    });
  }
}

test("interactive gateway launches capture the marker inside the launched process, not in argv", () => {
  const spec = { command: "/bin/sh", args: ["-c", `printf %s "$${PRE_GATEWAY_ENV}"`], gateway: true };
  const argv = launchArgv(spec, { command: "/bin/sh", args: ["-c", `printf %s "it's $ANTHROPIC_API_KEY"`] });
  expect(argv.join(" ")).not.toContain("secret");
  const result = spawnSync(argv[0]!, argv.slice(1), { env: { ANTHROPIC_API_KEY: "secret" }, encoding: "utf8" });
  expect(result.stdout).toBe("it's secret");
});

test("direct interactive launches are wrapped", () => {
  expect(launchArgv({ command: "claude", args: ["x"] }).slice(-2)).toEqual(["claude", "x"]);
  expect(launchArgv({ command: "claude", args: ["x"] })[0]).toBe("/bin/sh");
});

test("the CLI restores the environment before anything reads it", () => {
  const result = spawnSync(process.execPath, [join(import.meta.dir, "../../bin/tack.ts"), "__pre-gateway-env"], {
    env: { ...process.env, ANTHROPIC_BASE_URL: "https://gateway.example", [PRE_GATEWAY_ENV]: JSON.stringify({ ANTHROPIC_API_KEY: "mine" }) },
    encoding: "utf8",
  });
  expect(JSON.parse(result.stdout)).toEqual({ ANTHROPIC_API_KEY: "mine" });
});

test("under Bun, children see the restored environment only when env is passed explicitly", () => {
  const script = `
    import { restorePreGatewayEnv } from ${JSON.stringify(join(import.meta.dir, "gateway.ts"))};
    import { spawnSync } from "node:child_process";
    restorePreGatewayEnv();
    const argv = ["/bin/sh", "-c", 'printf %s "\${ANTHROPIC_BASE_URL-unset}"'];
    const node = spawnSync(argv[0], argv.slice(1), { env: process.env, encoding: "utf8" }).stdout;
    const bun = Bun.spawnSync(argv, { env: process.env }).stdout.toString();
    process.stdout.write(node + " " + bun);
  `;
  const result = spawnSync(process.execPath, ["-e", script], {
    env: { ...process.env, ANTHROPIC_BASE_URL: "https://gateway.example", [PRE_GATEWAY_ENV]: "{}" },
    encoding: "utf8",
  });
  expect(result.stdout).toBe("unset unset");
});

test("a tmux server started for a workspace gets the current environment, not the startup one", () => {
  const environments: unknown[] = [];
  const spawn = ((_cmd: string, args: string[], options: { env?: unknown }) => {
    if (args.includes("new-session")) environments.push(options.env);
    return { status: args.includes("has-session") ? 1 : 0 };
  }) as unknown as typeof spawnSync;
  tmuxEnsureWorkspaceSession("agt_env", "/work", {}, "/bin/sh", spawn);
  expect(environments).toEqual([withoutQuietWarnings()]);
});


test("fresh agents use the launch snapshot and current Tack variables", () => {
  const env = { [PRE_GATEWAY_ENV]: JSON.stringify({ HOME: "/human", ANTHROPIC_API_KEY: "human", TACK_OLD: "old", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SSE_PORT: "123" }),
    CLAUDE_CONFIG_DIR: "/gateway", OPENROUTER_API_KEY: "gateway", CLAUDECODE: "1", ANTHROPIC_BASE_URL: "gateway", TACK_OLD: "new", TACK_NEW: "yes" };
  expect(freshAgentEnv(env)).toEqual({ HOME: "/human", ANTHROPIC_API_KEY: "human", TACK_OLD: "new", TACK_NEW: "yes" });
});

test("without a snapshot fresh agents retain human auth and strip Claude session variables", () => {
  expect(freshAgentEnv({ ANTHROPIC_API_KEY: "human", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SSE_PORT: "1", CLAUDE_CONFIG_DIR: "/human" }))
    .toEqual({ ANTHROPIC_API_KEY: "human", CLAUDE_CONFIG_DIR: "/human" });
});

test("gateway launches retain the original snapshot", () => {
  const model: Model = { key: "m", provider: "p", name: "M", version: "1", runtime: "claude", id: "m", launcher: { bin: "ori", args: [] } };
  expect(gatewayEnv(model, { [PRE_GATEWAY_ENV]: '{"HOME":"original"}' })?.[PRE_GATEWAY_ENV]).toBe('{"HOME":"original"}');
});

test("restored markers reach a spawned Tack child", () => {
  const marker = JSON.stringify({ ANTHROPIC_API_KEY: "human" });
  const env: Record<string, string | undefined> = { ...process.env, [PRE_GATEWAY_ENV]: marker, ANTHROPIC_API_KEY: "gateway" };
  restorePreGatewayEnv(env);
  const child = spawnSync(process.execPath, [join(import.meta.dir, "../../bin/tack.ts"), "__pre-gateway-env"], { env, encoding: "utf8" });
  expect(child.stdout).toBe(marker);
});
