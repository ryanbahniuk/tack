import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isAlive } from "../process/self";
import { dashboardDir, writeAtomic } from "./state";
import type { ViewName } from "./views";
import type { Launch } from "./launch";

export type DashboardRequest = { kind: "quit" } | { kind: "handoff"; launch: Launch; from: ViewName };

const marker = (pid: number, dir: string) => join(dir, `client-${pid}`);
const requestPath = (pid: number, dir: string) => join(dir, `request-${pid}.json`);

export function registerLauncherClient(pid: number, dir = dashboardDir()): void {
  mkdirSync(dir, { recursive: true });
  rmSync(requestPath(pid, dir), { force: true });
  writeFileSync(marker(pid, dir), "");
}

export function unregisterLauncherClient(pid: number, dir = dashboardDir()): void {
  rmSync(marker(pid, dir), { force: true });
}

export function isLauncherClient(pid: number, dir = dashboardDir()): boolean {
  return existsSync(marker(pid, dir));
}

export function launcherAlive(dir = dashboardDir()): boolean {
  try {
    return readdirSync(dir).some((name) => name.startsWith("client-") && isAlive(Number(name.slice("client-".length))));
  } catch {
    return false;
  }
}

export function writeRequest(pid: number, request: DashboardRequest, dir = dashboardDir()): void {
  mkdirSync(dir, { recursive: true });
  writeAtomic(requestPath(pid, dir), JSON.stringify(request));
}

export function takeRequest(pid: number, dir = dashboardDir()): DashboardRequest | undefined {
  try {
    const request = JSON.parse(readFileSync(requestPath(pid, dir), "utf8")) as DashboardRequest;
    rmSync(requestPath(pid, dir), { force: true });
    return request;
  } catch {
    return undefined;
  }
}
