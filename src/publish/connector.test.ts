import { expect, test } from "bun:test";
import type { TackConfig } from "../config/schema";
import type { RunOptions } from "../runtimes/types";
import { runPublishTurn } from "./connector";

test("publish turns use the pre-gateway environment without Claude session variables", async () => {
  const names = ["TACK_PRE_GATEWAY_ENV", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"] as const;
  const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    Object.assign(process.env, {
      TACK_PRE_GATEWAY_ENV: JSON.stringify({ ANTHROPIC_BASE_URL: "user-url", USER_SETTING: "before", CLAUDECODE: "old-session" }),
      ANTHROPIC_BASE_URL: "gateway-url", ANTHROPIC_AUTH_TOKEN: "gateway-token",
      CLAUDECODE: "session", CLAUDE_CODE_ENTRYPOINT: "entry", CLAUDE_CODE_SSE_PORT: "1234",
    });
    let received: RunOptions | undefined;
    await runPublishTurn({ models: [], roles: {} } as unknown as TackConfig, "/tmp/page.md", "publish", { allowTools: ["Read"], inheritUserMcp: true, runner: async function* (opts) { received = opts; } });
    expect(received?.inheritUserMcp).toBe(true);
    expect(received?.baseEnv).toMatchObject({ ANTHROPIC_BASE_URL: "user-url", USER_SETTING: "before" });
    for (const name of ["ANTHROPIC_AUTH_TOKEN", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"]) expect(received?.baseEnv?.[name]).toBeUndefined();
  } finally {
    for (const name of names) original[name] === undefined ? delete process.env[name] : process.env[name] = original[name];
  }
});
