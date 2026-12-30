import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexRuntime, findSessionRollout, runUsage } from "../src/runtimes/codex";
import type { AgentEvent, RunOptions } from "../src/runtimes/types";

let dir: string;
let codexHome: string | undefined;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-codex-usage-")));
  codexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(dir, "codex-home");
});
afterEach(() => {
  if (codexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = codexHome;
  rmSync(dir, { recursive: true, force: true });
});

function writeRollout(ref: string, total: object, mtime?: Date): string {
  const day = join(dir, "codex-home", "sessions", "2026", "01", "02");
  mkdirSync(day, { recursive: true });
  const path = join(day, `rollout-2026-01-02T00-00-00-${ref}.jsonl`);
  const line = { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: total } } };
  writeFileSync(path, JSON.stringify(line) + "\n");
  if (mtime) utimesSync(path, mtime, mtime);
  return path;
}

const earlier = { input_tokens: 1_000_000, cached_input_tokens: 600_000, output_tokens: 100_000 };
const total = { input_tokens: 1_500_000, cached_input_tokens: 900_000, output_tokens: 130_000 };
const wholeThread = { input: 600_000, output: 130_000, cacheRead: 900_000, cacheWrite: 0 };
const thisRun = { input: 200_000, output: 30_000, cacheRead: 300_000, cacheWrite: 0 };

test("usage without a baseline is the reported total, cached share moved out of input", () => {
  expect(runUsage(total, null)).toEqual(wholeThread);
});

test("a baseline is subtracted from the raw counters before the cached share is moved out", () => {
  expect(runUsage(total, earlier)).toEqual(thisRun);
});

test("any counter below the baseline means codex reported this run on its own", () => {
  expect(runUsage(total, { ...earlier, output_tokens: 200_000 })).toEqual(wholeThread);
});

test("the baseline rollout is the exact session, never merely the newest one", () => {
  const mine = writeRollout("thread-a", earlier, new Date("2026-01-01"));
  writeRollout("thread-b", total, new Date("2026-01-02"));
  expect(findSessionRollout("thread-a")).toBe(mine);
  expect(findSessionRollout("thread-missing")).toBeNull();
});

async function run(resume: boolean, completed = true): Promise<AgentEvent[]> {
  const bin = join(dir, "codex");
  const lines = [
    { type: "thread.started", thread_id: "thread-a" },
    ...(completed ? [{ type: "turn.completed", usage: total }] : []),
  ];
  writeFileSync(bin, `#!/bin/sh\ncat <<'JSONL'\n${lines.map((l) => JSON.stringify(l)).join("\n")}\nJSONL\n`);
  chmodSync(bin, 0o755);
  const opts: RunOptions = {
    bin,
    cwd: dir,
    prompt: "Go",
    model: {
      key: "gpt",
      provider: "openai",
      name: "GPT",
      version: "1",
      runtime: "codex",
      id: "gpt",
      pricing: { inputPer1M: 1, cacheReadPer1M: 0.1, outputPer1M: 10 },
    },
    logPath: join(dir, "run.log"),
    readOnly: true,
    sessionRef: resume ? "thread-a" : undefined,
    resume,
  };
  const events: AgentEvent[] = [];
  for await (const ev of new CodexRuntime().run(opts)) events.push(ev);
  return events;
}

test("a resumed run reports and prices only what it added to the thread", async () => {
  writeRollout("thread-a", earlier);
  const events = await run(true);
  expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", ...thisRun });
  expect((events.find((e) => e.type === "cost") as any).usd).toBeCloseTo(0.53);
});

test("a fresh run reports and prices the full amount", async () => {
  writeRollout("thread-a", earlier);
  const events = await run(false);
  expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", ...wholeThread });
  expect((events.find((e) => e.type === "cost") as any).usd).toBeCloseTo(1.99);
});

test("a run whose stream drops before turn.completed recovers usage and cost from the rollout", async () => {
  writeRollout("thread-a", total);
  const events = await run(false, false);
  expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", ...wholeThread });
  expect((events.find((e) => e.type === "cost") as any).usd).toBeCloseTo(1.99);
});

test("a resumed run that drops bills only the rollout's growth over the baseline", async () => {
  const rollout = writeRollout("thread-a", earlier);
  const bin = join(dir, "codex");
  const line = { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: total } } };
  writeFileSync(bin, `#!/bin/sh\necho '${JSON.stringify(line)}' >> '${rollout}'\necho '{"type":"thread.started","thread_id":"thread-a"}'\n`);
  chmodSync(bin, 0o755);
  const events: AgentEvent[] = [];
  const opts = {
    bin, cwd: dir, prompt: "Go", logPath: join(dir, "run.log"), readOnly: true, sessionRef: "thread-a", resume: true,
    model: { key: "gpt", provider: "openai", name: "GPT", version: "1", runtime: "codex", id: "gpt", pricing: { inputPer1M: 1, cacheReadPer1M: 0.1, outputPer1M: 10 } },
  } as RunOptions;
  for await (const ev of new CodexRuntime().run(opts)) events.push(ev);
  expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", ...thisRun });
  expect((events.find((e) => e.type === "cost") as any).usd).toBeCloseTo(0.53);
});

test("turn.completed usage wins over the rollout, so nothing is counted twice", async () => {
  writeRollout("thread-a", { input_tokens: 9_000_000, cached_input_tokens: 0, output_tokens: 9_000_000 });
  const events = await run(false, true);
  expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", ...wholeThread });
});

test("a dropped run with no rollout reports zero usage", async () => {
  const events = await run(false, false);
  expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});
