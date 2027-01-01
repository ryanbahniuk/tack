import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupAgentSession, prepareAgentWorktree } from "../src/remote/agent-worktree";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-exec-wt-"))); dirs.push(dir);
  const repo = join(dir, "repo"), origin = join(dir, "origin.git"), root = join(dir, "worktrees");
  mkdirSync(repo);
  git(dir, "init", "--bare", "-q", origin);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test"); git(repo, "config", "user.email", "test@example.com"); git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "base"), "base"); git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "remote", "add", "origin", origin); git(repo, "push", "-q", "origin", "main");
  git(repo, "checkout", "-qb", "feature"); writeFileSync(join(repo, "feature"), "feature"); git(repo, "add", "."); git(repo, "commit", "-qm", "feature");
  const head = git(repo, "rev-parse", "HEAD"); git(repo, "push", "-q", "origin", "feature"); git(repo, "checkout", "-q", "main");
  return { repo, root, base, head };
}

test("prepares fresh, PR, review, pushed branch and continuation worktrees and cleans them up", () => {
  const { repo, root, base, head } = fixture();
  const prep = (agentId: string, worktree: Parameters<typeof prepareAgentWorktree>[1]["worktree"]) =>
    prepareAgentWorktree(repo, { type: "prepare", sessionId: "ses_a", agentId, worktree }, { root, defaultBranch: () => "origin/main" });
  const fresh = prep("agt_fresh", { kind: "fresh" });
  expect(fresh.base).toBe(base);
  const pr = prep("agt_pr", { kind: "pr", head: "feature" });
  expect(pr.base).toBe(head);
  const review = prep("agt_review", { kind: "review_pr", head: "feature", base: "main" });
  expect(review.base).toBe(base);
  git(repo, "update-ref", "refs/heads/tack/ses_a/agt_branch", head);
  const branch = prep("agt_branch", { kind: "branch", base });
  expect(branch.base).toBe(base);
  const continued = prep("agt_branch", { kind: "continue", remoteWorktreePath: branch.worktreePath });
  expect(continued.base).toBe(base);
  expect(git(branch.worktreePath, "rev-parse", "HEAD")).toBe(head);
  expect(() => prep("agt_branch", { kind: "continue", remoteWorktreePath: "/tmp/other" })).toThrow();
  const other = prepareAgentWorktree(repo, { type: "prepare", sessionId: "ses_other", agentId: "agt_other", worktree: { kind: "fresh" } }, { root, defaultBranch: () => "origin/main" });
  cleanupAgentSession([repo], "ses_a", root);
  expect(existsSync(join(root, "ses_a"))).toBe(false);
  expect(git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/tack/ses_a/")).toBe("");
  expect(existsSync(other.worktreePath)).toBe(true);
  expect(git(repo, "rev-parse", `refs/heads/${other.branch}`)).toBe(base);
}, 30_000);

test("box runtime writes context, streams events and parks unsigned work", async () => {
  const { createAgentExecDeps } = await import("../src/remote/agent-exec-runtime");
  const { ConfigSchema } = await import("../src/config/schema");
  const { repo, root } = fixture();
  const config = ConfigSchema.parse({ roles: { supervisor: "m", agent: "m", summary: "m" }, projects: [{ name: "app", path: repo, description: "app" }], agentSandbox: { allowedDomains: ["box.example"], unsandboxedCommands: ["npm ci"] }, models: [] }) as unknown as import("../src/config/schema").TackConfig;
  const captured: import("../src/remote/frames").AgentExecOutput[] = [];
  const deps = createAgentExecDeps({
    loadConfig: async () => config, worktreesDir: root, socketDir: join(root, "sockets"), logDir: join(root, "logs"), runtimeVersions: { codex: "fake" },
    ensureProject: async () => repo,
    resolveModelRuntime: () => ({ kind: "codex", bin: "fake", version: "1", policy: "off", satisfied: true }),
    selectRuntime: () => ({ kind: "codex", run: async function* (options: import("../src/runtimes").RunOptions) {
      expect(existsSync(options.contextFile!)).toBe(true);
      const context = readFileSync(options.contextFile!, "utf8");
      expect(context).toContain("contract");
      expect(context).toContain("Review agent agt_reviewed");
      expect(context).toContain("Review the change carefully");
      expect(context).toContain("## Running the app");
      expect(options.sandbox?.allowedDomains).toEqual(["box.example", "overlay.example"]);
      expect(options.sandbox?.unsandboxedCommands).toEqual(["npm ci", "bun test"]);
      expect(options.sandbox?.humanPaths?.writePaths).toContain(root);
      expect(options.sandbox?.humanPaths?.readPaths).toContain(join(homedir(), "remote-tools"));
      expect(options.routedPricing?.("provider/model")?.inputPer1M).toBe(3);
      const { relayRequest, gateRelay } = await import("../src/remote/relay");
      expect(await relayRequest(join(root, "sockets", "agt_runtime.sock"), { method: "coord", tool: "list_agents", args: {} })).toEqual({ content: [{ type: "text", text: "forwarded" }] });
      expect((await gateRelay(join(root, "sockets", "agt_runtime.sock"), "{}" )).code).toBe(0);
      const { appendFileSync } = await import("node:fs");
      appendFileSync(options.logPath, "box log\n");
      writeFileSync(join(options.cwd, "agent-work"), "work");
      yield { type: "text", text: "hello" } as const;
      yield { type: "done", ok: true } as const;
    } } as import("../src/runtimes").Runtime),
  });
  await deps.ensureProject({ name: "app", repo: "https://github.com/a/b", description: "app" });
  const wt = await deps.prepare(repo, { type: "prepare", sessionId: "ses_runtime", agentId: "agt_runtime", worktree: { kind: "fresh" } });
  const result = await deps.run({ type: "run", prompt: "do work", model: { key: "m", provider: "p", name: "m", version: "1", runtime: "codex", id: "m" }, pricing: { "provider/model": { inputPer1M: 3 } }, resume: false, fork: false,
    posture: { access: "write", network: "sandbox" }, contextInputs: { sharedContext: "contract", review: true, bootConfigured: true, persona: { name: "reviewer", description: "Review the change carefully" }, reviewedAgent: { id: "agt_reviewed", branch: "tack/a/b", base: "base" } }, sandboxOverlay: { allowedDomains: ["overlay.example"], readPaths: ["~/remote-tools"], writePaths: [root], unsandboxedCommands: ["bun test"] } }, wt, new AbortController().signal, frame => {
    captured.push(frame);
    if (frame.type === "rpc") deps.rpcResult!({ type: "rpc_result", id: frame.id, ok: true, result: frame.method === "gate" ? { code: 0 } : { content: [{ type: "text", text: "forwarded" }] } });
  });
  expect(result.ok).toBe(true);
  expect(captured.some(frame => frame.type === "event")).toBe(true);
  expect(captured.some(frame => frame.type === "log" && frame.chunk.includes("box log"))).toBe(true);
  expect(git(wt.worktreePath, "show", "HEAD:agent-work")).toBe("work");
  expect(git(wt.worktreePath, "cat-file", "-p", "HEAD")).not.toContain("gpgsig ");
  expect(existsSync(join(root, "sockets", "agt_runtime.sock"))).toBe(false);
  expect(git(repo, "rev-parse", `refs/heads/${wt.branch}`)).toBe(result.headSha);
  expect(git(wt.worktreePath, "status", "--porcelain")).toBe("");
  expect(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: wt.worktreePath }).status).not.toBe(0);
  git(repo, "update-ref", `refs/heads/${wt.branch}`, git(repo, "rev-parse", "refs/remotes/origin/main"));
  const resumed = await deps.prepare(repo, { type: "prepare", sessionId: "ses_runtime", agentId: "agt_runtime", worktree: { kind: "continue", remoteWorktreePath: wt.worktreePath } });
  expect(git(resumed.worktreePath, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "refs/remotes/origin/main"));
}, 30_000);

test("box cancellation aborts the injected runtime and parks its partial work", async () => {
  const { createAgentExecDeps } = await import("../src/remote/agent-exec-runtime");
  const { ConfigSchema } = await import("../src/config/schema");
  const { repo, root } = fixture();
  const config = ConfigSchema.parse({ roles: { supervisor: "m", agent: "m", summary: "m" }, projects: [{ name: "app", path: repo, description: "app" }], agentSandbox: { unsandboxedCommands: [] }, models: [] }) as unknown as import("../src/config/schema").TackConfig;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const deps = createAgentExecDeps({
    loadConfig: async () => config, worktreesDir: root, socketDir: join(root, "sockets"), logDir: join(root, "logs"), runtimeVersions: {},
    ensureProject: async () => repo,
    resolveModelRuntime: () => ({ kind: "codex", bin: "fake", version: "1", policy: "off", satisfied: true }),
    selectRuntime: () => ({ kind: "codex", run: async function* (options: import("../src/runtimes").RunOptions) {
      writeFileSync(join(options.cwd, "partial"), "partial");
      started();
      await new Promise<void>(resolve => options.signal!.addEventListener("abort", () => resolve(), { once: true }));
      yield { type: "done", ok: false } as const;
    } } as import("../src/runtimes").Runtime),
  });
  await deps.ensureProject({ name: "app", repo: "https://github.com/a/b", description: "app" });
  const wt = await deps.prepare(repo, { type: "prepare", sessionId: "ses_stop", agentId: "agt_stop", worktree: { kind: "fresh" } });
  const controller = new AbortController();
  const running = deps.run({ type: "run", prompt: "work", model: { key: "m", provider: "p", name: "m", version: "1", runtime: "codex", id: "m" }, pricing: {}, resume: false, fork: false,
    posture: { access: "write", network: "sandbox" }, contextInputs: {}, sandboxOverlay: {} }, wt, controller.signal, () => {});
  await ready; controller.abort();
  expect((await running).ok).toBe(false);
  expect(git(wt.worktreePath, "show", "HEAD:partial")).toBe("partial");
  expect(existsSync(join(root, "sockets", "agt_stop.sock"))).toBe(false);
}, 30_000);

test("EOF aborts a running box runtime, parks its work and removes its socket", async () => {
  const { createAgentExecDeps } = await import("../src/remote/agent-exec-runtime");
  const { serveAgentExec } = await import("../src/remote/agent-exec");
  const { encodeFrame } = await import("../src/remote/frames");
  const { REMOTE_PROTOCOL_VERSION, TACK_VERSION } = await import("../src/remote/protocol");
  const { ConfigSchema } = await import("../src/config/schema");
  const { repo, root } = fixture();
  const config = ConfigSchema.parse({ roles: { supervisor: "m", agent: "m", summary: "m" }, projects: [{ name: "app", path: repo, description: "app" }], models: [] }) as unknown as import("../src/config/schema").TackConfig;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const deps = createAgentExecDeps({
    loadConfig: async () => config, worktreesDir: root, socketDir: join(root, "sockets"), logDir: join(root, "logs"), runtimeVersions: {},
    ensureProject: async () => repo,
    resolveModelRuntime: () => ({ kind: "codex", bin: "fake", version: "1", policy: "off", satisfied: true }),
    selectRuntime: () => ({ kind: "codex", run: async function* (options: import("../src/runtimes").RunOptions) {
      writeFileSync(join(options.cwd, "partial-eof"), "saved");
      started();
      await new Promise<void>(resolve => options.signal!.addEventListener("abort", () => resolve(), { once: true }));
      yield { type: "done", ok: false } as const;
    } } as import("../src/runtimes").Runtime),
  });
  const frames: import("../src/remote/frames").AgentExecInput[] = [
    { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION },
    { type: "ensure_project", project: { name: "app", repo: "https://github.com/a/b", description: "app" } },
    { type: "prepare", sessionId: "ses_eof", agentId: "agt_eof", worktree: { kind: "fresh" } },
    { type: "run", prompt: "work", model: { key: "m", provider: "p", name: "m", version: "1", runtime: "codex", id: "m" }, pricing: {}, resume: false, fork: false,
      posture: { access: "write", network: "sandbox" }, contextInputs: {}, sandboxOverlay: {} },
  ];
  async function* input() { for (const frame of frames) yield new TextEncoder().encode(encodeFrame(frame)); await ready; }
  const output: string[] = [];
  await serveAgentExec(input(), frame => output.push(frame), deps);
  expect(output.map(frame => JSON.parse(frame).type).at(-1)).toBe("finished");
  expect(git(repo, "show", "refs/heads/tack/ses_eof/agt_eof:partial-eof")).toBe("saved");
  expect(existsSync(join(root, "sockets", "agt_eof.sock"))).toBe(false);
}, 30_000);

test("a reused PR-fix worktree resets to the freshly fetched PR head", () => {
  const { repo, root, head } = fixture();
  const frame = { type: "prepare" as const, sessionId: "ses_pr", agentId: "agt_fix", worktree: { kind: "pr" as const, head: "feature" } };
  const first = prepareAgentWorktree(repo, frame, { root });
  expect(first.base).toBe(head);
  git(repo, "checkout", "feature");
  writeFileSync(join(repo, "next"), "next"); git(repo, "add", "next"); git(repo, "commit", "-qm", "next");
  const next = git(repo, "rev-parse", "HEAD"); git(repo, "push", "origin", "feature"); git(repo, "checkout", "main");
  const reused = prepareAgentWorktree(repo, frame, { root });
  expect(reused.worktreePath).toBe(first.worktreePath);
  expect(reused.base).toBe(next);
  expect(git(reused.worktreePath, "rev-parse", "HEAD")).toBe(next);
}, 30_000);

test("cleanup deletes a session's staged push refs and leaves other sessions' alone", () => {
  const { repo, root, head } = fixture();
  git(repo, "update-ref", "refs/tack-push/ses_a/p1", head);
  git(repo, "update-ref", "refs/tack-push/ses_other/p1", head);
  cleanupAgentSession([repo], "ses_a", root);
  expect(git(repo, "for-each-ref", "--format=%(refname)", "refs/tack-push/")).toBe("refs/tack-push/ses_other/p1");
});

test("box monitor run uses an empty scratch dir, read-only with no shell, and a monitor-only relay, with no git", async () => {
  const { createAgentExecDeps } = await import("../src/remote/agent-exec-runtime");
  const { ConfigSchema } = await import("../src/config/schema");
  const { relayRequest } = await import("../src/remote/relay");
  const { root } = fixture();
  const config = ConfigSchema.parse({ roles: { supervisor: "m", agent: "m", summary: "m" }, projects: [], models: [] }) as unknown as import("../src/config/schema").TackConfig;
  const seen: import("../src/runtimes").RunOptions[] = [];
  const captured: import("../src/remote/frames").AgentExecOutput[] = [];
  const deps = createAgentExecDeps({
    loadConfig: async () => config, worktreesDir: root, socketDir: join(root, "sockets"), logDir: join(root, "logs"), runtimeVersions: {},
    resolveModelRuntime: () => ({ kind: "claude", bin: "fake", version: "1", policy: "off", satisfied: true }),
    selectRuntime: () => ({ kind: "claude", run: async function* (options: import("../src/runtimes").RunOptions) {
      seen.push(options);
      expect(readFileSync(options.contextFile!, "utf8")).toContain("monitor instructions");
      const socket = join(root, "sockets", "agt_mon.sock");
      expect(await relayRequest(socket, { method: "info" })).toEqual({ fixer: false, monitor: true });
      await expect(relayRequest(socket, { method: "coord", tool: "run_task", args: { command: "ls" } })).rejects.toThrow("not allowed");
      await expect(relayRequest(socket, { method: "coord", tool: "read_shared_context", args: {} })).rejects.toThrow("not allowed");
      expect(await relayRequest(socket, { method: "coord", tool: "flag_run", args: {} })).toEqual({ content: [{ type: "text", text: "forwarded" }] });
      yield { type: "done", ok: true } as const;
    } } as import("../src/runtimes").Runtime),
  });
  const wt = await deps.prepare(null, { type: "prepare", sessionId: "ses_mon", agentId: "agt_mon", worktree: { kind: "scratch" } });
  expect(wt).toEqual({ worktreePath: join(root, "ses_mon", "agt_mon"), branch: "", base: "" });
  expect(existsSync(wt.worktreePath)).toBe(true);
  const frame = { type: "run" as const, prompt: "review", model: { key: "m", provider: "p", name: "m", version: "1", runtime: "claude" as const, id: "m" }, pricing: {}, resume: false, fork: false,
    posture: { access: "read" as const, network: "none" as const }, contextInputs: { monitor: { context: "monitor instructions" } }, sandboxOverlay: {} };
  const emit = (out: import("../src/remote/frames").AgentExecOutput) => {
    captured.push(out);
    if (out.type === "rpc") deps.rpcResult!({ type: "rpc_result", id: out.id, ok: true, result: { content: [{ type: "text", text: "forwarded" }] } });
  };
  const result = await deps.run(frame, wt, new AbortController().signal, emit);
  expect(result).toEqual({ ok: true, headSha: "" });
  expect(seen[0]).toMatchObject({ cwd: wt.worktreePath, readOnly: true, disallowShell: true, agentSandbox: true });
  await expect(deps.run({ ...frame, posture: { access: "write", network: "none" } }, wt, new AbortController().signal, emit)).rejects.toThrow("read-only");
  await expect(deps.run({ ...frame, contextInputs: {} }, wt, new AbortController().signal, emit)).rejects.toThrow("monitor context");
  cleanupAgentSession([], "ses_mon", root);
  expect(existsSync(join(root, "ses_mon"))).toBe(false);
});
