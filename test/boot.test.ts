import { describe, expect, test } from "bun:test";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlan, resolveRecipe } from "../src/boot/recipe";
import { runSteps, startRun, stopRun, processAlive } from "../src/boot/exec";
import { resolveBootTarget } from "../src/boot/resolve";
import { BootRecipeSchema, ConfigSchema, type TackConfig } from "../src/config/schema";
import type { AgentRow } from "../src/db";

describe("boot recipes", () => {
  test("defaults and merges recipes", () => {
    expect(ConfigSchema.parse({ roles: { supervisor: "x", agent: "x", summary: "x" } }).bootRecipes).toEqual({});
    const config = { bootRecipes: { shared: { up: ["first"], env: { A: "a", B: "b" }, vars: { x: "old" }, workers: { a: "old", b: "keep" } } } } as unknown as TackConfig;
    const recipe = resolveRecipe(config, { name: "web", path: "/tmp", description: "web", boot: { recipe: "shared", up: ["second"], env: { A: "new" }, vars: { x: "new" }, workers: { a: "new" } } });
    expect(recipe.up).toEqual(["second"]); expect(recipe.env).toEqual({ A: "new", B: "b" }); expect(recipe.vars?.x).toBe("new"); expect(recipe.workers).toEqual({ a: "new", b: "keep" });
    expect(() => resolveRecipe(config, { name: "empty", path: "/tmp", description: "", boot: { workers: {} } })).toThrow("needs up, run or at least one worker");
    expect(resolveRecipe(config, { name: "worker", path: "/tmp", description: "", boot: { workers: { job: "true" } } }).workers).toEqual({ job: "true" });
    expect(BootRecipeSchema.safeParse({ workers: { "bad name": "true" } }).success).toBe(false);
  });
  test("templates quote commands and reject unknown values", () => {
    const ctx = { project: "my app", path: "/tmp/a b", session: "s", agent: "a", branch: "it's" };
    const plan = buildPlan({ vars: { service: "{project}" }, up: ["echo {service} {branch}"], url: "http://{service}", workers: { z: "echo {branch}", a: "echo {service}" } }, ctx);
    expect(plan.workers).toEqual([{ name: "a", run: "echo 'my app'" }, { name: "z", run: "echo 'it'\\''s'" }]);
    expect(plan.up[0]).toBe("echo 'my app' 'it'\\''s'"); expect(plan.url).toBe("http://my app");
    expect(() => buildPlan({ run: "echo {missing}" }, ctx)).toThrow("missing");
  });
  test("worktrees resolve with explicit selection", () => {
    const a = { id: "a", project_name: "web", worktree_path: "/a", workspace_type: "manual" } as AgentRow;
    const b = { ...a, id: "b", workspace_type: null, worktree_path: "/b" } as AgentRow;
    const fix = { ...a, id: "c", fix_target_pr_id: "pr_test" } as AgentRow;
    expect(resolveBootTarget([a, fix], "web", undefined, () => true).ok).toBe(true);
    expect(resolveBootTarget([a, b], "web", undefined, () => true).ok).toBe(false);
    expect(resolveBootTarget([a, b], "web", "b", () => true).ok).toBe(true);
    expect(resolveBootTarget([a], "web", undefined, () => false).ok).toBe(false);
  });
  test("executes steps and stops a detached process", () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-boot-"));
    try {
      const plan = buildPlan({ up: ["touch up"], down: ["touch down"], run: "sleep 30" }, { project: "x", path: dir, session: "s", agent: "a", branch: "b" });
      const log = join(dir, "log"); runSteps(plan, plan.up, log); expect(existsSync(join(dir, "up"))).toBe(true);
      const pid = startRun(plan, plan.run!, log); expect(processAlive(pid)).toBe(true); stopRun(pid);
      runSteps(plan, plan.down, log); expect(existsSync(join(dir, "down"))).toBe(true);
      expect(() => runSteps(plan, ["exit 7"], log)).toThrow("exit 7");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
