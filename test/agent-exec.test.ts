import { expect, test } from "bun:test";
import { serveAgentExec, localHello, type AgentExecDeps } from "../src/remote/agent-exec";
import { decodeOutputFrame, encodeFrame, type AgentExecInput, type AgentExecOutput } from "../src/remote/frames";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";

const encoder = new TextEncoder();
const hello: AgentExecInput = { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION };
const project: AgentExecInput = { type: "ensure_project", project: { name: "app", repo: "https://github.com/a/b", description: "app" } };
const prepare: AgentExecInput = { type: "prepare", sessionId: "ses_a", agentId: "agt_a", worktree: { kind: "fresh" } };
const run: AgentExecInput = { type: "run", prompt: "test", model: { key: "m", provider: "p", name: "n", version: "1", runtime: "codex", id: "m" }, pricing: {}, resume: false, fork: false, posture: { access: "write", network: "sandbox" }, contextInputs: {}, sandboxOverlay: {} };
const chunk = (frame: AgentExecInput) => encoder.encode(encodeFrame(frame));
function fixture() {
  const output: AgentExecOutput[] = [];
  const cleaned: string[] = [];
  let aborted = false;
  const deps: AgentExecDeps = {
    hello: async () => localHello("box", { codex: "1" }),
    ensureProject: async () => "/repo",
    prepare: async () => ({ worktreePath: "/box/wt", branch: "tack/ses_a/agt_a", base: "base" }),
    run: async (_frame, _worktree, signal, emit) => {
      emit({ type: "event", event: { type: "text", text: "hello" } });
      await new Promise<void>(resolve => signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
      return { ok: false, headSha: "head" };
    },
    cleanup: async id => { cleaned.push(id); },
  };
  return { deps, output, cleaned, get aborted() { return aborted; }, write: (data: string) => output.push(decodeOutputFrame(data)) };
}

test("agent exec handles hello, project, preparation, events and cancellation", async () => {
  const f = fixture();
  async function* input() { for (const frame of [hello, project, prepare, run, { type: "cancel" } as const]) yield chunk(frame); }
  await serveAgentExec(input(), f.write, f.deps);
  expect(f.output.map(x => x.type)).toEqual(["hello", "project", "prepared", "event", "finished"]);
  expect(f.output.at(-1)).toEqual({ type: "finished", ok: false, headSha: "head" });
  expect(f.aborted).toBe(true);
});

test("agent exec aborts an active runtime on EOF", async () => {
  const f = fixture();
  async function* input() { for (const frame of [hello, project, prepare, run]) yield chunk(frame); }
  await serveAgentExec(input(), f.write, f.deps);
  expect(f.aborted).toBe(true);
  expect(f.output.at(-1)?.type).toBe("finished");
});

test("agent exec rejects an incompatible hello and routes cleanup", async () => {
  const f = fixture();
  async function* input() { for (const frame of [{ ...hello, protocolVersion: -1 }, hello, { type: "cleanup", sessionId: "ses_a" } as const]) yield chunk(frame); }
  await serveAgentExec(input(), f.write, f.deps);
  expect(f.output[0]?.type).toBe("error");
  expect(f.cleaned).toEqual(["ses_a"]);
});

test("hidden agent exec prints only NDJSON frames on stdout", async () => {
  const { existsSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "agent-exec-cli-")), bin = join(dir, "bin"), home = join(dir, "home");
  mkdirSync(bin); mkdirSync(home);
  for (const name of ["claude", "codex", "grok"]) { const path = join(bin, name); writeFileSync(path, "#!/bin/sh\nprintf 'fake-version\\n'\n"); chmodSync(path, 0o755); }
  try {
    const process = Bun.spawn([processExec(), join(import.meta.dir, "../bin/tack.ts"), "__agent-exec"], {
      env: { ...globalThis.process.env, TACK_HOME: home, PATH: bin }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    process.stdin.write(encodeFrame(hello)); process.stdin.end();
    const stdout = await new Response(process.stdout).text();
    const stderr = await new Response(process.stderr).text();
    expect(await process.exited).toBe(0);
    expect(stderr).toBe("");
    expect(existsSync(join(home, "config.ts"))).toBe(true);
    const response = decodeOutputFrame(stdout.trim());
    expect(response.type).toBe("hello");
    if (response.type === "hello") expect(response.runtimes).toEqual({ claude: "fake-version", codex: "fake-version", grok: "fake-version" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function processExec(): string { return process.execPath; }

test("a failed preparation cannot reuse an earlier prepared worktree", async () => {
  const f = fixture();
  let attempts = 0, runs = 0;
  const prepareProject = f.deps.prepare;
  f.deps.prepare = async (...args) => { if (++attempts === 2) throw new Error("prepare failed"); return prepareProject(...args); };
  f.deps.run = async () => { runs++; return { ok: true, headSha: "unexpected" }; };
  async function* input() { for (const frame of [hello, project, prepare, prepare, run]) yield chunk(frame); }
  await serveAgentExec(input(), f.write, f.deps);
  expect(runs).toBe(0);
  expect(f.output.slice(-2)).toMatchObject([{ type: "error", stage: "prepare" }, { type: "error", stage: "run" }]);
});

test("process shutdown aborts the runtime even while stdin remains open", async () => {
  const f = fixture();
  const controller = new AbortController();
  async function* input() {
    for (const frame of [hello, project, prepare, run]) yield chunk(frame);
    await new Promise<void>(() => {});
  }
  await serveAgentExec(input(), data => {
    f.write(data);
    if (decodeOutputFrame(data).type === "event") setTimeout(() => controller.abort(), 0);
  }, f.deps, controller.signal);
  expect(f.aborted).toBe(true);
  expect(f.output.at(-1)?.type).toBe("finished");
});

test("a broken output channel aborts the runtime instead of leaving it running", async () => {
  const f = fixture();
  let aborted = false;
  f.deps.run = async (_frame, _worktree, signal, emit) => {
    const stopped = new Promise<void>(resolve => signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
    emit({ type: "event", event: { type: "text", text: "hello" } });
    await stopped;
    return { ok: false, headSha: "head" };
  };
  async function* input() { for (const frame of [hello, project, prepare, run]) yield chunk(frame); }
  await serveAgentExec(input(), data => { if (decodeOutputFrame(data).type === "event") throw new Error("broken pipe"); }, f.deps);
  expect(aborted).toBe(true);
});

test("each run requires a newly prepared worktree", async () => {
  const f = fixture();
  let runs = 0;
  f.deps.run = async () => { runs++; return { ok: true, headSha: "head" }; };
  async function* input() {
    for (const frame of [hello, project, prepare, run]) yield chunk(frame);
    await Bun.sleep(1);
    yield chunk(run);
  }
  await serveAgentExec(input(), f.write, f.deps);
  expect(runs).toBe(1);
  expect(f.output.at(-1)).toMatchObject({ type: "error", stage: "run", message: "prepare required" });
});

test("hidden agent exec exits on SIGTERM while stdin remains open", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "agent-exec-signal-")), bin = join(dir, "bin"), home = join(dir, "home");
  mkdirSync(bin); mkdirSync(home);
  for (const name of ["claude", "codex", "grok"]) { const path = join(bin, name); writeFileSync(path, "#!/bin/sh\nprintf 'fake-version\\n'\n"); chmodSync(path, 0o755); }
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../bin/tack.ts"), "__agent-exec"], {
    env: { ...process.env, TACK_HOME: home, PATH: bin }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  try {
    child.stdin.write(encodeFrame(hello));
    const reader = child.stdout.getReader();
    const first = await reader.read();
    expect(decodeOutputFrame(new TextDecoder().decode(first.value).trim()).type).toBe("hello");
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    await reader.cancel();
  } finally { child.kill(); rmSync(dir, { recursive: true, force: true }); }
});

test("agent exec prepares a scratch dir without ensure_project but still requires it for repo worktrees", async () => {
  const f = fixture();
  const scratch: AgentExecInput = { type: "prepare", sessionId: "ses_a", agentId: "agt_a", worktree: { kind: "scratch" } };
  async function* input() { for (const frame of [hello, scratch, prepare]) yield chunk(frame); }
  await serveAgentExec(input(), f.write, f.deps);
  expect(f.output.map(x => x.type)).toEqual(["hello", "prepared", "error"]);
  expect(f.output[2]).toMatchObject({ type: "error", stage: "prepare", message: "ensure_project required" });
});
