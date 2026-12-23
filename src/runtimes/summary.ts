import { trackOperational, type OperationalTrack } from "../ops/cost";
import { freshAgentEnv } from "./gateway";
import type { RunOptions, Runtime } from "./types";

export async function runSummaryModel(runtime: Runtime, opts: RunOptions, track: OperationalTrack): Promise<string> {
  let output = "", fallback = "";
  for await (const event of trackOperational(runtime.run({ ...opts, readOnly: true, baseEnv: freshAgentEnv() }), track)) {
    if (event.type === "text") output += event.text;
    else if (event.type === "error") throw new Error(event.message);
    else if (event.type === "done") {
      if (!event.ok) throw new Error(`Summary model failed: ${output || event.summary || "no output"}`);
      fallback = event.summary ?? "";
    }
  }
  const result = output || fallback;
  if (!result.trim()) throw new Error("The summary model returned no output.");
  return result;
}
