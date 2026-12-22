import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeRuntime } from "./claude";
import { CodexRuntime } from "./codex";
import { checkGatewayLauncher, gatewayAuth } from "./gateway";
import { checkModelOffered } from "./availability";
import type { AgentEvent, RunOptions } from "./types";
import type { Model, TackConfig } from "../config/schema";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temp() { const dir = mkdtempSync(join(tmpdir(), "tack-gateway-")); dirs.push(dir); return dir; }
function model(runtime: "claude" | "codex"): Model {
  return { key: "gateway", name: "Gateway", provider: "openrouter", version: "1", runtime, id: "openrouter/auto-code", effort: "high" };
}
function options(m: Model): RunOptions { return { model: m, bin: `/missing-real-${m.runtime}`, prompt: "Do the work", cwd: "/tmp", logPath: "/tmp/tack-gateway-unused.log", readOnly: true }; }
function headless(runtime: ClaudeRuntime | CodexRuntime, opts: RunOptions): string[] {
  return (runtime as unknown as { buildCmd(opts: RunOptions): string[] }).buildCmd(opts);
}

for (const kind of ["claude", "codex"] as const) {
  for (const launcher of [{ bin: "ori", args: [kind] }, { bin: "/custom/wrapper", args: [] }]) {
    for (const interactive of [false, true]) {
      test(`${kind} ${interactive ? "interactive" : "headless"} routes model and effort through ${launcher.bin} and preserves remaining argv`, () => {
        const runtime = kind === "claude" ? new ClaudeRuntime() : new CodexRuntime();
        const direct = model(kind);
        const opts = { ...options(direct), resume: true, sessionRef: "session-ref", contextFile: "/context", addDirs: ["/extra"] };
        const command = (o: RunOptions) => {
          if (!interactive) return headless(runtime, o);
          const spec = runtime.interactiveCommand(o);
          return [spec.command, ...spec.args];
        };
        const original = command(opts);
        const stripped = original.slice(1);
        const modelIndex = stripped.indexOf(kind === "claude" ? "--model" : "-m");
        stripped.splice(modelIndex, 2);
        const effortIndex = kind === "claude" ? stripped.indexOf("--effort") : stripped.findIndex(v => v.startsWith("model_reasoning_effort=")) - 1;
        stripped.splice(effortIndex, 2);
        const routed = command({ ...opts, model: { ...direct, gateway: "openrouter", launcher } });
        expect(routed).toEqual([launcher.bin, ...launcher.args, "--model", direct.id, "--reasoning-effort", "high", "--", ...stripped]);
        expect(routed).not.toContain("--effort");
        expect(routed.some(v => v.startsWith("model_reasoning_effort="))).toBe(false);
        expect(command(opts)).toEqual(original);
      });
    }
  }
}

test("launcher preflight checks executability without executing a wrapper", () => {
  const dir = temp(), bin = join(dir, "wrapper"), touched = join(dir, "touched");
  writeFileSync(bin, `#!/bin/sh\ntouch '${touched}'\n`);
  const m = { ...model("claude"), gateway: "openrouter" as const, launcher: { bin, args: [] } };
  expect(() => checkGatewayLauncher(m)).toThrow(/wrapper.*install ori \(OpenRouter's CLI\) and run `ori login`/);
  chmodSync(bin, 0o755);
  checkGatewayLauncher(m);
  expect(existsSync(touched)).toBe(false);
  expect(() => checkGatewayLauncher({ ...m, launcher: { bin: join(dir, "missing"), args: [] } })).toThrow(/missing.*install ori/);
});

test("gateway auth uses only a nonblank environment key", () => {
  expect(gatewayAuth({ OPENROUTER_API_KEY: " key " })).toContain("signed-in");
  expect(gatewayAuth({ OPENROUTER_API_KEY: "  " })).toBe("unknown — run `ori login` if runs fail auth");
});

test("gateway models bypass the local runtime model offering", () => {
  let probed = false;
  expect(checkModelOffered({} as TackConfig, { ...model("codex"), gateway: "openrouter" }, { lister: () => { probed = true; return []; } })).toEqual({ ok: "unknown" });
  expect(probed).toBe(false);
});

for (const gateway of [false, true]) {
  for (const priced of [false, true]) {
    test(`claude ${gateway ? "gateway" : "direct"} ${priced ? "priced" : "unpriced"} usage, cost and model visibility`, async () => {
      const dir = temp(), bin = join(dir, "stream");
      const events = [
        { type: "assistant", message: { model: "first", content: [] } },
        { type: "assistant", message: { model: "first", content: [] } },
        { type: "assistant", message: { content: [] } },
        { type: "assistant", message: { model: "second", content: [] } },
        { type: "result", subtype: "success", total_cost_usd: 99, usage: { input_tokens: 100, output_tokens: 200 } },
      ];
      writeFileSync(bin, `#!/bin/sh\ncat <<'EVENTS'\n${events.map(e => JSON.stringify(e)).join("\n")}\nEVENTS\n`);
      chmodSync(bin, 0o755);
      const m: Model = { ...model("claude"), ...(priced ? { pricing: { inputPer1M: 1, outputPer1M: 2 } } : {}), ...(gateway ? { gateway: "openrouter", launcher: { bin, args: [] } } : {}) };
      const output: AgentEvent[] = [];
      for await (const ev of new ClaudeRuntime().run({ ...options(m), cwd: dir, bin, logPath: join(dir, "run.log") })) output.push(ev);
      expect(output.filter(e => e.type === "usage")).toEqual([{ type: "usage", input: 100, output: 200, cacheRead: 0, cacheWrite: 0 }]);
      expect(output.filter(e => e.type === "cost")).toEqual(gateway ? priced ? [{ type: "cost", usd: 0.0005, source: "pricing" }] : [] : [{ type: "cost", usd: 99, source: "runtime" }]);
      expect(output.filter(e => e.type === "log")).toEqual(gateway ? [{ type: "log", message: "routed to first" }, { type: "log", message: "routed to second" }] : []);
    });
  }
}

test("gateway flags omit reasoning effort when the model has none", () => {
  for (const kind of ["claude", "codex"] as const) {
    const runtime = kind === "claude" ? new ClaudeRuntime() : new CodexRuntime();
    const m: Model = { ...model(kind), effort: undefined, gateway: "openrouter", launcher: { bin: "ori", args: [kind] } };
    const cmd = headless(runtime, options(m));
    expect(cmd.slice(0, 5)).toEqual(["ori", kind, "--model", m.id, "--"]);
    expect(cmd).not.toContain("--reasoning-effort");
    if (kind === "codex") expect(cmd.slice(5, 8)).toEqual(["exec", "--json", "--skip-git-repo-check"]);
    else expect(cmd.slice(5, 9)).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
  }
});

for (const kind of ["claude", "codex"] as const) {
  test(`${kind} reports a missing gateway launcher as an error event and unsuccessful completion`, async () => {
    const dir = temp(), bin = join(dir, "missing-launcher"), logPath = join(dir, "run.log");
    const m: Model = { ...model(kind), gateway: "openrouter", launcher: { bin, args: [] } };
    const runtime = kind === "claude" ? new ClaudeRuntime() : new CodexRuntime();
    const events: AgentEvent[] = [];
    for await (const event of runtime.run({ ...options(m), cwd: dir, logPath })) events.push(event);
    expect(events.filter(event => event.type === "error")).toEqual([
      { type: "error", message: `Gateway launcher "${bin}" is not executable or on PATH; install ori (OpenRouter's CLI) and run \`ori login\`.` },
    ]);
    expect(events[0]?.type).toBe("error");
    expect(events.at(-1)).toMatchObject({ type: "done", ok: false });
    expect(existsSync(logPath)).toBe(false);
  });
}
