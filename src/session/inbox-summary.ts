import { stripVTControlCharacters } from "node:util";
import { cleanCapture } from "./inbox";
import { tmuxCapturePane } from "./tmux";
import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { TackConfig } from "../config/schema";
import { modelForRole } from "../config/load";
import { getSession, setSessionAwaitingSummary } from "../db";
import type { AwaitingDetail } from "../db/repositories";
import { LOGS_DIR } from "../paths";
import { selfInvocation } from "../process/self";
import { tidy } from "../projects/summarize";
import { routedPricing, resolveModelRuntime, selectRuntime } from "../runtimes";
import { trackOperational } from "../ops/cost";

export async function generateInboxSummary(
  config: TackConfig,
  sessionId: string,
  resolve = (config: TackConfig, model: ReturnType<typeof modelForRole>) => ({
    runtime: selectRuntime(model.runtime), bin: resolveModelRuntime(config, model).bin,
  }),
  capture: typeof tmuxCapturePane = tmuxCapturePane,
): Promise<void> {
  const session = getSession(sessionId);
  if (!session?.awaiting_input_at || session.awaiting_summary) return;
  let detail: AwaitingDetail | null;
  try { detail = session.awaiting_detail ? JSON.parse(session.awaiting_detail) : null; } catch { return; }
  const source = detail?.kind === "plan" ? detail.summary.slice(0, 12000)
    : detail?.kind === "text" ? detail.message.slice(-12000)
    : detail?.kind === "ask" ? detail.questions.map(q => q.question).join("\n")
    : detail?.kind === "permission" ? [detail.message, detail.tool ? `Tool: ${detail.tool}` : "", detail.input ? `Input: ${detail.input}` : "", !detail.tool ? cleanCapture(stripVTControlCharacters(capture(sessionId, 40))).slice(-4000) : ""].filter(Boolean).join("\n") : "";
  if (!source.trim()) return;
  const model = modelForRole(config, "summary");
  const { runtime, bin } = resolve(config, model);
  const cwd = join(LOGS_DIR, sessionId);
  mkdirSync(cwd, { recursive: true });
  let output = "";
  let fallback = "";
  for await (const event of trackOperational(runtime.run({
    routedPricing: (id) => routedPricing(id, config.models),
    prompt: (detail?.kind === "permission" ? "In one short imperative sentence (≤160 chars), say what Claude is asking permission to do so the human can approve or deny it, naming the tool and the concrete target (command, file, or MCP tool and its key argument), e.g. 'Allow Bash to run `git push origin feat/x`'. No preamble, no markdown." : "Tell the human, in one or two short sentences (≤200 chars), what decision or action this prompt needs from them, in imperative voice (e.g. 'Approve plan to …', 'Choose whether to …'). No preamble, no markdown.") + "\n\nThe prompt is between the markers below.\n\n<<<PROMPT\n" + source + "\nPROMPT>>>",
    cwd, model, bin, readOnly: true, disallowShell: true, logPath: join(cwd, "inbox-summary.log"),
  }), { kind: "inbox_summary", sessionId, model })) {
    if (event.type === "text") output += event.text;
    else if (event.type === "done") fallback = event.summary ?? "";
    else if (event.type === "error") throw new Error(event.message);
  }
  const summary = tidy(output || fallback).replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim().slice(0, 300).trim();
  if (!summary) throw new Error(`The summary model returned no inbox summary for session ${sessionId}.`);
  setSessionAwaitingSummary(sessionId, session.awaiting_input_at, summary);
}

export function spawnInboxSummarizer(sessionId: string): void {
  try {
    const cwd = join(LOGS_DIR, sessionId);
    mkdirSync(cwd, { recursive: true });
    const fd = openSync(join(cwd, "inbox-summary.runner.log"), "a");
    const { command, args } = selfInvocation();
    const child = spawn(command, [...args, "__summarize-inbox", sessionId], {
      detached: true, stdio: ["ignore", fd, fd], env: process.env,
    });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
