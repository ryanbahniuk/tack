import { expect, test } from "bun:test";
import { serveAgentExec, localHello, type AgentExecDeps } from "../src/remote/agent-exec";
import { decodeOutputFrame, encodeFrame, type AgentExecInput, type AgentExecOutput } from "../src/remote/frames";
import { runSpec } from "./remote-spec-fixture";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";

const encoder = new TextEncoder();
const hello: AgentExecInput = { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION };
const project: AgentExecInput = { type: "ensure_project", project: { name: "app", repo: "https://github.com/a/b", description: "app" } };
const prepare: AgentExecInput = { type: "prepare", sessionId: "ses_a", agentId: "agt_a", worktree: { kind: "fresh" } };
const chunk = (frame: AgentExecInput) => encoder.encode(encodeFrame(frame));
function fixture() {
  const output: AgentExecOutput[] = [];
  const cleaned: string[] = [], inbox: unknown[] = [], dispatched: unknown[] = [], feeds: unknown[] = [];
  const deps: AgentExecDeps = {
    hello: async () => localHello("box", { codex: "1" }),
    ensureProject: async () => "/repo",
    prepare: async () => ({ worktreePath: "/box/wt", branch: "tack/ses_a/agt_a", base: "base" }),
    dispatch: async frame => { dispatched.push(frame.spec.agentId); return "running"; },
    attach: async (frame, emit, signal) => {
      emit({ type: "attached", state: "running", lastSeq: frame.afterSeq });
      emit({ type: "phase", seq: frame.afterSeq + 1, label: "working" });
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
    inbox: frame => { inbox.push(frame); },
    monitorStart: async () => "running",
    feed: frame => { feeds.push(frame); },
    cleanup: async id => { cleaned.push(id); },
  };
  return { deps, output, cleaned, inbox, dispatched, feeds, write: (data: string) => output.push(decodeOutputFrame(data)) };
}

const dispatch: AgentExecInput = { type: "dispatch", spec: runSpec({ sessionId: "ses_a", agentId: "agt_a" }) };
const attach: AgentExecInput = { type: "attach", sessionId: "ses_a", agentId: "agt_a", afterSeq: 4 };

test("dispatch starts the run box-side and closing the control channel does not stop it", async () => {
  const f = fixture();
  async function* input() { for (const frame of [hello, project, prepare, dispatch]) yield chunk(frame); }
  await serveAgentExec(input(), f.write, f.deps);
  expect(f.output.map(x => x.type)).toEqual(["hello", "project", "prepared", "dispatched"]);
  expect(f.dispatched).toEqual(["agt_a"]);
});

test("attach replays after the cursor and a closed channel only ends the viewer", async () => {
  const f = fixture();
  async function* input() { for (const frame of [hello, project, attach]) yield chunk(frame); await Bun.sleep(5); }
  await serveAgentExec(input(), f.write, f.deps);
  expect(f.output.map(x => x.type)).toEqual(["hello", "project", "attached", "phase"]);
  expect(f.output[3]).toMatchObject({ seq: 5 });
});

test("inbox messages and feed events are acknowledged and reach the box without a laptop", async () => {
  const f = fixture();
  const messages: AgentExecInput[] = [
    { type: "cancel", sessionId: "ses_a", agentId: "agt_a" },
    { type: "context", sessionId: "ses_a", agentId: "agt_a", sharedContext: "new", agents: [] },
    { type: "amendment_verdict", sessionId: "ses_a", agentId: "agt_a", id: "amd_1", status: "accepted", note: "", revised: "" },
    { type: "flag_decision", sessionId: "ses_a", agentId: "agt_a", flagId: "bflag_1", decision: "approve" },
    { type: "feed", sessionId: "ses_a", events: [] },
  ];
  async function* input() { for (const frame of [hello, ...messages]) yield chunk(frame); }
  await serveAgentExec(input(), f.write, f.deps);
  expect(f.output.slice(1).map(x => x.type)).toEqual(["ack", "ack", "ack", "ack", "ack"]);
  expect(f.inbox.map(m => (m as { type: string }).type)).toEqual(["cancel", "context", "amendment_verdict", "flag_decision"]);
  expect(f.feeds).toHaveLength(1);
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
