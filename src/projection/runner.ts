import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { TackConfig } from "../config/schema";
import { LOGS_DIR } from "../paths";
import { selfInvocation } from "../process/self";
import { createProjection, publishProjection, refreshProjection, type ProjectionResult } from "./index";

export type ProjectionRun =
  | { action: "create"; sessionId: string; connection: string }
  | { action: "refresh"; sessionId: string; projectionId: string; force?: boolean }
  | { action: "publish"; sessionId: string; projectionId: string };

export function projectionRunArgs(run: ProjectionRun): string[] {
  if (run.action === "create") return [run.action, run.sessionId, run.connection];
  return [run.action, run.projectionId, ...(run.action === "refresh" && run.force ? ["--force"] : [])];
}

export function executeProjectionRun(config: TackConfig, [action, id, extra]: string[]): Promise<ProjectionResult> {
  if (action === "create") return createProjection(config, id!, { connection: extra });
  if (action === "refresh") return refreshProjection(config, id!, { force: extra === "--force" });
  if (action === "publish") return publishProjection(config, id!);
  throw new Error(`unknown projection action ${action}`);
}

/** Detached and best-effort, so the dashboard remains responsive. */
export function spawnProjectionRun(run: ProjectionRun): void {
  try {
    mkdirSync(join(LOGS_DIR, run.sessionId), { recursive: true });
    const fd = openSync(join(LOGS_DIR, run.sessionId, "projection.runner.log"), "a");
    const { command, args } = selfInvocation();
    const child = spawn(command, [...args, "__projection-run", ...projectionRunArgs(run)], { detached: true, stdio: ["ignore", fd, fd], env: process.env });
    child.on("error", () => {}); child.unref();
  } catch { /* Best effort; failures are logged by the runner. */ }
}
