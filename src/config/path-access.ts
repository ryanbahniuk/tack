import { statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, relative, resolve, sep } from "node:path";

export function unreadablePathDirs(readable: string[], env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
  const inside = (parent: string, child: string) => {
    const rel = relative(resolve(parent), child);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  const result: string[] = [];
  for (const entry of (env.PATH ?? "").split(delimiter)) {
    if (!entry) continue;
    const dir = resolve(entry);
    if (!inside(home, dir) || readable.some((path) => inside(path, dir)) || result.includes(dir)) continue;
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    result.push(dir);
    if (result.length === 20) break;
  }
  return result;
}
