import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexRuntime } from "../src/runtimes/codex";
import type { AgentEvent, RunOptions } from "../src/runtimes/types";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("a codex spawn failure (e.g. E2BIG) is the last error persisted, not masked by \"no recognizable output\"", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-codex-run-")));
  dirs.push(dir);
  const opts: RunOptions = {
    bin: join(dir, "missing-codex"),
    cwd: dir,
    prompt: "Go",
    model: { key: "gpt", provider: "openai", name: "GPT", version: "1", runtime: "codex", id: "gpt" },
    logPath: join(dir, "run.log"),
    readOnly: true,
  };
  const events: AgentEvent[] = [];
  for await (const ev of new CodexRuntime().run(opts)) events.push(ev);
  const errors = events.filter((e) => e.type === "error").map((e) => (e as any).message);
  expect(errors.length).toBe(1);
  expect(errors[0]).toMatch(/ENOENT/);
  expect(events.at(-1)).toMatchObject({ type: "done", ok: false });
});
