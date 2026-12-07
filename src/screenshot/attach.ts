import { copyFileSync, realpathSync } from "node:fs";
import { extname, relative, isAbsolute } from "node:path";
import type { TackConfig } from "../config/schema";
import { agentScreenshotsDir, readArtifact, screenshotArtifactPath, writeScreenshotArtifact } from "../artifacts/store";
import { linkSessionDocument } from "../session/documents";

export const MAX_SCREENSHOTS = 5;

export interface ScreenshotEntry { docId: string; path: string; caption: string }
export interface ScreenshotPublishRecord {
  status: "published" | "no_screenshots" | "failed";
  error?: string;
  /** docId → embed URL for each uploaded image (a failed publish keeps what got through). */
  urls: Record<string, string>;
  at: string;
}

export function readScreenshotManifest(sessionId: string, agentId: string): ScreenshotEntry[] {
  try { return JSON.parse(readArtifact(screenshotArtifactPath(sessionId, agentId, "manifest")) || "[]") as ScreenshotEntry[]; }
  catch { return []; }
}

export function readScreenshotPublish(sessionId: string, agentId: string): ScreenshotPublishRecord | null {
  try { return (JSON.parse(readArtifact(screenshotArtifactPath(sessionId, agentId, "publish")) || "null") as ScreenshotPublishRecord | null); }
  catch { return null; }
}

/** `read_agent_output`'s view: what was attached and, once published, where it lives. */
export function screenshotOutput(sessionId: string, agentId: string) {
  const publish = readScreenshotPublish(sessionId, agentId);
  return {
    screenshots: readScreenshotManifest(sessionId, agentId).map((e) => ({ ...e, ...(publish?.urls[e.docId] ? { url: publish.urls[e.docId] } : {}) })),
    ...(publish ? { screenshotPublish: { status: publish.status, ...(publish.error ? { error: publish.error } : {}) } } : {}),
  };
}

function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Links one of this agent's own captures as a session document (copied into the
 * session's documents like any linked file) and records it for the post-run upload.
 * The realpath check keeps an agent from attaching, and so publishing to GitHub,
 * anything but a PNG that `browser_screenshot` wrote for it.
 */
export function attachScreenshot(input: { sessionId: string; agentId: string; path: string; caption: string; config?: Pick<TackConfig, "readme"> }): ScreenshotEntry & { attached: number } {
  const caption = input.caption.replace(/\s+/g, " ").trim();
  if (!caption) throw new Error("Give a caption describing what the screenshot shows.");
  let dir: string, real: string;
  try { dir = realpathSync(agentScreenshotsDir(input.sessionId, input.agentId)); } catch { throw new Error("No screenshots yet; capture one with browser_screenshot first."); }
  try { real = realpathSync(input.path); } catch { throw new Error(`No such file: ${input.path}`); }
  if (!inside(dir, real)) throw new Error(`Only screenshots from browser_screenshot (under ${dir}) can be attached.`);
  if (extname(real).toLowerCase() !== ".png") throw new Error("Only PNG screenshots can be attached.");
  const manifest = readScreenshotManifest(input.sessionId, input.agentId);
  const previous = manifest.findIndex((e) => e.path === real);
  if (previous < 0 && manifest.length >= MAX_SCREENSHOTS)
    throw new Error(`Already attached ${MAX_SCREENSHOTS} screenshots, the most one run may attach.`);
  const { document } = linkSessionDocument({ sessionId: input.sessionId, input: real, title: caption, addedBy: "agent", config: input.config });
  // Re-attaching a path re-captured since: refresh the stored copy that gets uploaded.
  if (previous >= 0 && document.local_ref) copyFileSync(real, document.local_ref);
  const entry = { docId: document.id, path: real, caption };
  if (previous >= 0) manifest[previous] = entry; else manifest.push(entry);
  writeScreenshotArtifact(input.sessionId, input.agentId, "manifest", JSON.stringify(manifest, null, 2));
  return { ...entry, attached: manifest.length };
}
