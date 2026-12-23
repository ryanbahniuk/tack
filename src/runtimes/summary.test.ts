import { expect, test } from "bun:test";
import type { Model } from "../config/schema";
import { PRE_GATEWAY_ENV } from "./gateway";
import { runSummaryModel } from "./summary";
import type { AgentEvent, RunOptions, Runtime } from "./types";

const model: Model = { key: "summary", provider: "p", name: "Summary", version: "1", runtime: "claude", id: "summary" };
const opts: RunOptions = { model, bin: "stub", prompt: "prompt", cwd: "/tmp", logPath: "/tmp/summary.log" };
const track = { kind: "title" as const, model };

function stub(events: AgentEvent[], capture: (options: RunOptions) => void = () => {}): Runtime {
  return { async *run(options: RunOptions) { capture(options); yield* events; } } as unknown as Runtime;
}

test("summary runs use a fresh read-only base environment", async () => {
  const previous = process.env[PRE_GATEWAY_ENV];
  process.env[PRE_GATEWAY_ENV] = JSON.stringify({ SUMMARY_TEST_HUMAN: "human", CLAUDECODE: "1" });
  try {
    let received: RunOptions | undefined;
    const result = await runSummaryModel(stub([{ type: "done", ok: true, summary: "done" }], options => { received = options; }), opts, track);
    expect(result).toBe("done");
    expect(received?.readOnly).toBe(true);
    expect(received?.baseEnv?.SUMMARY_TEST_HUMAN).toBe("human");
    expect(received?.baseEnv?.CLAUDECODE).toBeUndefined();
    expect(received?.baseEnv?.[PRE_GATEWAY_ENV]).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env[PRE_GATEWAY_ENV];
    else process.env[PRE_GATEWAY_ENV] = previous;
  }
});

test("summary failures include model output and never return it", async () => {
  await expect(runSummaryModel(stub([{ type: "text", text: "Not logged in" }, { type: "done", ok: false }]), opts, track)).rejects.toThrow("Not logged in");
});

test("summary errors and empty output throw", async () => {
  await expect(runSummaryModel(stub([{ type: "error", message: "runtime error" }]), opts, track)).rejects.toThrow("runtime error");
  await expect(runSummaryModel(stub([{ type: "done", ok: true, summary: "  " }]), opts, track)).rejects.toThrow("no output");
});
