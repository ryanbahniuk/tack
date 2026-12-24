import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { TackConfig } from "../config/schema";
import type { GhRunner } from "../prwatch/dependency";
import { MAX_SCREENSHOTS, attachScreenshot, recordCheck } from "./attach";
import { bootForAgent, type BootDeps } from "./boot";
import { finishScreenshots } from "./publish";

export const SCREENSHOT_TOOLS = ["boot_app", "attach_screenshot", "record_check", "finish_verification", "finish_screenshots"] as const;

export interface ScreenshotToolDeps {
  loadConfig: () => Promise<TackConfig>;
  boot?: BootDeps;
  gh?: GhRunner;
}

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/**
 * Registers the screenshot session's tools on its coordination server. Booting and
 * publishing run here, in Tack's process; the attended Claude session itself is
 * read-only and has no shell.
 */
export function registerScreenshotTools(server: McpServer, sessionId: string, agentId: string, deps: ScreenshotToolDeps): void {
  server.registerTool("boot_app", {
    description:
      "Boot the PR's app through Tack, together with the projects its config declares as boot dependencies, then wait up to ~3 minutes " +
      "for each status probe. Tack takes over servers running in other sessions and restarts them there afterwards. Returns per project { status: ready | started | unhealthy | failed | locked | skipped, url, error?, logTail?, dependencyOf?, note? }. " +
      "When choices are returned, ask the human which worktree to use, then call boot_app again with agents mapping each project to the chosen agent ID and repeat any extra projects. Open the returned url in a new Claude in Chrome tab. On other failures, stop and report the error and logTail verbatim.",
    inputSchema: { projects: z.array(z.string()).optional().describe("Other projects to boot, e.g. an API the frontend calls"), agents: z.record(z.string(), z.string()).optional().describe("Chosen agent ID for each project requiring a worktree choice") },
  }, async ({ projects, agents }) => json(await bootForAgent(await deps.loadConfig(), sessionId, agentId, projects ?? [], deps.boot, agents ?? {})));

  server.registerTool("attach_screenshot", {
    description:
      "Attach a screenshot saved by Claude in Chrome (`computer` action `screenshot` with `save_to_disk: true`): its absolute " +
      `path and a one-sentence caption of what it shows. PNG or JPEG, at most 10 MB, at most ${MAX_SCREENSHOTS} per run; ` +
      "attaching the same path again replaces it. Tack copies it into the session; nothing is published until finish_screenshots.",
    inputSchema: { path: z.string().describe("Absolute path of the saved screenshot"), caption: z.string().min(1) },
  }, async ({ path, caption }) => json(attachScreenshot({ sessionId, agentId, path, caption, config: await deps.loadConfig() })));

  server.registerTool("record_check", {
    description: "Record or replace a verification check by title, up to 30 checks.",
    inputSchema: { title: z.string().trim().min(1), expected: z.string().trim().min(1), actual: z.string().trim().min(1), status: z.enum(["pass", "fail", "blocked"]), steps: z.string().optional(), screenshotPath: z.string().optional() },
  }, async (check) => json(recordCheck(sessionId, agentId, check)));

  const finish = async () => {
    const record = await finishScreenshots(await deps.loadConfig(), agentId, { gh: deps.gh });
    return json({ ...record, next: record.status === "failed" ? "Publishing failed. Report the error verbatim." : "Tell the human the result and that they can /exit." });
  };
  for (const name of ["finish_verification", "finish_screenshots"] as const) server.registerTool(name, {
    description: name === "finish_screenshots" ? "Alias of finish_verification." : "Publish verification checks and screenshots to the PR description, with human approval.",
    inputSchema: {},
  }, finish);
}
