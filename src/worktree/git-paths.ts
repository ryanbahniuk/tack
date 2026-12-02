import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export function worktreeGitPaths(cwd: string): { readPaths: string[]; writePaths: string[] } {
  const empty = { readPaths: [], writePaths: [] };
  const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { cwd, encoding: "utf8" });
  if (result.error || result.status !== 0) return empty;
  const [gitDir, commonDir] = result.stdout.trim().split("\n");
  if (!gitDir || !commonDir || !isAbsolute(gitDir) || !isAbsolute(commonDir)) return empty;
  const rel = relative(resolve(cwd), gitDir);
  if (!rel || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) return empty;
  const reftable = join(commonDir, "reftable");
  return {
    readPaths: [commonDir],
    writePaths: [gitDir, join(commonDir, "objects"), join(commonDir, "refs"), join(commonDir, "logs"), ...(existsSync(reftable) ? [reftable] : [])],
  };
}
