import { mock, spyOn } from "bun:test";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, resolve, sep } from "node:path";

const RUNTIME_BINS = new Set(["claude", "codex", "grok", "gh"]);

const scratchRoots = [...new Set([tmpdir(), realpathSync(tmpdir()), "/tmp", "/private/tmp"])].map((p) => (p.endsWith(sep) ? p : p + sep));

/** Throws when a test is about to exec a real runtime or GitHub CLI: a bare `claude`/`codex`/`grok`/`gh`, or an absolute path to one outside the scratch dirs. */
export function assertNotRealRuntime(command: unknown): void {
  if (typeof command !== "string") return;
  const name = basename(command);
  if (!RUNTIME_BINS.has(name)) return;
  const inScratch = isAbsolute(command) && scratchRoots.some((root) => resolve(command).startsWith(root));
  if (inScratch) return;
  throw new Error(`A test tried to execute the real "${command}". Point \`bin\` at an in-test fake or mock the runtime.`);
}

const cmdOf = (args: unknown[]): unknown => {
  const first = args[0];
  if (Array.isArray(first)) return first[0];
  if (first && typeof first === "object" && Array.isArray((first as { cmd?: unknown[] }).cmd)) return (first as { cmd: unknown[] }).cmd[0];
  return first;
};

export const guarded = <F extends (...args: any[]) => any>(fn: F): F => ((...args: any[]) => { assertNotRealRuntime(cmdOf(args)); return fn(...args); }) as F;

export function installRuntimeGuard(): void {
  const bunSpawn = Bun.spawn.bind(Bun);
  const bunSpawnSync = Bun.spawnSync.bind(Bun);
  spyOn(Bun, "spawn").mockImplementation(guarded(bunSpawn) as typeof Bun.spawn);
  spyOn(Bun, "spawnSync").mockImplementation(guarded(bunSpawnSync) as typeof Bun.spawnSync);
  const real = require("node:child_process") as typeof import("node:child_process");
  const originals = { ...real };
  const wrapped = {
    ...originals,
    spawn: guarded(originals.spawn),
    spawnSync: guarded(originals.spawnSync),
    execFile: guarded(originals.execFile),
    execFileSync: guarded(originals.execFileSync),
  };
  mock.module("node:child_process", () => wrapped);
}
