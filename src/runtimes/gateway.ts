import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import type { Model } from "../config/schema";
import { selfCommand } from "../process/self";
import type { InteractiveSpec } from "./types";

const MIN_ORI_VERSION = [0, 15, 6] as const;

type VersionRun = (bin: string, args: string[]) => { status: number | null; stdout: string };

const runVersion: VersionRun = (bin, args) => spawnSync(bin, args, { encoding: "utf8", timeout: 5_000 });

export function checkGatewaySupervisor(model: Model, run: VersionRun = runVersion): void {
  if (!model.gateway || model.runtime !== "claude") return;
  const bin = model.launcher?.bin ?? "ori";
  if (basename(bin) !== "ori") return;
  const result = run(bin, ["--version"]);
  const found = result.status === 0 ? oriVersion(result.stdout) : undefined;
  if (!found) {
    throw new Error(`Couldn't read the ori version from \`${bin} --version\`; run \`ori --version\` to check it, or \`ori update\`.`);
  }
  const parts = found.split(/[-+]/)[0]!.split(".").map(Number);
  const differs = MIN_ORI_VERSION.findIndex((min, i) => parts[i] !== min);
  if (differs >= 0 && parts[differs]! < MIN_ORI_VERSION[differs]!) {
    throw new Error(`Supervisor model "${model.key}" uses the openrouter gateway, which needs ori ≥ ${MIN_ORI_VERSION.join(".")} so Tack's --settings (hooks and permissions) reach Claude; found ${found}. Run \`ori update\`.`);
  }
}

function oriVersion(stdout: string): string | undefined {
  try {
    const version: unknown = JSON.parse(stdout)?.data?.version;
    return typeof version === "string" && /^\d+\.\d+\.\d+([-+]|$)/.test(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

export function gatewayCommand(model: Model, bin: string, args: string[]): string[] {
  if (!model.launcher) return [bin, ...args];
  return [model.launcher.bin, ...model.launcher.args, "--model", model.id,
    ...(model.effort ? ["--reasoning-effort", model.effort] : []), "--", ...args];
}

export const PRE_GATEWAY_ENV = "TACK_PRE_GATEWAY_ENV";

const GATEWAY_VARS = new Set([
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK",
  "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
  "ENABLE_TOOL_SEARCH",
]);
const isGatewayVar = (name: string) => name.startsWith("ANTHROPIC_") || GATEWAY_VARS.has(name);

type Env = Record<string, string | undefined>;
const CLAUDE_SESSION_VARS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"];

export function preGatewayEnv(env: Env = process.env): string {
  return env[PRE_GATEWAY_ENV] ?? JSON.stringify(Object.fromEntries(Object.entries(env).filter(([name]) => name !== PRE_GATEWAY_ENV)));
}

export function restorePreGatewayEnv(env: Env = process.env): void {
  const marker = env[PRE_GATEWAY_ENV];
  if (marker === undefined) return;
  let saved: unknown;
  try { saved = JSON.parse(marker); } catch { return; }
  if (!saved || typeof saved !== "object") return;
  for (const name of Object.keys(env)) if (isGatewayVar(name)) delete env[name];
  for (const [name, value] of Object.entries(saved)) {
    if (isGatewayVar(name) && typeof value === "string") env[name] = value;
  }
}

export function freshAgentEnv(env: Env = process.env): Env {
  const marker = env[PRE_GATEWAY_ENV];
  if (marker !== undefined) {
    try {
      const saved: unknown = JSON.parse(marker);
      if (saved && typeof saved === "object" && !Array.isArray(saved)) {
        const fresh: Env = {};
        for (const [name, value] of Object.entries(saved)) {
          if (name !== PRE_GATEWAY_ENV && typeof value === "string") fresh[name] = value;
        }
        for (const [name, value] of Object.entries(env)) {
          if (name.startsWith("TACK_") && name !== PRE_GATEWAY_ENV) fresh[name] = value;
        }
        for (const name of CLAUDE_SESSION_VARS) delete fresh[name];
        return fresh;
      }
    } catch {}
  }
  const fresh = { ...env };
  delete fresh[PRE_GATEWAY_ENV];
  for (const name of CLAUDE_SESSION_VARS) delete fresh[name];
  return fresh;
}

export function gatewayEnv(model: Model, env?: Record<string, string>): Record<string, string> | undefined {
  if (!model.launcher) return env;
  return { ...env, [PRE_GATEWAY_ENV]: preGatewayEnv({ ...process.env, ...env }) };
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export function launchArgv(spec: InteractiveSpec, snapshot = selfCommand(["__pre-gateway-env"])): string[] {
  // Captured inside the launched process: a tmux pane has the tmux server's env, not
  // ours, and passing the values as arguments would expose API keys in `ps`.
  const read = [snapshot.command, ...snapshot.args].map(shellQuote).join(" ");
  return ["/bin/sh", "-c", `${PRE_GATEWAY_ENV}="$(${read})"; export ${PRE_GATEWAY_ENV}; exec "$@"`, "sh", spec.command, ...spec.args];
}

export function checkGatewayLauncher(model: Model): void {
  if (!model.gateway) return;
  const bin = model.launcher?.bin ?? "ori";
  if (!Bun.which(bin)) throw new Error(`Gateway launcher "${bin}" is not executable or on PATH; install ori (OpenRouter's CLI) and run \`ori login\`.`);
}

export function gatewayAuth(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENROUTER_API_KEY?.trim() ? "signed-in (OPENROUTER_API_KEY)" : "unknown — run `ori login` if runs fail auth";
}
