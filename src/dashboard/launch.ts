import { selfCommand } from "../process/self";
import { withoutQuietRuntimeDrift } from "../runtimes/resolve";
import type { AgentRow } from "../db";

export type Launch =
  | { kind: "resume"; id: string; message?: string; host?: string }
  | { kind: "edit"; path: string; agentId: string }
  | { kind: "shell"; path: string; agentId: string }
  | { kind: "manual"; sessionId: string; project: string; prId?: string; primary?: boolean; open: "shell" | "edit" }
  | { kind: "projectionEdit"; projectionId: string }
  | { kind: "ops" }
  | { kind: "create"; host?: string }
  | { kind: "config" }
  | { kind: "output"; ref: string; title: string }
  | { kind: "follow"; agentId: string }
  | { kind: "screenshot"; sessionId: string; agentId: string };

export function screenshotAttachable(a: Pick<AgentRow, "workspace_type" | "status">): boolean {
  return a.workspace_type === "screenshot" && (a.status === "pending" || a.status === "running");
}

export function dashboardLaunchCommand(launch: Extract<Launch, { kind: "ops" | "create" | "resume" | "screenshot" | "projectionEdit" }>) {
  if (launch.kind === "projectionEdit") return selfCommand(["projection", "edit", launch.projectionId]);
  if (launch.kind === "ops") return selfCommand(["ops"]);
  if (launch.kind === "screenshot") return selfCommand(["session", "screenshot", launch.sessionId, "--attach", launch.agentId]);
  if (launch.kind === "create") return selfCommand(["session", "create", ...(launch.host ? ["--host", launch.host] : [])]);
  return selfCommand(["session", "resume", launch.id, ...(launch.host ? ["--host", launch.host] : []), ...(launch.message ? ["--message", launch.message] : [])]);
}

export function dashboardChildEnv(kind: Exclude<Launch["kind"], "manual" | "shell">): NodeJS.ProcessEnv {
  return kind === "config" || kind === "edit" || kind === "output" || kind === "projectionEdit" ? withoutQuietRuntimeDrift() : process.env;
}
