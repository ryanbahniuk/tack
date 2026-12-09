import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BOOT_ENV_PATH, bootEnvPath } from "../paths";

export function parseEnvFile(text: string, path: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([^=\s]+)\s*=(.*)$/.exec(line);
    const fail = (reason: string): never => { throw new Error(`${path}:${i + 1}: ${reason}`); };
    if (!match) fail("expected KEY=value");
    const key = match![1]!;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) fail("invalid key");
    let value = match![2]!.trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      if (value.length < 2 || !value.endsWith(quote!)) fail("unmatched quote");
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\([n"\\])/g, (_, c: string) => c === "n" ? "\n" : c);
    }
    Object.defineProperty(env, key, { value, writable: true, enumerable: true, configurable: true });
  }
  return env;
}

export function bootEnvFiles(project: string, opts: { home?: string; onWarning?: (message: string) => void } = {}): Record<string, string> {
  const paths = opts.home === undefined ? [BOOT_ENV_PATH, bootEnvPath(project)] : [join(opts.home, "boot.env"), join(opts.home, "boot", `${encodeURIComponent(project)}.env`)];
  const env: Record<string, string> = {};
  for (const path of paths) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
      if (statSync(path).mode & 0o077) opts.onWarning?.(`Warning: ${path} is accessible by group or others; run chmod 600 ${path}`);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    for (const [key, value] of Object.entries(parseEnvFile(text, path)))
      Object.defineProperty(env, key, { value, writable: true, enumerable: true, configurable: true });
  }
  return env;
}
