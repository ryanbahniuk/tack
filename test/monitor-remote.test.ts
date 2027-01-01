import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TackConfig } from "../src/config/schema";
import { createSession, deleteSession, getAgent } from "../src/db";
import { monitorReadPosition, runMonitorPass } from "../src/monitor/runner";
import { RemoteBackend, type RemoteTransport } from "../src/agent/remote-backend";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";
import type { AgentExecInput, AgentExecOutput } from "../src/remote/frames";
import { relayRequest, startAgentRelaySocket } from "../src/remote/relay";
import { recordSessionEvent } from "../src/session/events";
import { prepareSessionMonitor } from "../src/session/monitor";
import type { AgentEvent, RunOptions } from "../src/runtimes/types";

const sessions: string[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const id of sessions.splice(0)) deleteSession(id);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const permissions = { access: "read", canOpenPr: false, network: "none" } as const;
const box = { name: "box", ssh: "box", duties: { monitor: true } };
const baseConfig = {
  projects: [{ name: "app", path: "/tmp", description: "App" }],
  models: [{ key: "sonnet", id: "claude-sonnet", name: "Sonnet", runtime: "claude", provider: "anthropic", version: "5" }],
  roles: { agent: ["sonnet"], supervisor: ["sonnet"], summary: ["sonnet"] },
  personas: [
    { name: "builder", description: "Build", runtime: "claude", model: ["sonnet"], permissions: { access: "write", canOpenPr: true, network: "sandbox" } },
    { name: "monitor", description: "Look for security issues.", runtime: "claude", model: ["sonnet"], permissions },
  ],
} as unknown as TackConfig;
const remoteConfig = { ...baseConfig, hosts: [box] } as unknown as TackConfig;

function setup(config: TackConfig) {
  const session = createSession({});
  sessions.push(session.id);
  const first = recordSessionEvent({ sessionId: session.id, source: "supervisor", type: "message", summary: "one" })!;
  const last = recordSessionEvent({ sessionId: session.id, source: "supervisor", type: "message", summary: "two" })!;
  const monitor = prepareSessionMonitor(session.id, config);
  return { session, monitor, range: { afterId: first.id - 1, toId: last.id } };
}

function fakeBox(script: (frame: AgentExecInput) => AgentExecOutput[]) {
  const sent: AgentExecInput[] = [];
  const queue: AgentExecOutput[] = [];
  const transport = (): RemoteTransport => ({
    send: frame => { sent.push(frame); queue.push(...script(frame)); },
    next: async () => queue.shift() ?? null,
    close: () => {},
  });
  return { sent, transport };
}
const hello: AgentExecOutput = { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { claude: "1" } };
const okRun = (extra: AgentExecOutput[] = []): AgentExecOutput[] => [
  ...extra,
  { type: "event", event: { type: "session", ref: "box-conv" } },
  { type: "event", event: { type: "usage", input: 10, output: 5, cacheRead: 1, cacheWrite: 0 } },
  { type: "event", event: { type: "cost", usd: 0.25, source: "pricing" } },
  { type: "event", event: { type: "done", ok: true } },
  { type: "finished", ok: true, headSha: "" },
];
const script = (runFrames: AgentExecOutput[]) => (frame: AgentExecInput): AgentExecOutput[] =>
  frame.type === "hello" ? [hello] : frame.type === "prepare" ? [{ type: "prepared", worktreePath: "/box/wt", branch: "", base: "" }] : frame.type === "run" ? runFrames : [];
const neverLocal = async function* (): AsyncGenerator<AgentEvent> { throw new Error("must not run locally"); };

describe("monitor pass on the box", () => {
  test("runs through the remote backend with a scratch prepare and no repo, and records cost, usage, resume and the cursor on the laptop", async () => {
    const { session, monitor, range } = setup(remoteConfig);
    const fake = fakeBox(script(okRun([{ type: "rpc", id: "r1", method: "coord", params: { tool: "list_session_events", args: { afterId: range.afterId } } }])));
    expect(await runMonitorPass(session.id, monitor.id, remoteConfig, range, { run: neverLocal, bin: () => "claude", remote: { transport: fake.transport } })).toBe(true);
    expect(fake.sent.map(f => f.type)).toEqual(["hello", "prepare", "run", "rpc_result"]);
    expect(fake.sent[1]).toMatchObject({ type: "prepare", agentId: monitor.id, worktree: { kind: "scratch" } });
    const run = fake.sent[2] as Extract<AgentExecInput, { type: "run" }>;
    expect(run.posture).toEqual({ access: "read", network: "none" });
    expect(run.resume).toBe(false);
    expect((run.contextInputs.monitor as { context: string }).context).toContain("Look for security issues.");
    expect(run.prompt).toContain("list_session_events");
    const rpc = fake.sent[3] as Extract<AgentExecInput, { type: "rpc_result" }>;
    expect(rpc.ok).toBe(true);
    expect(JSON.stringify(rpc.result)).toContain("one");
    const after = getAgent(monitor.id)!;
    expect(after).toMatchObject({ placement: "remote", placement_host: "box", resume_ref: "box-conv", tokens_input: 10, tokens_output: 5, cache_read: 1, cost: 0.25 });
    expect(after.error).toBeNull();
    expect(monitorReadPosition(session.id)).toBe(range.toId);
  });

  test("a failed remote pass does not advance the cursor", async () => {
    const { session, monitor, range } = setup(remoteConfig);
    const fake = fakeBox(script([{ type: "event", event: { type: "error", message: "boom" } }, { type: "event", event: { type: "done", ok: false } }, { type: "finished", ok: false, headSha: "" }]));
    expect(await runMonitorPass(session.id, monitor.id, remoteConfig, range, { run: neverLocal, bin: () => "claude", remote: { transport: fake.transport } })).toBe(false);
    expect(monitorReadPosition(session.id)).toBe(0);
    expect(getAgent(monitor.id)!.error).toBe("boom");
  });

  test("a connect failure before the run falls back to a local pass and records why", async () => {
    const { session, monitor, range } = setup(remoteConfig);
    const runs: RunOptions[] = [];
    const local = async function* (options: RunOptions): AsyncGenerator<AgentEvent> {
      runs.push(options);
      yield { type: "session", ref: "local-conv" };
      yield { type: "done", ok: true };
    };
    const offline = () => { throw new Error("ssh: offline"); };
    expect(await runMonitorPass(session.id, monitor.id, remoteConfig, range, { run: local, bin: () => "claude", remote: { transport: offline } })).toBe(true);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ readOnly: true, disallowShell: true });
    const after = getAgent(monitor.id)!;
    expect(after.placement).toBe("local");
    expect(after.placement_reason).toContain("fallback: connect: ssh: offline");
    expect(after.resume_ref).toBe("local-conv");
    expect(monitorReadPosition(session.id)).toBe(range.toId);
  });

  test("without duties.monitor the pass never touches the transport", async () => {
    const { session, monitor, range } = setup(baseConfig);
    let used = false;
    const local = async function* (): AsyncGenerator<AgentEvent> { yield { type: "done", ok: true }; };
    expect(await runMonitorPass(session.id, monitor.id, baseConfig, range, { run: local, bin: () => "claude", remote: { transport: () => { used = true; throw new Error("no"); } } })).toBe(true);
    expect(used).toBe(false);
    expect(getAgent(monitor.id)!.placement).toBeNull();
  });
});

describe("relay allowlist", () => {
  const sockDir = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "mr-"))); dirs.push(dir); return join(dir, "r.sock"); };
  const handlers = (monitor?: boolean) => {
    const forwarded: string[] = [];
    return { forwarded, handlers: { monitor, forward: async (r: unknown) => { forwarded.push((r as { tool: string }).tool); return { content: [] }; }, runTask: async () => ({ ran: true }) } };
  };
  test("a monitor run may call only the four monitor tools", async () => {
    const h = handlers(true);
    const socket = sockDir();
    const started = await startAgentRelaySocket(socket, h.handlers);
    try {
      expect(await relayRequest(socket, { method: "info" })).toEqual({ fixer: false, monitor: true });
      for (const tool of ["list_session_events", "read_event", "list_sandbox_denials", "flag_run"]) await relayRequest(socket, { method: "coord", tool, args: {} });
      expect(h.forwarded).toEqual(["list_session_events", "read_event", "list_sandbox_denials", "flag_run"]);
      for (const tool of ["read_shared_context", "propose_amendment", "report_review", "run_task"]) await expect(relayRequest(socket, { method: "coord", tool, args: {} })).rejects.toThrow("not allowed");
    } finally { await started.close(); }
  });
  test("a non-monitor run cannot reach the monitor tools", async () => {
    const h = handlers(false);
    const socket = sockDir();
    const started = await startAgentRelaySocket(socket, h.handlers);
    try {
      for (const tool of ["list_session_events", "read_event", "list_sandbox_denials", "flag_run"]) await expect(relayRequest(socket, { method: "coord", tool, args: {} })).rejects.toThrow("not allowed");
      await relayRequest(socket, { method: "coord", tool: "read_shared_context", args: {} });
      expect(h.forwarded).toEqual(["read_shared_context"]);
    } finally { await started.close(); }
  });
  test("the laptop refuses monitor tools from a non-scratch run and coordination tools from a scratch run", async () => {
    const { session, monitor } = setup(remoteConfig);
    const run = (kind: "scratch" | "fresh", tool: string) => {
      const sent: AgentExecInput[] = [];
      const queue: AgentExecOutput[] = [{ type: "rpc", id: "x", method: "coord", params: { tool, args: {} } }, { type: "finished", ok: true, headSha: "" }];
      const backend = new RemoteBackend({ host: box, sessionId: session.id, agentId: monitor.id, repoPath: "/tmp", branch: "b", worktree: { kind }, logPath: "/tmp/x.log",
        run: { type: "run", prompt: "", model: baseConfig.models[0]!, pricing: {}, resume: false, fork: false, posture, contextInputs: {}, sandboxOverlay: {} },
        transport: () => ({ send: f => { sent.push(f); }, next: async () => queue.shift() ?? null, close: () => {} }) });
      (backend as unknown as { channel: unknown }).channel = { send: (f: AgentExecInput) => { sent.push(f); }, next: async () => queue.shift() ?? null, close: () => {} };
      return (async () => { for await (const _ of backend.run()) void _; return sent.find(f => f.type === "rpc_result") as Extract<AgentExecInput, { type: "rpc_result" }>; })();
    };
    const posture = { access: "read", network: "none" } as const;
    expect((await run("fresh", "list_session_events")).ok).toBe(false);
    expect((await run("scratch", "read_shared_context")).ok).toBe(false);
    expect((await run("scratch", "list_sandbox_denials")).ok).toBe(true);
  });
});
