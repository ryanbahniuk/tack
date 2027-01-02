import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { TACK_HOME } from "../paths";
import { gateVerdict } from "../gate/check";

export interface BoxFlag {
  id: string;
  sessionId: string;
  agentId: string;
  reason: string;
  severity: string;
  excerpt: string;
  status: "pending" | "approved" | "stopped";
  createdAt: string;
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function flagsDir(sessionId: string, home: string): string {
  if (!identifier.test(sessionId)) throw new Error("Invalid run identifier");
  return join(home, "runs", sessionId, "flags");
}

function write(path: string, flag: BoxFlag): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(flag), { mode: 0o600 });
  renameSync(temporary, path);
}

/** The box-side flag store: one file per flag under the session's run directory. The box gate reads it, so a flagged box agent pauses without the laptop. */
export function createBoxFlag(input: Pick<BoxFlag, "sessionId" | "agentId" | "reason" | "severity"> & { excerpt?: string; id?: string }, home = TACK_HOME): BoxFlag {
  const dir = flagsDir(input.sessionId, home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const flag: BoxFlag = { id: input.id ?? `bflag_${randomUUID().slice(0, 8)}`, sessionId: input.sessionId, agentId: input.agentId, reason: input.reason, severity: input.severity, excerpt: input.excerpt ?? "", status: "pending", createdAt: new Date().toISOString() };
  if (!identifier.test(flag.id)) throw new Error("Invalid flag identifier");
  write(join(dir, `${flag.id}.json`), flag);
  return flag;
}

export function listBoxFlags(sessionId: string, home = TACK_HOME): BoxFlag[] {
  const dir = flagsDir(sessionId, home);
  if (!existsSync(dir)) return [];
  const flags: BoxFlag[] = [];
  for (const name of readdirSync(dir).filter(file => file.endsWith(".json"))) {
    try { flags.push(JSON.parse(readFileSync(join(dir, name), "utf8")) as BoxFlag); } catch {}
  }
  return flags.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function hasPendingBoxFlag(sessionId: string, agentId: string, home = TACK_HOME): boolean {
  return listBoxFlags(sessionId, home).some(flag => flag.agentId === agentId && flag.status === "pending");
}

export function decideBoxFlag(sessionId: string, flagId: string, decision: "approve" | "stop", home = TACK_HOME): BoxFlag | null {
  if (!identifier.test(flagId)) throw new Error("Invalid flag identifier");
  const path = join(flagsDir(sessionId, home), `${flagId}.json`);
  if (!existsSync(path)) return null;
  const flag = JSON.parse(readFileSync(path, "utf8")) as BoxFlag;
  if (flag.status !== "pending") return flag;
  flag.status = decision === "approve" ? "approved" : "stopped";
  write(path, flag);
  return flag;
}

export function boxGateCheck(raw: string, sessionId: string, agentId: string, home = TACK_HOME): { code: 0 | 2; message?: string } {
  return gateVerdict(raw, () => hasPendingBoxFlag(sessionId, agentId, home));
}
