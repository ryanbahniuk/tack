import { isAbsolute, relative, sep } from "node:path";
import { findSessionProjectionByUrl, getSession, insertProjection } from "../db/repositories";
import { parseArtifactUrl } from "../publish/urls";
import { nowIso, shortId } from "../util/id";
import { canonicalWritePath } from "./write-guard";

function recordArtifact(sessionId: string, url: string, title: string | null): boolean {
  if (!getSession(sessionId) || findSessionProjectionByUrl(sessionId, url)) return false;
  insertProjection({ id: shortId("prj"), session_id: sessionId, connection: "claude-artifact", kind: "claude-artifact", format: "html", url, title, published_at: nowIso() });
  return true;
}

export function projectionPublishedDecision(
  raw: string,
  sessionId: string,
  artifactsDir: string,
  record: typeof recordArtifact = recordArtifact,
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
    return record(sessionId, url, typeof tool.title === "string" ? tool.title : null) ? { additionalContext: `Recorded ${url} as a projection of this session.` } : {};
  } catch {
    return {};
  }
}
