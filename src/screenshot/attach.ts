import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { TackConfig } from "../config/schema";
import { agentScreenshotsDir, readArtifact, screenshotArtifactPath, writeScreenshotArtifact } from "../artifacts/store";
import { getSessionDocument } from "../db";
import { linkSessionDocument, unlinkSessionDocument } from "../session/documents";
import { screenshotSlug } from "./url";

export const MAX_SCREENSHOTS = 5;
export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

/** `path` is the capture the model named; `file` is Tack's copy of it, which is what
 * gets linked and uploaded. */
export interface ScreenshotEntry { docId: string; path: string; file: string; caption: string }
export interface ScreenshotPublishRecord {
  /** `not_published`: the session ended without `finish_screenshots`; the
   * attachments are kept for a later run on the same PR. */
  status: "published" | "no_screenshots" | "failed" | "not_published";
  error?: string;
  /** docId → embed URL for each uploaded image (a failed publish keeps what got through). */
  urls: Record<string, string>;
  at: string;
}

export function readScreenshotManifest(sessionId: string, agentId: string): ScreenshotEntry[] {
  try { return JSON.parse(readArtifact(screenshotArtifactPath(sessionId, agentId, "manifest")) || "[]") as ScreenshotEntry[]; }
  catch { return []; }
}

export function writeScreenshotManifest(sessionId: string, agentId: string, entries: ScreenshotEntry[]): void {
  writeScreenshotArtifact(sessionId, agentId, "manifest", JSON.stringify(entries, null, 2));
}

export function readScreenshotPublish(sessionId: string, agentId: string): ScreenshotPublishRecord | null {
  try { return (JSON.parse(readArtifact(screenshotArtifactPath(sessionId, agentId, "publish")) || "null") as ScreenshotPublishRecord | null); }
  catch { return null; }
}

export function writeScreenshotPublish(sessionId: string, agentId: string, record: Omit<ScreenshotPublishRecord, "at"> & { at?: string }): ScreenshotPublishRecord {
  const full = { ...record, at: record.at ?? new Date().toISOString() };
  writeScreenshotArtifact(sessionId, agentId, "publish", JSON.stringify(full, null, 2));
  return full;
}

/** `read_agent_output`'s view: what was attached and, once published, where it lives. */
export function screenshotOutput(sessionId: string, agentId: string) {
  const publish = readScreenshotPublish(sessionId, agentId);
  return {
    screenshots: readScreenshotManifest(sessionId, agentId).map(({ docId, path, caption }) => ({ docId, path, caption, ...(publish?.urls[docId] ? { url: publish.urls[docId] } : {}) })),
    ...(publish ? { screenshotPublish: { status: publish.status, ...(publish.error ? { error: publish.error } : {}) } } : {}),
  };
}

export function screenshotImageType(bytes: Uint8Array): "png" | "jpg" | null {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= png.length && png.every((b, i) => bytes[i] === b)) return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  return null;
}

/** Reads the capture through one no-follow descriptor, so the file checked is the
 * file copied even if the path is swapped for a symlink in between. */
function readCapture(path: string): { bytes: Buffer; type: "png" | "jpg" } {
  if (!isAbsolute(path)) throw new Error(`Give the absolute path of the saved screenshot, not ${JSON.stringify(path)}.`);
  let stat;
  try { stat = lstatSync(path); } catch { throw new Error(`No such file: ${path}`); }
  if (stat.isSymbolicLink()) throw new Error(`${path} is a symlink; attach the saved screenshot file itself.`);
  if (!stat.isFile()) throw new Error(`${path} isn't a regular file.`);
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch { throw new Error(`Could not open ${path} without following links.`); }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error(`${path} isn't a regular file.`);
    if (opened.size > MAX_SCREENSHOT_BYTES) throw new Error(`${path} is ${(opened.size / 1024 / 1024).toFixed(1)} MB; screenshots may be at most 10 MB.`);
    const bytes = Buffer.alloc(opened.size);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, read);
      if (!n) break;
      read += n;
    }
    const type = screenshotImageType(bytes);
    if (!type) throw new Error(`${path} is not a PNG or JPEG image.`);
    return { bytes: bytes.subarray(0, read), type };
  } finally { closeSync(fd); }
}

function copyName(dir: string, caption: string, ext: string, own?: string): string {
  const slug = screenshotSlug(caption);
  for (let i = 1; ; i++) {
    const file = join(dir, `${slug}${i > 1 ? `-${i}` : ""}.${ext}`);
    if (file === own || !existsSync(file)) return file;
  }
}

/**
 * Validates a saved capture (absolute, a regular file and no symlink, at most
 * 10 MB, PNG or JPEG by its bytes), copies it into the agent's screenshots dir,
 * links that copy as a session document and records it for `finish_screenshots`.
 * The capture may live anywhere (Claude in Chrome picks its save location), which
 * is why only image bytes are ever copied. Attaching the same path again replaces
 * its entry.
 */
export function attachScreenshot(input: { sessionId: string; agentId: string; path: string; caption: string; config?: Pick<TackConfig, "connections"> }): ScreenshotEntry & { attached: number } {
  const caption = input.caption.replace(/\s+/g, " ").trim();
  if (!caption) throw new Error("Give a caption describing what the screenshot shows.");
  const source = isAbsolute(input.path) ? normalize(input.path) : input.path;
  const { bytes, type } = readCapture(source);
  const manifest = readScreenshotManifest(input.sessionId, input.agentId);
  const previousIndex = manifest.findIndex((e) => e.path === source);
  const previous = previousIndex >= 0 ? manifest[previousIndex] : undefined;
  if (!previous && manifest.length >= MAX_SCREENSHOTS)
    throw new Error(`Already attached ${MAX_SCREENSHOTS} screenshots, the most one run may attach.`);
  const dir = agentScreenshotsDir(input.sessionId, input.agentId);
  mkdirSync(dir, { recursive: true });
  const own = previous?.file?.startsWith(dir) ? previous.file : undefined;
  const file = copyName(dir, caption, type, own);
  writeFileSync(file, bytes);
  if (previous && previous.file !== file) {
    try { unlinkSessionDocument(input.sessionId, previous.docId); } catch { /* already unlinked */ }
    if (own) rmSync(own, { force: true });
  }
  const { document } = linkSessionDocument({ sessionId: input.sessionId, input: file, title: caption, addedBy: "agent", config: input.config });
  // Re-linking an unchanged copy path keeps the old stored copy; refresh it.
  if (document.local_ref && document.local_ref !== file) writeFileSync(document.local_ref, bytes);
  const entry = { docId: document.id, path: source, file, caption };
  if (previous) manifest[previousIndex] = entry; else manifest.push(entry);
  writeScreenshotManifest(input.sessionId, input.agentId, manifest);
  return { ...entry, attached: manifest.length };
}

/** Attachments of an earlier run on the same PR that ended `not_published`, carried
 * into a new run so it can publish them. Entries whose document is gone are dropped. */
export function carryOverScreenshots(sessionId: string, fromAgentId: string, toAgentId: string): ScreenshotEntry[] {
  const entries = readScreenshotManifest(sessionId, fromAgentId).filter((e) => getSessionDocument(e.docId)).slice(0, MAX_SCREENSHOTS);
  if (entries.length) writeScreenshotManifest(sessionId, toAgentId, entries);
  return entries;
}
