import { expect, test } from "bun:test";
import type { TackConfig } from "../src/config/schema";
import { createSession, deleteSession, getAgent, getPrimaryLock, listRecentSessionEvents } from "../src/db";
import { prepareAgent, runAgent } from "../src/agent/execute";
import { primaryWorktreePath } from "../src/worktree/worktree";
import { readArtifact } from "../src/artifacts/store";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";
import type { AgentExecInput, AgentExecOutput } from "../src/remote/frames";

 test("remote runner persists events and brings the branch and diff home under the primary lock", async () => {
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = { hosts: [{ name: "box", ssh: "box" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }, { name: "fixer", description: "fix", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }] } as TackConfig;
  const agent = prepareAgent({ session, project, model, prompt: "build" });
  const sent: AgentExecInput[] = [], calls: string[][] = [];
  const frames: AgentExecOutput[] = boxFrames([
    { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } },
    { type: "project", repoPath: "/box/repo" }, { type: "prepared", worktreePath: "/box/worktree", branch: `tack/${session.id}/${agent.id}`, base: "base" },
    { type: "event", event: { type: "session", ref: "conversation" } }, { type: "event", event: { type: "text", text: "done" } },
    { type: "event", event: { type: "done", ok: true, summary: "result" } }, { type: "finished", ok: true, headSha: "new" },
  ]);
  try {
    const events = await Array.fromAsync(runAgent(agent.id, config, { remote: {
      transport: () => ({ send: frame => sent.push(frame), next: async () => { expect(getPrimaryLock(session.id, project.name)?.holder_agent_id).toBe(agent.id); return frames.shift() ?? null; }, close: () => {} }),
      url: () => "/box/repo", git: (_cwd, args) => { calls.push(args); if (args[0] === "rev-parse" && args[2]?.startsWith("refs/heads")) throw new Error("missing"); if (args[0] === "rev-parse") return "new"; if (args[0] === "diff") return "a local diff"; return ""; },
    } }));
    const row = getAgent(agent.id)!;
    expect(events.map(e => e.type)).toEqual(["session", "text", "done"]);
    expect(row).toMatchObject({ placement: "remote", placement_host: "box", remote_worktree_path: "/box/worktree", worktree_path: primaryWorktreePath(session.id, project.name), diff_base: "base", resume_ref: "conversation", status: "done" });
    expect(readArtifact(row.diff_ref!)).toBe("a local diff");
    expect(readArtifact(row.output_ref!)).toBe("result");
    expect(calls.find(args => args[0] === "update-ref")?.at(-1)).toBe("0".repeat(40));
    expect(sent.map(frame => frame.type)).toEqual(["hello", "ensure_project", "prepare", "dispatch", "attach"]);
    expect(getPrimaryLock(session.id, project.name)).toBeNull();
    expect(listRecentSessionEvents(session.id, { agentId: agent.id, limit: 50 })).toContainEqual(expect.objectContaining({ type: "status", summary: expect.stringContaining("placement: remote @box") }));
  } finally { deleteSession(session.id); }
});

test("an auto placement falls back locally when the box lacks the runtime", async () => {
  const { spyOn } = await import("bun:test");
  const worktrees = await import("../src/worktree/worktree");
  const resolution = await import("../src/runtimes/resolve");
  const availability = await import("../src/runtimes/availability");
  const { CodexRuntime } = await import("../src/runtimes/codex");
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = { hosts: [{ name: session.id, ssh: "box" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", permissions: { access: "read", canOpenPr: false, network: "none" } }] } as TackConfig;
  const agent = prepareAgent({ session, project, model, prompt: "build" });
  const mocks = [
    spyOn(availability, "checkModelOffered").mockReturnValue({ ok: true }),
    spyOn(worktrees, "acquirePrimaryForBranch").mockReturnValue({ repo: "/tmp", path: "/tmp", branch: "test", base: "HEAD" }),
    spyOn(worktrees, "worktreeDiff").mockReturnValue(""),
    spyOn(resolution, "resolveRuntime").mockReturnValue({ kind: "codex", bin: "codex", version: "test", policy: "off", satisfied: true }),
    spyOn(CodexRuntime.prototype, "run").mockImplementation(async function* () { yield { type: "done", ok: true }; }),
  ];
  try {
    const frames: AgentExecOutput[] = boxFrames([{ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: {} }]);
    await Array.fromAsync(runAgent(agent.id, config, { remote: { transport: () => ({ send: () => {}, next: async () => frames.shift() ?? null, close: () => {} }) } }));
    expect(getAgent(agent.id)).toMatchObject({ placement: "local", placement_reason: "fallback: hello: runtime codex is unavailable", status: "done" });
    expect(getPrimaryLock(session.id, project.name)).toBeNull();
  } finally { for (const mock of mocks) mock.mockRestore(); deleteSession(session.id); }
});

const DISPATCHED: AgentExecOutput = { type: "dispatched", state: "running" };
const ATTACHED: AgentExecOutput = { type: "attached", state: "running", lastSeq: 0 };
/** Setup frames pass through; journal frames get consecutive seqs, and a dispatch plus attach acknowledgement follow `prepared`. */
function boxFrames(list: unknown[]): AgentExecOutput[] {
  const out: AgentExecOutput[] = [];
  let seq = 0;
  for (const frame of list as Array<{ type: string }>) {
    out.push(["event", "finished", "log", "phase"].includes(frame.type) ? { ...frame, seq: ++seq } as AgentExecOutput : frame as AgentExecOutput);
    if (frame.type === "prepared") out.push(DISPATCHED, ATTACHED);
  }
  return out;
}

const remoteConfig = (sessionId: string, model: { key: string }, project: { name: string }, access: "read" | "write" = "write") => ({ hosts: [{ name: sessionId, ssh: "box" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", permissions: { access, canOpenPr: false, network: "sandbox" } }, { name: "fixer", description: "fix", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }] }) as unknown as TackConfig;

test("a box run that drops mid-run is re-attached after the last applied seq and is never dispatched or run twice", async () => {
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = remoteConfig(session.id, model, project);
  const agent = prepareAgent({ session, project, model, prompt: "build" });
  const sent: AgentExecInput[][] = [], delays: number[] = [];
  let branchExists = false;
  const hello: AgentExecOutput = { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } };
  try {
    const events = await Array.fromAsync(runAgent(agent.id, config, { sleep: async ms => { delays.push(ms); }, remote: {
      transport: () => {
        const index = sent.length, messages: AgentExecInput[] = []; sent.push(messages);
        const frames: AgentExecOutput[] = index === 0
          ? boxFrames([hello, { type: "project", repoPath: "/box/repo" }, { type: "prepared", worktreePath: "/box/worktree", branch: `tack/${session.id}/${agent.id}`, base: "base" }, { type: "event", event: { type: "session", ref: "remote-session" } }])
          : [hello, { type: "project", repoPath: "/box/repo" }, { type: "attached", state: "running", lastSeq: 1 },
            { type: "event", seq: 2, event: { type: "done", ok: true } }, { type: "finished", seq: 3, ok: true, headSha: "new" }];
        return { send: frame => messages.push(frame), next: async () => frames.shift() ?? null, close: () => {} };
      },
      url: () => "/box/repo", git: (_cwd, args) => {
        if (args[0] === "rev-parse" && args[1] === "--verify") { if (!branchExists) throw new Error("missing"); return "new"; }
        if (args[0] === "rev-parse") return "new";
        if (args[0] === "update-ref") branchExists = true;
        return "";
      },
    } }));
    expect(delays).toEqual([1000]);
    expect(events.map(event => event.type)).toEqual(["session", "done"]);
    expect(sent.flat().filter(frame => frame.type === "dispatch")).toHaveLength(1);
    expect(sent[1]!.find(frame => frame.type === "attach")).toMatchObject({ afterSeq: 1 });
    expect(getAgent(agent.id)).toMatchObject({ placement: "remote", status: "done", remote_seq: 3, resume_ref: "remote-session" });
  } finally { deleteSession(session.id); }
});

test("a box run the box reports lost fails the agent and never falls back to a local rerun", async () => {
  const { spyOn } = await import("bun:test");
  const { CodexRuntime } = await import("../src/runtimes/codex");
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = remoteConfig(session.id, model, project);
  const agent = prepareAgent({ session, project, model, prompt: "build" });
  const hello: AgentExecOutput = { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } };
  let connects = 0;
  const local = spyOn(CodexRuntime.prototype, "run").mockImplementation(async function* () { yield { type: "done", ok: true }; });
  try {
    await Array.fromAsync(runAgent(agent.id, config, { sleep: async () => {}, remote: {
      transport: () => {
        const frames: AgentExecOutput[] = connects++ === 0
          ? boxFrames([hello, { type: "project", repoPath: "/box/repo" }, { type: "prepared", worktreePath: "/box/worktree", branch: `tack/${session.id}/${agent.id}`, base: "base" }, { type: "event", event: { type: "text", text: "partial" } }])
          : [hello, { type: "project", repoPath: "/box/repo" }, { type: "attached", state: "lost", lastSeq: 1 }, { type: "attach_end" }];
        return { send: () => {}, next: async () => frames.shift() ?? null, close: () => {} };
      },
      url: () => "/box/repo", git: (_cwd, args) => { if (args[0] === "rev-parse" && args[1] === "--verify") throw new Error("missing"); return args[0] === "rev-parse" ? "new" : ""; },
    } }));
    expect(local).not.toHaveBeenCalled();
    expect(getAgent(agent.id)).toMatchObject({ placement: "remote", status: "failed" });
    expect(getAgent(agent.id)?.error).toContain("died before finishing");
  } finally { local.mockRestore(); deleteSession(session.id); }
});

test("a stop requested while the box is unreachable is queued for the re-attach and the agent reads stopped", async () => {
  const { stopAgent } = await import("../src/session/lifecycle");
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = remoteConfig(session.id, model, project);
  const agent = prepareAgent({ session, project, model, prompt: "build" });
  const hello: AgentExecOutput = { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } };
  const controller = new AbortController();
  let connects = 0;
  try {
    await Array.fromAsync(runAgent(agent.id, config, { signal: controller.signal, sleep: async () => {}, remote: {
      transport: () => {
        if (connects++ > 0) throw new Error("offline");
        const frames = boxFrames([hello, { type: "project", repoPath: "/box/repo" }, { type: "prepared", worktreePath: "/box/worktree", branch: `tack/${session.id}/${agent.id}`, base: "base" }]);
        return { send: () => {}, next: async () => { const frame = frames.shift(); if (!frame) { stopAgent(agent.id); controller.abort(); return null; } return frame; }, close: () => {} };
      },
      url: () => "/box/repo", git: (_cwd, args) => { if (args[0] === "rev-parse" && args[1] === "--verify") throw new Error("missing"); return args[0] === "rev-parse" ? "new" : ""; },
    } }));
    expect(getAgent(agent.id)).toMatchObject({ status: "stopped", remote_cancel: 1 });
  } finally { deleteSession(session.id); }
});

test("remote-only placement fails when the host lacks its runtime", async () => {
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = { hosts: [{ name: session.id, ssh: "box" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", placement: "remote", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }] } as TackConfig;
  const agent = prepareAgent({ session, project, model, prompt: "build" });
  try {
    const frames: AgentExecOutput[] = boxFrames([{ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: {} }]);
    const events = await Array.fromAsync(runAgent(agent.id, config, { remote: { transport: () => ({ send: () => {}, next: async () => frames.shift() ?? null, close: () => {} }) } }));
    expect(events.map(event => event.type)).toEqual(["error", "done"]);
    expect(getAgent(agent.id)).toMatchObject({ placement: "remote", placement_reason: "hello: runtime codex is unavailable", status: "failed" });
    expect(getPrimaryLock(session.id, project.name)).toBeNull();
  } finally { deleteSession(session.id); }
});

test("a recently unreachable host is skipped without opening a transport", async () => {
  const { saveRemoteHost } = await import("../src/db");
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = { hosts: [{ name: session.id, ssh: "box" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", placement: "remote", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }] } as TackConfig;
  const agent = prepareAgent({ session, project, model, prompt: "build" });
  let opened = false;
  try {
    saveRemoteHost({ name: session.id, status: "unreachable", error: "offline", info: null, seenAt: null });
    await Array.fromAsync(runAgent(agent.id, config, { remote: { transport: () => { opened = true; throw new Error("must not connect"); } } }));
    expect(opened).toBe(false);
    expect(getAgent(agent.id)).toMatchObject({ placement: "remote", placement_reason: "connect: offline", status: "failed" });
  } finally { deleteSession(session.id); }
});

test("a checked-out primary parks its edits before remote work and does not show a reverted tree", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, dirname } = await import("node:path");
  const { remoteGit } = await import("../src/agent/remote-backend");
  const root = mkdtempSync(join(tmpdir(), "remote-primary-"));
  const repo = join(root, "repo"), box = join(root, "box.git"), worker = join(root, "worker");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: repo, description: "app", repo: "https://github.com/a/b" };
  const config = { hosts: [{ name: session.id, ssh: "box" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }, { name: "fixer", description: "fix", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }] } as TackConfig;
  const agent = prepareAgent({ session, project, model, prompt: "build" });
  const branch = `tack/${session.id}/${agent.id}`, primary = primaryWorktreePath(session.id, project.name);
  try {
    git(root, "init", "--bare", box); git(repo, "init");
    git(repo, "config", "user.name", "Test"); git(repo, "config", "user.email", "test@example.com");
    writeFileSync(join(repo, "file"), "base\n"); git(repo, "add", "file"); git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "base");
    const base = git(repo, "rev-parse", "HEAD");
    mkdirSync(dirname(primary), { recursive: true }); git(repo, "worktree", "add", "-b", branch, primary);
    writeFileSync(join(primary, "file"), "parked\n");
    const frames: AgentExecOutput[] = boxFrames([
      { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } },
      { type: "project", repoPath: box }, { type: "prepared", worktreePath: "/box/worktree", branch, base },
      { type: "event", event: { type: "done", ok: true } }, { type: "finished", ok: true, headSha: "ignored" },
    ]);
    await Array.fromAsync(runAgent(agent.id, config, { remote: {
      git: (cwd, args) => remoteGit(cwd, args), url: () => box,
      transport: () => ({ send: frame => {
        if (frame.type !== "dispatch") return;
        git(root, "clone", "--no-checkout", box, worker); git(worker, "checkout", branch);
        expect(readFileSync(join(worker, "file"), "utf8")).toBe("parked\n");
        writeFileSync(join(worker, "file"), "remote\n"); git(worker, "add", "file");
        git(worker, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "remote");
        git(worker, "push", "origin", `HEAD:refs/heads/${branch}`);
      }, next: async () => frames.shift() ?? null, close: () => {} }),
    } }));
    expect(git(repo, "show", `${branch}:file`)).toBe("remote");
    expect(git(primary, "status", "--porcelain")).toBe("");
    expect(git(primary, "branch", "--show-current")).toBe("");
  } finally { deleteSession(session.id); rmSync(primary, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
});

test("pre-run fallback fails the agent when the local login does not offer the model", async () => {
  const { spyOn } = await import("bun:test");
  const availability = await import("../src/runtimes/availability");
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = { hosts: [{ name: session.id, ssh: "box" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }, { name: "fixer", description: "fix", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }] } as TackConfig;
  const agent = prepareAgent({ session, project, model, prompt: "build" });
  const offered = spyOn(availability, "checkModelOffered").mockReturnValue({ ok: false, message: "model unavailable locally" });
  try {
    const frames: AgentExecOutput[] = boxFrames([{ type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: {} }]);
    await Array.fromAsync(runAgent(agent.id, config, { remote: { transport: () => ({ send: () => {}, next: async () => frames.shift() ?? null, close: () => {} }) } }));
    expect(getAgent(agent.id)).toMatchObject({ placement: "local", status: "failed", error: "model unavailable locally" });
    expect(offered).toHaveBeenCalledTimes(1);
  } finally { offered.mockRestore(); deleteSession(session.id); }
});

test("remote PR fix refuses a non-fast-forward handoff before any PR push", async () => {
  const { upsertSessionPr, listSessionPrs } = await import("../src/db");
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = { hosts: [{ name: session.id, ssh: "box" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }, { name: "fixer", description: "fix", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }] } as TackConfig;
  upsertSessionPr({ sessionId: session.id, projectName: "app", number: 3, url: "https://github.com/a/b/pull/3", state: "open", headBranch: "pr-head" });
  const pr = listSessionPrs(session.id)[0]!;
  const agent = prepareAgent({ session, project, model, prompt: "fix", prFix: true, sessionPrId: pr.id });
  const commands: string[][] = [], frames: AgentExecOutput[] = boxFrames([
    { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } },
    { type: "project", repoPath: "/box/repo" }, { type: "prepared", worktreePath: "/box/worktree", branch: `tack/${session.id}/${agent.id}`, base: "base" },
    { type: "event", event: { type: "done", ok: true } }, { type: "finished", ok: true, headSha: "new" },
  ]);
  try {
    await expect(Array.fromAsync(runAgent(agent.id, config, { remote: {
      transport: () => ({ send: () => {}, next: async () => frames.shift() ?? null, close: () => {} }), url: () => "/box/repo",
      git: (_cwd, args) => { commands.push(args); if (args[0] === "merge") throw new Error("not possible to fast-forward"); if (args[0] === "rev-parse" && args[2]?.includes(`tack/${session.id}`)) throw new Error("missing"); return args[0] === "rev-parse" ? "new" : ""; },
    } }))).rejects.toThrow("Cannot fast-forward PR head pr-head");
    expect(commands.some(args => args[0] === "push" && args.some(arg => arg.includes("pr-head")))).toBe(false);
    expect(getPrimaryLock(session.id, project.name)).toBeNull();
  } finally { deleteSession(session.id); }
});

for (const kind of ["worker", "pr"] as const) test(`remote ${kind} review prepares the reviewed source`, async () => {
  const { getDb, upsertSessionPr, listSessionPrs } = await import("../src/db");
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = { hosts: [{ name: session.id, ssh: "box" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", permissions: { access: "read", canOpenPr: false, network: "none" } }] } as TackConfig;
  const source = prepareAgent({ session, project, model, prompt: "work" });
  const base = "a".repeat(40);
  getDb().prepare("UPDATE agents SET branch = ?, diff_base = ? WHERE id = ?").run("worker-branch", base, source.id);
  upsertSessionPr({ sessionId: session.id, projectName: "app", number: 3, url: "https://github.com/a/b/pull/3", state: "open", headBranch: "pr-head", baseBranch: "main" });
  const pr = listSessionPrs(session.id)[0]!;
  const agent = prepareAgent({ session, project, model, prompt: "review", ...(kind === "worker" ? { reviewsAgentId: source.id } : { sessionPrId: pr.id }) });
  const frames: AgentExecOutput[] = boxFrames([
    { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } },
    { type: "project", repoPath: "/box/repo" }, { type: "prepared", worktreePath: "/box/worktree", branch: `tack/${session.id}/${agent.id}`, base },
    { type: "event", event: { type: "done", ok: true } }, { type: "finished", ok: true, headSha: "new" },
  ]);
  const sent: AgentExecInput[] = [], commands: string[][] = [];
  try {
    await Array.fromAsync(runAgent(agent.id, config, { remote: {
      transport: () => ({ send: frame => sent.push(frame), next: async () => frames.shift() ?? null, close: () => {} }), url: () => "/box/repo",
      git: (_cwd, args) => { commands.push(args); if (args[0] === "rev-parse" && args[1] === "--verify" && args[2] !== "refs/heads/worker-branch") throw new Error("missing"); return args[0] === "rev-parse" ? base : ""; },
    } }));
    const prepare = sent.find(frame => frame.type === "prepare");
    expect(prepare).toMatchObject(kind === "worker" ? { worktree: { kind: "branch", base } } : { worktree: { kind: "review_pr", head: "pr-head", base: "main" } });
    if (kind === "worker") expect(commands.find(args => args[0] === "push")?.at(-1)).toContain("refs/heads/worker-branch:");
  } finally { deleteSession(session.id); }
});

test("a continued remote conversation stays on its recorded host and remote worktree", async () => {
  const { getDb } = await import("../src/db");
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = { hosts: [{ name: "new-host", ssh: "new" }, { name: "old-host", ssh: "old" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }, { name: "fixer", description: "fix", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }] } as TackConfig;
  const agent = prepareAgent({ session, project, model, prompt: "work" });
  getDb().prepare("UPDATE agents SET placement = 'remote', placement_host = 'old-host', remote_worktree_path = ?, resume_ref = ?, branch = ?, diff_base = ? WHERE id = ?").run("/box/original", "conversation", `tack/${session.id}/${agent.id}`, "base", agent.id);
  const frames: AgentExecOutput[] = boxFrames([
    { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } },
    { type: "project", repoPath: "/box/repo" }, { type: "prepared", worktreePath: "/box/original", branch: `tack/${session.id}/${agent.id}`, base: "base" },
    { type: "event", event: { type: "done", ok: true } }, { type: "finished", ok: true, headSha: "new" },
  ]);
  const sent: AgentExecInput[] = []; let host = "";
  try {
    await Array.fromAsync(runAgent(agent.id, config, { resume: true, remote: {
      transport: value => { host = value.name; return { send: frame => sent.push(frame), next: async () => frames.shift() ?? null, close: () => {} }; }, url: () => "/box/repo",
      git: (_cwd, args) => args[0] === "rev-parse" ? "new" : "",
    } }));
    expect(host).toBe("old-host");
    expect(sent.find(frame => frame.type === "prepare")).toMatchObject({ worktree: { kind: "continue", remoteWorktreePath: "/box/original" } });
    expect(sent.find(frame => frame.type === "dispatch")).toMatchObject({ spec: { resume: true, sessionRef: "conversation" } });
  } finally { deleteSession(session.id); }
});

test("remote PR fix hands the fast-forwarded PR branch to post-fix under its primary lock", async () => {
  const { upsertSessionPr, listSessionPrs, releasePrimaryLock } = await import("../src/db");
  const session = createSession({});
  const model = { key: "m", id: "m", provider: "p", name: "n", version: "1", runtime: "codex" as const };
  const project = { name: "app", path: "/tmp", description: "app", repo: "https://github.com/a/b" };
  const config = { hosts: [{ name: session.id, ssh: "box" }], models: [model], projects: [project], roles: { agent: "m" }, prWatch: { autoPush: true, reply: false }, personas: [{ name: "builder", description: "build", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }, { name: "fixer", description: "fix", model: ["m"], runtime: "codex", permissions: { access: "write", canOpenPr: false, network: "sandbox" } }] } as TackConfig;
  upsertSessionPr({ sessionId: session.id, projectName: "app", number: 3, url: "https://github.com/a/b/pull/3", state: "open", headBranch: "pr-head" });
  const pr = listSessionPrs(session.id)[0]!;
  const agent = prepareAgent({ session, project, model, prompt: "fix", prFix: true, sessionPrId: pr.id });
  const commands: string[][] = [], frames: AgentExecOutput[] = boxFrames([
    { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: { codex: "1" } },
    { type: "project", repoPath: "/box/repo" }, { type: "prepared", worktreePath: "/box/worktree", branch: `tack/${session.id}/${agent.id}`, base: "base" },
    { type: "event", event: { type: "done", ok: true } }, { type: "finished", ok: true, headSha: "new" },
  ]);
  try {
    await Array.fromAsync(runAgent(agent.id, config, { remote: {
      transport: () => ({ send: () => {}, next: async () => frames.shift() ?? null, close: () => {} }), url: () => "/box/repo",
      git: (_cwd, args) => { commands.push(args); if (args[0] === "rev-parse" && args[2]?.includes(`tack/${session.id}`)) throw new Error("missing"); return args[0] === "rev-parse" ? "new" : ""; },
    } }));
    expect(commands).toContainEqual(["merge", "--ff-only", `tack/${session.id}/${agent.id}`]);
    expect(getAgent(agent.id)).toMatchObject({ status: "done", branch: "pr-head", worktree_path: primaryWorktreePath(session.id, project.name) });
    expect(getPrimaryLock(session.id, project.name)?.holder_agent_id).toBe(agent.id);
    const { spyOn } = await import("bun:test");
    const worktrees = await import("../src/worktree/worktree");
    const prs = await import("../src/projects/prs");
    const { postFix } = await import("../src/prwatch/watch");
    const mocks = [
      spyOn(worktrees, "commitWorktreeAsync").mockResolvedValue(false),
      spyOn(worktrees, "worktreeHead").mockResolvedValue("new"),
      spyOn(worktrees, "ensureSignedCommits").mockResolvedValue({ status: "skipped" }),
    ];
    const push = spyOn(prs, "pushBranch").mockResolvedValue({ ok: true });
    try {
      await postFix(getAgent(agent.id)!, pr, project, { ...config, prWatch: { autoPush: true, reply: false } } as TackConfig, () => {});
      expect(push).toHaveBeenCalledWith(primaryWorktreePath(session.id, project.name), "HEAD", "pr-head");
    } finally { for (const mock of mocks) mock.mockRestore(); push.mockRestore(); }
  } finally { releasePrimaryLock(session.id, project.name, agent.id); deleteSession(session.id); }
});
