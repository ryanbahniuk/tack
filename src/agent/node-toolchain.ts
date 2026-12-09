import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

function firstLine(path: string): string | null {
  try { return readFileSync(path, "utf8").split("\n")[0]!.split("#")[0]!.trim(); }
  catch { return null; }
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); }
  catch { return false; }
}

export function resolveNvmNodeBin(worktree: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): { version: string; bin: string } | null {
  const nvmDir = env.NVM_DIR || join(home, ".nvm");
  const installed = join(nvmDir, "versions", "node");
  let versions: string[];
  try { versions = readdirSync(installed).filter((v) => /^v\d+\.\d+\.\d+$/.test(v) && isDirectory(join(installed, v))); }
  catch { return null; }
  let spec = firstLine(join(worktree, ".nvmrc")) ?? firstLine(join(worktree, ".node-version")) ?? "default";
  for (let hops = 0; ; hops++) {
    if (!spec || !/^[a-zA-Z0-9*/._-]+$/.test(spec) || spec.split("/").some((part) => part === ".." || !part)) return null;
    const alias = firstLine(join(nvmDir, "alias", spec));
    if (alias === null) break;
    if (hops === 5) return null;
    spec = alias;
  }
  const segments = /^(?:v)?\d+(?:\.\d+){0,2}$/.test(spec) ? spec.replace(/^v/, "").split(".").map(Number) : null;
  if (!segments && spec !== "node" && spec !== "stable") return null;
  const numbers = (v: string) => v.slice(1).split(".").map(Number);
  versions = versions.filter((v) => !segments || segments.every((n, i) => numbers(v)[i] === n));
  versions.sort((a, b) => {
    const left = numbers(a), right = numbers(b);
    for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return right[i]! - left[i]!;
    return 0;
  });
  const version = versions[0];
  if (!version) return null;
  const bin = join(installed, version, "bin");
  return isDirectory(bin) ? { version, bin } : null;
}

export function prependPath(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv & { PATH: string } {
  return { ...env, PATH: [dir, ...(env.PATH === undefined ? [] : env.PATH.split(delimiter).filter((entry) => entry !== dir))].join(delimiter) };
}
