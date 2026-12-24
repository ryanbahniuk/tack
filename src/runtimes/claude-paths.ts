import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

export function claudeTranscriptPath(cwd: string, resumeRef: string, home = homedir()): string {
  const pathFor = (slug: string) => join(home, ".claude", "projects", slug, `${resumeRef}.jsonl`);
  const path = pathFor(claudeProjectSlug(cwd));
  if (existsSync(path)) return path;
  const legacy = pathFor(cwd.replace(/[/.]/g, "-"));
  return existsSync(legacy) ? legacy : path;
}
