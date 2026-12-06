import { isAbsolute, relative, sep } from "node:path";
import { getSession } from "../db/repositories";
import { parseArtifactUrl } from "../publish/claude-artifact";
import { linkSessionReadme } from "../session/readme";
import { canonicalWritePath } from "./write-guard";

export function readmePublishedDecision(
  raw: string,
  sessionId: string,
  artifactsDir: string,
  deps: { getSession: (id: string) => { readme_url: string | null } | null; linkSessionReadme: (id: string, url: string) => unknown } = { getSession, linkSessionReadme },
): { additionalContext?: string } {
  try {
    const input = JSON.parse(raw);
    const tool = input?.tool_input;
    if (input?.tool_name !== "Artifact" || !tool || (tool.action !== undefined && tool.action !== "publish") || tool.asset === true || typeof tool.file_path !== "string" || !tool.file_path.trim()) return {};
    const path = isAbsolute(tool.file_path) ? tool.file_path : typeof input.cwd === "string" && isAbsolute(input.cwd) ? `${input.cwd}${sep}${tool.file_path}` : "";
    const root = canonicalWritePath(artifactsDir, true);
    const tail = relative(root, canonicalWritePath(path));
    if (!tail || tail === ".." || tail.startsWith(`..${sep}`) || isAbsolute(tail)) return {};
    const url = parseArtifactUrl(JSON.stringify(input.tool_response) ?? "") ?? (typeof tool.url === "string" ? tool.url : undefined);
    if (!url) return {};
    const session = deps.getSession(sessionId);
    if (!session) return {};
    if (!session.readme_url) {
      deps.linkSessionReadme(sessionId, url);
      return { additionalContext: `Linked ${url} as this session's README.` };
    }
    if (session.readme_url === url) return {};
    return { additionalContext: `The session README is still ${session.readme_url}. Call link_readme with ${url} only if this page should replace it; ask the human if unclear.` };
  } catch {
    return {};
  }
}
