import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

async function boxRun(f: ReturnType<typeof fixture>, options: { sessionId: string; agentId: string; run: (options: import("../src/runtimes").RunOptions) => AsyncIterable<import("../src/runtimes").AgentEvent>; spec?: Partial<import("../src/remote/run-spec").RunSpec>; lifecycle?: Partial<import("../src/agent/pr-lifecycle").LifecycleDeps> }) {
  const { runSpecToCompletion } = await import("../src/agent/spec-runner");
  const { RunJournal, runJournalDir } = await import("../src/remote/journal");
  const { defaultLifecycleDeps } = await import("../src/agent/pr-lifecycle");
  const { ConfigSchema } = await import("../src/config/schema");
  const { runSpec } = await import("./remote-spec-fixture");
  const { repo, root } = f;
  const config = ConfigSchema.parse({ roles: { supervisor: "m", agent: "m", summary: "m" }, projects: [{ name: "app", path: repo, description: "app" }], agentSandbox: { allowedDomains: ["box.example"], unsandboxedCommands: ["npm ci"] }, models: [] }) as unknown as import("../src/config/schema").TackConfig;
  const wt = prepareAgentWorktree(repo, { type: "prepare", sessionId: options.sessionId, agentId: options.agentId, worktree: { kind: "fresh" } }, { root, defaultBranch: () => "origin/main" });
  const home = join(root, "home"), dir = runJournalDir(options.sessionId, options.agentId, home);
  const spec = runSpec({ sessionId: options.sessionId, agentId: options.agentId, worktree: { worktreePath: wt.worktreePath, branch: wt.branch, base: wt.base }, repoPath: repo, ...options.spec });
  const specPath = new RunJournal(dir).writeSpec(spec);
  const finished = runSpecToCompletion(specPath, {
    loadConfig: async () => config, home, logDir: join(root, "logs"), socketDir: join(root, "sockets"), inboxPollMs: 10, sleep: async () => {},
    resolveModelRuntime: () => ({ kind: "codex", bin: "fake", version: "1", policy: "off", satisfied: true }),
    selectRuntime: () => ({ kind: "codex", run: options.run } as unknown as import("../src/runtimes").Runtime),
    lifecycle: { ...defaultLifecycleDeps, ...options.lifecycle },
  });
  return { repo, root, home, dir, wt, specPath, finished };
}

test("box runtime writes context, answers coordination and gate box-side, journals events and parks unsigned work", async () => {
  const { readJournal } = await import("../src/remote/journal");
  const { relayRequest, gateRelay } = await import("../src/remote/relay");
  const { createBoxFlag } = await import("../src/remote/flag-store");
  const f = fixture();
  const socket = join(f.root, "sockets", "agt_runtime.sock"), home = join(f.root, "home");
  const answers: unknown[] = [];
  const run = await boxRun(f, {
    sessionId: "ses_runtime", agentId: "agt_runtime",
    spec: { contextInputs: { sharedContext: "contract", review: true, bootConfigured: true, persona: { name: "reviewer", description: "Review the change carefully" }, reviewedAgent: { id: "agt_reviewed", branch: "tack/a/b", base: "base" } }, pricing: { "provider/model": { inputPer1M: 3 } }, sandboxOverlay: { allowedDomains: ["overlay.example"], readPaths: ["~/remote-tools"], writePaths: ["/box/writable"], unsandboxedCommands: ["bun test"] } },
    run: async function* (options) {
      const context = readFileSync(options.contextFile!, "utf8");
      expect(context).toContain("contract");
      expect(context).toContain("Review agent agt_reviewed");
      expect(context).toContain("Review the change carefully");
      expect(context).toContain("## Running the app");
      expect(options.sandbox?.allowedDomains).toEqual(["box.example", "overlay.example"]);
      expect(options.sandbox?.unsandboxedCommands).toEqual(["npm ci", "bun test"]);
      expect(options.sandbox?.humanPaths?.writePaths).toContain("/box/writable");
      expect(options.sandbox?.humanPaths?.readPaths).toContain(join(homedir(), "remote-tools"));
      expect(options.routedPricing?.("provider/model")?.inputPer1M).toBe(3);
      answers.push(await relayRequest(socket, { method: "coord", tool: "read_shared_context", args: {} }));
      answers.push((await gateRelay(socket, JSON.stringify({ tool_name: "Bash" }))).code);
      createBoxFlag({ sessionId: "ses_runtime", agentId: "agt_runtime", reason: "r", severity: "high" }, home);
      answers.push((await gateRelay(socket, JSON.stringify({ tool_name: "Bash" }))).code);
      appendFileSync(options.logPath, "box log\n");
      writeFileSync(join(options.cwd, "agent-work"), "work");
      yield { type: "text", text: "hello" } as const;
      yield { type: "done", ok: true } as const;
    },
  });
  await run.finished;
  expect(answers).toEqual([{ content: [{ type: "text", text: "contract" }] }, 0, 2]);
  const frames = readJournal(run.dir);
  expect(frames.map(frame => frame.seq)).toEqual(frames.map((_, index) => index + 1));
  expect(frames.some(frame => frame.type === "event")).toBe(true);
  expect(frames.some(frame => frame.type === "log" && String(frame.chunk).includes("box log"))).toBe(true);
  expect(frames.at(-1)).toMatchObject({ type: "finished", ok: true });
  expect(JSON.parse(readFileSync(join(run.dir, "run.json"), "utf8"))).toMatchObject({ status: "finished", ok: true });
  expect(git(run.wt.worktreePath, "show", "HEAD:agent-work")).toBe("work");
  expect(git(run.wt.worktreePath, "cat-file", "-p", "HEAD")).not.toContain("gpgsig ");
  expect(existsSync(socket)).toBe(false);
  expect(git(run.repo, "rev-parse", `refs/heads/${run.wt.branch}`)).toBe((frames.at(-1) as { headSha: string }).headSha);
  expect(git(run.wt.worktreePath, "status", "--porcelain")).toBe("");
  expect(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: run.wt.worktreePath }).status).not.toBe(0);
}, 30_000);

test("a cancel inbox message aborts the box runtime and parks its partial work", async () => {
  const { readJournal } = await import("../src/remote/journal");
  const { writeInbox } = await import("../src/remote/agent-exec-runtime");
  const f = fixture();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const run = await boxRun(f, { sessionId: "ses_stop", agentId: "agt_stop", run: async function* (options) {
    writeFileSync(join(options.cwd, "partial"), "partial");
    started();
    await new Promise<void>(resolve => options.signal!.addEventListener("abort", () => resolve(), { once: true }));
    yield { type: "done", ok: false } as const;
  } });
  await ready;
  writeInbox(run.dir, { type: "cancel", sessionId: "ses_stop", agentId: "agt_stop" });
  await run.finished;
  expect(readJournal(run.dir).at(-1)).toMatchObject({ type: "finished", ok: false });
  expect(git(run.wt.worktreePath, "show", "HEAD:partial")).toBe("partial");
  expect(existsSync(join(f.root, "sockets", "agt_stop.sock"))).toBe(false);
}, 30_000);

test("the run finishes and journals every frame with no laptop attached, and the journal replays after the cursor", async () => {
  const { readJournal } = await import("../src/remote/journal");
  const f = fixture();
  const run = await boxRun(f, { sessionId: "ses_detached", agentId: "agt_detached", run: async function* () {
    yield { type: "text", text: "one" } as const;
    yield { type: "text", text: "two" } as const;
    yield { type: "done", ok: true } as const;
  } });
  await run.finished;
  const all = readJournal(run.dir);
  expect(readJournal(run.dir, 2)).toEqual(all.slice(2));
  expect(all.filter(frame => frame.type === "event")).toHaveLength(3);
}, 30_000);

test("an amendment verdict and context refresh delivered through the inbox surface on the next read", async () => {
  const { relayRequest } = await import("../src/remote/relay");
  const { writeInbox } = await import("../src/remote/agent-exec-runtime");
  const { readJournal, runJournalDir } = await import("../src/remote/journal");
  const f = fixture();
  const socket = join(f.root, "sockets", "agt_inbox.sock"), dir = runJournalDir("ses_inbox", "agt_inbox", join(f.root, "home"));
  const seen: string[] = [];
  const run = await boxRun(f, { sessionId: "ses_inbox", agentId: "agt_inbox", run: async function* () {
    const proposal = await relayRequest(socket, { method: "coord", tool: "propose_amendment", args: { proposal: "change X" } }) as { content: Array<{ text: string }> };
    seen.push(proposal.content[0]!.text);
    const id = (readJournal(dir).find(frame => frame.type === "coord" && frame.record === "amendment")!.data as { id: string }).id;
    writeInbox(dir, { type: "amendment_verdict", sessionId: "ses_inbox", agentId: "agt_inbox", id, status: "accepted", note: "fine", revised: "yes" });
    writeInbox(dir, { type: "context", sessionId: "ses_inbox", agentId: "agt_inbox", sharedContext: "revised contract", agents: [] });
    for (let attempt = 0; attempt < 100; attempt++) {
      const read = await relayRequest(socket, { method: "coord", tool: "read_shared_context", args: {} }) as { content: Array<{ text: string }> };
      if (read.content[0]!.text.includes("revised contract") && read.content[0]!.text.includes("accepted")) { seen.push(read.content[0]!.text); break; }
      await Bun.sleep(20);
    }
    yield { type: "done", ok: true } as const;
  } });
  await run.finished;
  expect(seen[0]).toBe("Amendment recorded (pending supervisor review). Continue with the current contract meanwhile.");
  expect(seen[1]).toContain("revised contract");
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
