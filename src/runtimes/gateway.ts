import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import type { Model } from "../config/schema";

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

export function checkGatewayLauncher(model: Model): void {
  if (!model.gateway) return;
  const bin = model.launcher?.bin ?? "ori";
  if (!Bun.which(bin)) throw new Error(`Gateway launcher "${bin}" is not executable or on PATH; install ori (OpenRouter's CLI) and run \`ori login\`.`);
}

export function gatewayAuth(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENROUTER_API_KEY?.trim() ? "signed-in (OPENROUTER_API_KEY)" : "unknown — run `ori login` if runs fail auth";
}
