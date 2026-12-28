import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isScreenshotAgent } from "../db";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { TackConfig } from "../config/schema";
import { getAgent, getSessionDocument, getSessionPr, setAgentError, setSessionPrBodyRef } from "../db";
import { writeSessionPrBody } from "../artifacts/store";
import { parseGithubPrUrl } from "../projects/prs";
import { runGh, type GhRunner } from "../prwatch/dependency";
import { readScreenshotManifest, readScreenshotPublish, readChecks, readFrontend, type VerificationCheck, writeScreenshotPublish, type ScreenshotPublishRecord } from "./attach";

export const SCREENSHOTS_START = "<!-- tack:screenshots:start -->";
export const SCREENSHOTS_END = "<!-- tack:screenshots:end -->";

/** One branch per session holds every uploaded image, so a PR's head branch and diff
 * are never touched and the blob URLs stay valid after the PR merges. */
export function screenshotBranch(sessionId: string): string {
  return `tack/screenshots/${sessionId}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Replaces Tack's marked screenshots block in a PR body, or appends one. Everything
 * outside the markers is kept byte-for-byte, so the human's description and any
 * other tool's sections survive; re-running with the same entries is a no-op.
 * Pairs the first end marker with the nearest start before it, so a stray start
 * marker can't swallow the text between it and a later block.
 */
export function upsertScreenshotSection(body: string, entries: { caption: string; url: string }[], checks: VerificationCheck[] = [], frontend = ""): string {
  const counts = (status: VerificationCheck["status"]) => checks.filter(c => c.status === status).length;
  const section = entries.length || checks.length
    ? [
        SCREENSHOTS_START,
        ...(checks.length ? ["## Frontend verification", "", `Frontend: ${oneLine(frontend)} · ${counts("pass")} pass, ${counts("fail")} fail, ${counts("blocked")} blocked`, "", ...[...checks].sort((a, b) => Number(b.status === "fail") - Number(a.status === "fail")).map(c => `- ${{ pass: "✅", fail: "❌", blocked: "⚠️" }[c.status]} ${oneLine(c.title)}: ${oneLine(c.expected)} → ${oneLine(c.actual)}`), "", "### Screenshots"] : ["## Screenshots"]),
        "",
        ...entries.flatMap((e, i) => [
          ...(i ? [""] : []),
          `![${oneLine(e.caption).replace(/[[\]]/g, "\\$&")}](${e.url})`,
          oneLine(e.caption),
        ]),
        SCREENSHOTS_END,
      ].join("\n")
    : "";
  const end = body.indexOf(SCREENSHOTS_END);
  const start = end < 0 ? -1 : body.lastIndexOf(SCREENSHOTS_START, end);
  if (start >= 0) return body.slice(0, start) + section + body.slice(end + SCREENSHOTS_END.length);
  if (!section) return body;
  const head = body.trimEnd();
  return head ? `${head}\n\n${section}\n` : `${section}\n`;
}

function isNotFound(error: unknown): boolean {
  return /HTTP 404|Not Found/i.test(error instanceof Error ? error.message : String(error));
}

/** Creates the session's screenshot branch from the PR base's current head when it
 * doesn't exist yet. A concurrent creator winning the race is fine. */
export async function ensureScreenshotBranch(gh: GhRunner, cwd: string, repo: string, branch: string, base: string): Promise<"existing" | "created"> {
  try {
    await gh(["api", `${repo}/git/ref/heads/${branch}`], cwd);
    return "existing";
  } catch (error) { if (!isNotFound(error)) throw error; }
  const sha = (JSON.parse(await gh(["api", `${repo}/git/ref/heads/${base}`], cwd)) as { object?: { sha?: string } }).object?.sha;
  if (!sha) throw new Error(`Could not read the head of base branch ${base}.`);
  try {
    await gh(["api", "-X", "POST", `${repo}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${sha}`], cwd);
  } catch (error) {
    if (!/Reference already exists/i.test(error instanceof Error ? error.message : String(error))) throw error;
  }
  return "created";
}

/** Uploads one image with the contents API and returns its commit-pinned embed URL.
 * The request body goes through `--input` because a base64 image can outgrow argv. */
export async function uploadScreenshot(
  gh: GhRunner, cwd: string, target: { host?: string; owner: string; repo: string; branch: string; number: number },
  path: string, image: Uint8Array, scratch: string,
): Promise<string> {
  const repo = `repos/${target.owner}/${target.repo}`;
  let sha: string | undefined;
  try {
    sha = (await gh(["api", `${repo}/contents/${path}?ref=${encodeURIComponent(target.branch)}`, "--jq", ".sha"], cwd)).trim() || undefined;
  } catch (error) { if (!isNotFound(error)) throw error; }
  const input = join(scratch, `${basename(path)}.json`);
  writeFileSync(input, JSON.stringify({ message: `Add screenshot for #${target.number}`, content: Buffer.from(image).toString("base64"), branch: target.branch, ...(sha ? { sha } : {}) }));
  const out = await gh(["api", "-X", "PUT", `${repo}/contents/${path}`, "--input", input], cwd);
  const commit = (JSON.parse(out) as { commit?: { sha?: string } }).commit?.sha;
  if (!commit) throw new Error(`GitHub returned no commit for ${path}.`);
  return `https://${target.host ?? "github.com"}/${target.owner}/${target.repo}/blob/${commit}/${path}?raw=true`;
}

/**
 * `finish_screenshots`: uploads every attached image to the session's screenshot
 * branch, rewrites the PR body's screenshots block, and records the outcome for
 * `read_agent_output`. The model never has GitHub access; everything here runs
 * through `gh`, injectable for tests.
 */
export async function publishScreenshots(config: TackConfig, agentId: string, deps: { gh?: GhRunner } = {}): Promise<ScreenshotPublishRecord> {
  const gh = deps.gh ?? runGh;
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent ${agentId}`);
  const sessionId = agent.session_id;
  const entries = readScreenshotManifest(sessionId, agentId);
  const checks = readChecks(sessionId, agentId);
  const urls: Record<string, string> = {};
  const save = (record: Omit<ScreenshotPublishRecord, "at" | "urls">) => writeScreenshotPublish(sessionId, agentId, { ...record, urls });
  if (!entries.length && !checks.length) return save({ status: "no_screenshots" });
  const scratch = mkdtempSync(join(tmpdir(), "tack-screenshot-publish-"));
  try {
    const pr = agent.session_pr_id ? getSessionPr(agent.session_pr_id) : null;
    const ref = pr ? parseGithubPrUrl(pr.url) : null;
    if (!pr || !ref) throw new Error("The screenshot agent's PR is no longer recorded in this session.");
    const cwd = config.projects.find((p) => p.name === (pr.project_name ?? agent.project_name))?.path;
    if (!cwd) throw new Error(`Project ${pr.project_name ?? agent.project_name} is no longer configured.`);
    const repo = `repos/${ref.owner}/${ref.repo}`;
    const branch = screenshotBranch(sessionId);
    const view = () => gh(["api", `${repo}/pulls/${ref.number}`], cwd).then((out) => JSON.parse(out) as { body?: string | null; base?: { ref?: string } });
    const base = (await view()).base?.ref ?? pr.base_branch;
    if (!base) throw new Error(`Could not determine the base branch of #${ref.number}.`);
    if (entries.length) await ensureScreenshotBranch(gh, cwd, repo, branch, base);
    for (const entry of entries) {
      const doc = getSessionDocument(entry.docId);
      const file = doc?.local_ref && existsSync(doc.local_ref) ? doc.local_ref : entry.file;
      if (!file || !existsSync(file)) throw new Error(`The attached copy of "${entry.caption}" is missing; attach it again.`);
      const path = `pr-${ref.number}/${agentId}-${basename(file)}`;
      urls[entry.docId] = await uploadScreenshot(gh, cwd, { host: ref.host, owner: ref.owner, repo: ref.repo, branch, number: ref.number }, path, readFileSync(file), scratch);
    }
    // Re-read the body right before writing so edits made during the upload survive.
    const live = (await view()).body ?? "";
    const next = upsertScreenshotSection(live, entries.map((e) => ({ caption: e.caption, url: urls[e.docId]! })), checks, readFrontend(sessionId, agentId));
    if (next !== live) await gh(["api", "-X", "PATCH", `${repo}/pulls/${ref.number}`, "-f", `body=${next}`], cwd);
    setSessionPrBodyRef(pr.id, writeSessionPrBody(sessionId, pr.id, next));
    return save({ status: "published" });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).trim() || "unknown error";
    setAgentError(agentId, `Screenshot publish failed: ${message}`);
    return save({ status: "failed", error: message });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Idempotent `finish_screenshots`: a recorded `published` or `no_screenshots`
 * outcome is returned as is; anything else (none yet, `failed`, `not_published`)
 * publishes now.
 */
export async function finishScreenshots(config: TackConfig, agentId: string, deps: { gh?: GhRunner } = {}): Promise<ScreenshotPublishRecord> {
  const agent = getAgent(agentId);
  if (!agent || !isScreenshotAgent(agent)) throw new Error("finish_screenshots is only available to screenshot sessions.");
  const prior = readScreenshotPublish(agent.session_id, agentId);
  if (prior && (prior.status === "published" || prior.status === "no_screenshots")) return prior;
  return publishScreenshots(config, agentId, deps);
}

/** When the session ends without `finish_screenshots`, nothing is published and the
 * attachments stay for a later run on the same PR. */
export function recordNotPublished(sessionId: string, agentId: string): ScreenshotPublishRecord | null {
  if (readScreenshotPublish(sessionId, agentId)) return null;
  return writeScreenshotPublish(sessionId, agentId, { status: "not_published", urls: {} });
}
