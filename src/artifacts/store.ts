import { appendFileSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { ARTIFACTS_DIR, CONTEXT_DIR } from "../paths";

/**
 * The DB stores only refs; the bytes live here. This module is the single place
 * that turns "a blob for session X / agent Y" into a stable filesystem path and
 * back, so the ref convention stays in one spot.
 */

function write(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf8");
  return path;
}

/** Reads a ref written by this store; returns "" if the file is missing. */
export function readArtifact(ref: string | null | undefined): string {
  if (!ref) return "";
  try {
    return readFileSync(ref, "utf8");
  } catch {
    return "";
  }
}

/** The deterministic path an agent artifact lives at — the single place the naming
 * convention is encoded, so readers can reconstruct a ref even when the DB column is
 * empty (e.g. an agent written before `output_ref` was persisted). */
export function agentArtifactPath(
  sessionId: string,
  agentId: string,
  kind: "prompt" | "output" | "diff" | "review" | "transcript" | "pr_report",
): string {
  const ext = kind === "diff" ? "patch" : kind === "review" || kind === "pr_report" ? "json" : "md";
  return join(ARTIFACTS_DIR, sessionId, agentId, `${kind}.${ext}`);
}

/** Writes an agent artifact (including structured JSON reviews) and returns its ref path. */
export function writeAgentArtifact(
  sessionId: string,
  agentId: string,
  kind: "prompt" | "output" | "diff" | "review" | "transcript" | "pr_report",
  body: string,
): string {
  return write(agentArtifactPath(sessionId, agentId, kind), body);
}

/** Appends streamed content without replacing earlier turns. */
export function appendAgentArtifact(
  sessionId: string, agentId: string, kind: "prompt" | "output" | "diff" | "review" | "transcript", text: string,
): string {
  const path = agentArtifactPath(sessionId, agentId, kind);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, text, "utf8");
  return path;
}

/** Writes a versioned shared-context body and returns its ref path. */
export function writeSharedContext(sessionId: string, version: number, body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, "shared-context", `v${version}.md`), body);
}

/** Writes an amendment proposal/resolution and returns its ref path. */
export function writeAmendmentArtifact(
  sessionId: string,
  amendmentId: string,
  kind: "proposal" | "resolution",
  body: string,
): string {
  return write(join(ARTIFACTS_DIR, sessionId, "amendments", `${amendmentId}.${kind}.md`), body);
}

/**
 * Writes a PR-watch feedback artifact — the ingested GitHub comment body, or the fix
 * agent's reply to it — and returns its ref path. Keyed by PR + GitHub source id
 * (sanitized; node ids are base64-ish) so the path is deterministic and known before
 * the `pr_feedback` row exists.
 */
export function writePrFeedbackArtifact(
  sessionId: string,
  sessionPrId: string,
  sourceId: string,
  kind: "body" | "reply",
  body: string,
): string {
  const safe = sourceId.replace(/[^A-Za-z0-9._-]+/g, "_");
  return write(join(ARTIFACTS_DIR, sessionId, "pr-feedback", sessionPrId, `${safe}.${kind}.md`), body);
}

/** Writes the session's composed summary (see `src/session/summary.ts`) and returns its ref path. */
export function writeSessionSummary(sessionId: string, body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, "summary.md"), body);
}

/** Per-run PR description snapshots and proposals live with the fix agent. */
export function writePrDescription(sessionId: string, agentId: string, kind: "base" | "proposed", body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, agentId, `pr-description.${kind}.md`), body);
}
export function readPrDescription(sessionId: string, agentId: string, kind: "base" | "proposed"): string {
  return readArtifact(join(ARTIFACTS_DIR, sessionId, agentId, `pr-description.${kind}.md`));
}
export function clearPrDescription(sessionId: string, agentId: string, kind: "base" | "proposed"): void {
  rmSync(join(ARTIFACTS_DIR, sessionId, agentId, `pr-description.${kind}.md`), { force: true });
}

/** Writes the description body a session PR was opened with and returns its ref path. */
export function writeSessionPrBody(sessionId: string, sessionPrId: string, body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, "prs", `${sessionPrId}.body.md`), body);
}

/**
 * Materializes a session-scoped context file to be handed to a runtime BY PATH
 * (`--append-system-prompt-file` / codex base-instructions). Kept separate from
 * artifacts because these are the injection surface, not a durable record.
 */
export function writeContextFile(sessionId: string, name: string, body: string): string {
  return write(join(CONTEXT_DIR, sessionId, name), body);
}


/** Each follow-up is immutable; the original assignment remains available. */
export function writeContinuationPrompt(sessionId: string, agentId: string, turnId: string, body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, agentId, "turns", `${turnId}.md`), body);
}

/** Preserve the exact teardown procedure even if configuration changes. */
export function writeBootPlan(sessionId: string, project: string, body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, "boot", `${encodeURIComponent(project)}-${crypto.randomUUID()}.json`), body);
}

/** Persist the page and its bounded source separately from the database. */
export function writeProjectionContent(sessionId: string, projectionId: string, format: "html" | "markdown", body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, "projections", projectionId, `content.${format === "markdown" ? "md" : "html"}`), body);
}
export function writeProjectionDigest(sessionId: string, projectionId: string, digest: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, "projections", projectionId, "digest.md"), digest);
}

export function writeJiraCheckArtifact(sessionId: string, key: string, body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, "jira-check", `${key.replace(/[^A-Za-z0-9._-]/g, "_")}.md`), body);
}

export function connectorRunArtifactPath(sessionId: string, runId: string, kind: "task" | "output" | "transcript"): string {
  return join(ARTIFACTS_DIR, sessionId, "connectors", runId, `${kind}.${kind === "transcript" ? "log" : "md"}`);
}
export function writeConnectorRunArtifact(sessionId: string, runId: string, kind: "task" | "output" | "transcript", body: string): string {
  return write(connectorRunArtifactPath(sessionId, runId, kind), body);
}
export function writeSessionPlan(sessionId: string, body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, "plan.md"), body);
}

/** Where `attach_screenshot` keeps its copies of a screenshot session's captures. */
export function agentScreenshotsDir(sessionId: string, agentId: string): string {
  return join(ARTIFACTS_DIR, sessionId, agentId, "screenshots");
}
/** The attached-screenshot manifest (`attach_screenshot`) and the post-run publish
 * outcome, both JSON beside the agent's other artifacts. */
export function screenshotArtifactPath(sessionId: string, agentId: string, kind: "manifest" | "publish"): string {
  return join(ARTIFACTS_DIR, sessionId, agentId, `screenshots.${kind}.json`);
}
export function writeScreenshotArtifact(sessionId: string, agentId: string, kind: "manifest" | "publish", body: string): string {
  return write(screenshotArtifactPath(sessionId, agentId, kind), body);
}

export function writeTodoBody(id: string, body: string): string {
  return write(join(ARTIFACTS_DIR, "todos", `${id}.md`), body);
}

/** Full payload of one session feed event; the row keeps only a short summary. */
export function writeSessionEventBody(sessionId: string, name: string, body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, "events", `${name}.txt`), body);
}

export function writeRunFlagExcerpt(sessionId: string, flagId: string, body: string): string {
  return write(join(ARTIFACTS_DIR, sessionId, "flags", `${flagId}.md`), body);
}

/** Tack-owned working directory for the session monitor; never a project worktree. */
export function monitorWorkDir(sessionId: string): string {
  const dir = join(CONTEXT_DIR, sessionId, "monitor");
  mkdirSync(dir, { recursive: true });
  return dir;
}
