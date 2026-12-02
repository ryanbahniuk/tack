import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ClaudeReadDeny {
  pattern: string;
  /** The settings file the rule came from. */
  source: string;
}

export interface ClaudePolicyOptions {
  platform?: NodeJS.Platform;
  /** Overrides the platform's managed-settings directory. */
  managedDir?: string;
  home?: string;
}

export function managedSettingsDir(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (platform === "linux") return "/etc/claude-code";
  return undefined;
}

/**
 * The Claude Code Read deny rules that apply to Tack's claude agents: managed
 * settings (`managed-settings.json`, then `managed-settings.d/*.json`), then the
 * user's `~/.claude/settings.json`. Claude Code applies them to its sandbox and they
 * win over `sandbox.filesystem.allowRead`, so agentSandbox can't lift them.
 *
 * These files hold secrets (env values, MCP headers). Only `Read(...)` entries of
 * `permissions.deny` and `sandbox.filesystem.denyRead` ever leave this function.
 * Missing or unparsable files are skipped; it never throws.
 */
export function claudeReadDenies(opts: ClaudePolicyOptions = {}): ClaudeReadDeny[] {
  const home = opts.home ?? homedir();
  const managed = opts.managedDir ?? managedSettingsDir(opts.platform);
  const files = [
    ...(managed ? [join(managed, "managed-settings.json"), ...dropInFiles(join(managed, "managed-settings.d"))] : []),
    join(home, ".claude", "settings.json"),
  ];
  const seen = new Set<string>();
  const out: ClaudeReadDeny[] = [];
  for (const source of files) {
    for (const raw of denyPatterns(source)) {
      const pattern = normalize(raw, home);
      const key = `${source}\0${pattern}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ pattern, source });
    }
  }
  return out;
}

function dropInFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => n.endsWith(".json")).sort().map((n) => join(dir, n));
  } catch {
    return [];
  }
}

function denyPatterns(file: string): string[] {
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const rule of stringArray(field(field(settings, "permissions"), "deny"))) {
    const m = /^Read\((.+)\)$/.exec(rule.trim());
    if (m) out.push(m[1]!);
  }
  out.push(...stringArray(field(field(field(settings, "sandbox"), "filesystem"), "denyRead")));
  return out;
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "") : [];
}

function normalize(pattern: string, home: string): string {
  if (pattern.startsWith("//")) return pattern.slice(1);
  if (pattern === "~") return home;
  if (pattern.startsWith("~/")) return join(home, pattern.slice(2));
  return pattern;
}
