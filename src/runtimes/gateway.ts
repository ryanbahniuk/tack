import type { Model } from "../config/schema";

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
