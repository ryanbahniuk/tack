import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNotRealRuntime, guarded } from "./guard-real-runtimes";

test("the guard rejects bare runtime names and absolute runtime paths outside scratch dirs", () => {
  for (const command of ["claude", "codex", "grok", "gh", "/usr/local/bin/claude", "/Users/dev/.tack/runtimes/claude/1/node_modules/.bin/claude"])
    expect(() => assertNotRealRuntime(command)).toThrow("real");
});

test("the guard allows runtime-named paths under the scratch dir and unrelated commands", () => {
  expect(() => assertNotRealRuntime(join(tmpdir(), "tack-x", "claude"))).not.toThrow();
  expect(() => assertNotRealRuntime("git")).not.toThrow();
});

test("a guarded launcher refuses a real runtime without calling through, in array and options form", () => {
  const calls: unknown[][] = [];
  const launcher = guarded((...args: unknown[]) => { calls.push(args); return "ran"; });
  expect(() => launcher(["claude", "--version"])).toThrow("real");
  expect(() => launcher({ cmd: ["codex"] })).toThrow("real");
  expect(() => launcher("grok", ["--version"])).toThrow("real");
  expect(calls).toEqual([]);
  expect(launcher(["git", "status"])).toBe("ran");
  expect(calls).toEqual([[["git", "status"]]]);
});
