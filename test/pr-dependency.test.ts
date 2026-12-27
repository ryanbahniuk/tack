import { afterEach, describe, expect, test } from "bun:test";
import { inferPackage, tagVersion, findRelease, scanReleases, probeCommitCi, type GhRunner, type CiProbe } from "../src/prwatch/dependency";
import { buildPrFixPrompt, readyToPromote } from "../src/prwatch/watch";

describe("release dependencies", () => {
  test("infers packages from matching manifests", () => {
    expect(inferPackage({ Gemfile: "" }, { "x.gemspec": "spec.name = 'chime-schemas'" })).toEqual({ ecosystem: "ruby", package: "chime-schemas" });
    expect(inferPackage({ Gemfile: "" }, { "x.gemspec": "" })?.package).toBe("x");
    expect(inferPackage({ "package.json": "{}" }, { "package.json": '{"name":"@a/b"}' })?.package).toBe("@a/b");
    expect(inferPackage({ "requirements.txt": "" }, { "pyproject.toml": '[project]\nname = "python-pkg"\nversion = "1"\n' })?.package).toBe("python-pkg");
    expect(inferPackage({ "go.mod": "" }, { "go.mod": "module example.org/pkg\n" })?.package).toBe("example.org/pkg");
    expect(inferPackage({ Gemfile: "" }, { "go.mod": "module x" })).toBeNull();
  });
  test("parses stable versions", () => {
    expect(tagVersion("foo-v1.2.3", "foo")).toBe("1.2.3");
    expect(tagVersion("foo/1.2", "foo")).toBe("1.2");
    expect(tagVersion("foo@v1.0", "foo")).toBe("1.0");
    expect(tagVersion("pre-1.0", "foo")).toBeNull();
    expect(tagVersion("v1.0-rc1", "foo")).toBeNull();
  });
  test("chooses the oldest containing stable prefixed release", async () => {
    const runner: GhRunner = async args => {
      if (args[0] === "release") return JSON.stringify([
        { tagName: "pkg-v1.2", createdAt: "2025-02-01", isDraft: false, isPrerelease: false },
        { tagName: "pkg-v1.1", createdAt: "2025-01-02", isDraft: false, isPrerelease: false },
        { tagName: "pkg-v1.0-rc1", createdAt: "2025-01-01", isPrerelease: true },
      ]);
      if (args[1]?.includes("/tags?")) return "[]";
      return JSON.stringify({ status: "ahead" });
    };
    expect(await findRelease("/tmp", "o/r", "abc", "2025-01-01", "pkg", runner)).toEqual({ tag: "pkg-v1.1", version: "1.1" });
  });
  test("renders dependency as instructions", () => {
    const p = buildPrFixPrompt({ pr: { number: 1, title: null, url: "https://example", head_branch: null }, conflict: false, baseBranch: null, items: [{ sourceId: "dep:x:1", kind: "dependency_release", author: "Tack", url: "", body: "Package: pkg\nVersion: 1" }] });
    expect(p).toContain("## Dependency release");
    expect(p).toContain("Package: pkg");
    expect(p).not.toContain("> Package: pkg");
    expect(p).toContain("never hand-edit a lockfile");
  });
  test("unresolved dependency blocks promotion", () => {
    expect(readyToPromote({ enabled: true, autoReady: true, isDraft: true, readyPromotedAt: null, mergeable: "MERGEABLE", prFixBusy: false, freshCount: 0, releasedCount: 0, feedback: [], checks: [], allowedAuthors: [], unresolvedDependencies: 1 })).toBe(false);
  });
});

test("migration creates unique dependency declarations", async () => {
  const { Database } = await import("bun:sqlite");
  const { migrate } = await import("../src/db/migrate");
  const db = new Database(":memory:");
  migrate(db);
  const columns = db.query("PRAGMA table_info(pr_dependencies)").all() as { name: string }[];
  expect(columns.map(c => c.name)).toContain("released_version");
  expect(columns.map(c => c.name)).toContain("feedback_id");
  db.close();
});

test("orders releases and tag-only candidates by their dates", async () => {
  const calls: string[] = [];
  const runner: GhRunner = async args => {
    const target = args[1] ?? ""; calls.push(target);
    if (args[0] === "release") return JSON.stringify([{ tagName: "pkg-v2.0", createdAt: "2025-03-01T00:00:00Z", isDraft: false, isPrerelease: false }]);
    if (target.includes("/tags?")) return JSON.stringify([{ name: "pkg-v1.0", commit: { sha: "tag-commit" } }]);
    if (target.includes("/commits/")) return JSON.stringify({ commit: { committer: { date: "2025-02-01T00:00:00Z" } } });
    return JSON.stringify({ status: "ahead" });
  };
  expect(await findRelease("/tmp", "o/r", "merge", "2025-01-01T00:00:00Z", "pkg", runner)).toEqual({ tag: "pkg-v1.0", version: "1.0" });
  expect(calls.some(c => c.includes("commits/tag-commit"))).toBe(true);
});

import { createSession, deleteSession, createAgent, upsertSessionPr, listSessionPrs, insertPrDependency, listPrDependencies, updatePrDependency, listPrFeedback, assignPrFeedback, recordPrFeedbackDecision, getAgent, setAgentStatus, getDb, countPrFixRunsSince, hasUnresolvedDependencies } from "../src/db";
import { watchDependencies, postFix, prFixCapReached } from "../src/prwatch/watch";
import { writePrFeedbackArtifact } from "../src/artifacts/store";
import { buildConversationReplyBody } from "../src/projects/prs";
import type { TackConfig, Project } from "../src/config/schema";

const dependencySessions: string[] = [];
afterEach(() => { for (const id of dependencySessions.splice(0)) deleteSession(id); });
function dependencyFixture() {
  const session = createSession({}); dependencySessions.push(session.id);
  upsertSessionPr({ sessionId: session.id, url: `https://github.com/a/up/pull/1`, number: 1, projectName: "up", state: "open" });
  upsertSessionPr({ sessionId: session.id, url: `https://github.com/a/down/pull/2`, number: 2, projectName: "down", state: "draft" });
  const prs = listSessionPrs(session.id);
  const upstream = prs.find(p => p.number === 1)!;
  const downstream = prs.find(p => p.number === 2)!;
  insertPrDependency(session.id, downstream.id, upstream.id, "ruby", "pkg");
  const config = { projects: [{ name: "up", path: "/tmp" }, { name: "down", path: "/tmp" }], prWatch: { maxFixRunsPerDay: 1, reply: false, autoPush: true } } as TackConfig;
  const dependency = () => listPrDependencies(session.id)[0]!;
  return { session, upstream, downstream, config, dependency };
}
function polling(state: string, release: { tag: string; version: string } | null = null, opts: { tagged?: boolean; ci?: CiProbe } = {}) {
  const ciCalls: string[] = [];
  return {
    poll: async () => ({ state, mergeable: null, status: { state: state.toUpperCase(), mergedAt: "2025-01-01T00:00:00Z", mergeCommit: { oid: "merge-sha-0123" }, mergeable: null, baseRefName: null, headRefOid: null, headRefName: null, url: "", title: null, comments: [], reviews: [] } }),
    scan: async () => ({ release, tagged: opts.tagged ?? !!release }),
    ci: async (_path: string, _repo: string, sha: string) => { ciCalls.push(sha); return opts.ci ?? { state: "none" as const, completedAt: null }; },
    ciCalls,
  };
}
test("merge, release and fixed post-fix transition once and unblock promotion", async () => {
  const f = dependencyFixture();
  await watchDependencies(f.session, f.config, () => {}, polling("merged"));
  expect(f.dependency()).toMatchObject({ status: "waiting_release", merge_sha: "merge-sha-0123", merged_at: "2025-01-01T00:00:00Z" });
  const release = polling("merged", { tag: "pkg-v1.2", version: "1.2" });
  await watchDependencies(f.session, f.config, () => {}, release);
  await watchDependencies(f.session, f.config, () => {}, release);
  const dep = f.dependency();
  expect(dep).toMatchObject({ status: "bump_queued", release_tag: "pkg-v1.2", released_version: "1.2" });
  const rows = listPrFeedback(f.downstream.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: dep.feedback_id, source_kind: "dependency_release", source_id: `dep:${dep.id}:1.2` });
  const agent = createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id, fixOrigin: "dependency" });
  assignPrFeedback([rows[0]!.id], agent.id);
  const ref = writePrFeedbackArtifact(f.session.id, f.downstream.id, rows[0]!.source_id, "reply", "Updated to 1.2.");
  recordPrFeedbackDecision(rows[0]!.id, "fixed", ref);
  setAgentStatus(agent.id, "done");
  await postFix(getAgent(agent.id)!, f.downstream, { path: "/tmp" } as Project, f.config, () => {});
  expect(f.dependency().status).toBe("bumped");
  expect(hasUnresolvedDependencies(f.session.id)).toBe(false);
  expect(readyToPromote({ enabled: true, autoReady: true, isDraft: true, readyPromotedAt: null, mergeable: "MERGEABLE", prFixBusy: false, freshCount: 0, releasedCount: 0, feedback: listPrFeedback(f.downstream.id), checks: [], allowedAuthors: [], unresolvedDependencies: 0 })).toBe(true);
  const text = buildConversationReplyBody([{ kind: "dependency_release", url: f.upstream.url, author: "Tack", original: "Ecosystem: ruby", reply: "Updated to 1.2." }]);
  expect(text).toContain("[Upstream release]"); expect(text).toContain("Updated to 1.2."); expect(text).not.toContain("@Tack");
});
test("closed upstream is abandoned and waiting release times out", async () => {
  const a = dependencyFixture(); await watchDependencies(a.session, a.config, () => {}, polling("closed"));
  expect(a.dependency().status).toBe("abandoned");
  const b = dependencyFixture(); updatePrDependency(b.dependency().id, { status: "waiting_release", merge_sha: "x", merged_at: "2020-01-01T00:00:00Z" });
  getDb().prepare("UPDATE pr_dependencies SET updated_at = ? WHERE id = ?").run("2020-01-01T00:00:00Z", b.dependency().id);
  await watchDependencies(b.session, b.config, () => {}, polling("merged"));
  expect(b.dependency().status).toBe("timed_out");
});
for (const verdict of ["failed", "declined"] as const) test(`${verdict} dependency run is failed`, async () => {
  const f = dependencyFixture();
  await watchDependencies(f.session, f.config, () => {}, polling("merged", { tag: "v1.0", version: "1.0" }));
  const row = listPrFeedback(f.downstream.id)[0]!;
  const agent = createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id, fixOrigin: "dependency" });
  assignPrFeedback([row.id], agent.id);
  if (verdict === "declined") recordPrFeedbackDecision(row.id, "declined", writePrFeedbackArtifact(f.session.id, f.downstream.id, row.source_id, "reply", "Unavailable"));
  setAgentStatus(agent.id, verdict === "failed" ? "failed" : "done");
  await postFix(getAgent(agent.id)!, f.downstream, { path: "/tmp" } as Project, f.config, () => {});
  expect(f.dependency()).toMatchObject({ status: "failed", detail: expect.any(String) });
});
test("dependency runs do not count towards the auto cap", () => {
  const f = dependencyFixture();
  createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id, fixOrigin: "dependency" });
  expect(countPrFixRunsSince(f.downstream.id, "2000-01-01")).toBe(0);
  expect(prFixCapReached(f.downstream.id, f.config).reached).toBe(false);
  createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id, fixOrigin: "auto" });
  expect(prFixCapReached(f.downstream.id, f.config)).toEqual({ reached: true, runs: 1 });
});

test("queued dependency starts despite the automatic fix cap", async () => {
  const { spyOn } = await import("bun:test");
  const prs = await import("../src/projects/prs");
  const detached = await import("../src/agent/detached");
  const worktrees = await import("../src/worktree/worktree");
  const { ConfigSchema } = await import("../src/config/schema");
  const { markAgentPostFixed, listPrFixAgents } = await import("../src/db");
  const { watchPr } = await import("../src/prwatch/watch");
  const f = dependencyFixture();
  const model = { key: "test", id: "test", name: "Test", runtime: "codex", provider: "test", version: "1" } as const;
  const config = ConfigSchema.parse({ models: [model], projects: [{ name: "down", path: "/tmp", description: "Test" }], roles: { agent: "test", supervisor: "test", summary: "test" } });
  config.roles = { supervisor: ["test"], summary: ["test"], projection: ["test"] };
  config.personas = ["builder", "monitor"].map(name => ({ name, description: name, model: ["test"], runtime: "codex", permissions: { access: "read", canOpenPr: false, network: "none" } }));
  config.prWatch.maxFixRunsPerDay = 1;
  const prior = createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id, fixOrigin: "auto" });
  setAgentStatus(prior.id, "failed"); markAgentPostFixed(prior.id, "failed");
  await watchDependencies(f.session, f.config, () => {}, polling("merged", { tag: "v1.0", version: "1.0" }));
  const spies = [
    spyOn(prs, "fetchPrStatus").mockResolvedValue({ state: "OPEN", isDraft: false, mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "sha", headRefName: "pr", url: f.downstream.url, title: "PR", comments: [], reviews: [] }),
    spyOn(prs, "fetchReviewThreads").mockResolvedValue([]),
    spyOn(detached, "spawnAgentRunner").mockReturnValue(123),
    spyOn(worktrees, "fastForwardPrWorktree").mockResolvedValue({ base: "head" }),
    spyOn(worktrees, "resetPrWorktree").mockResolvedValue({ path: "/tmp/worktree", branch: "test", base: "head" }),
  ];
  try {
    expect(prFixCapReached(f.downstream.id, config).reached).toBe(true);
    await watchPr(f.session, { ...f.downstream, head_branch: "pr" }, config, () => {});
    expect(listPrFixAgents(f.downstream.id).some(a => a.fix_origin === "dependency")).toBe(true);
    expect(prFixCapReached(f.downstream.id, config)).toEqual({ reached: true, runs: 1 });
  } finally { for (const spy of spies.reverse()) spy.mockRestore(); }
});

test("open_pr validates upstream declarations before opening a PR", async () => {
  const { spyOn } = await import("bun:test");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const config = await import("../src/config/load");
  const { runSupervisorServer } = await import("../src/mcp/supervisor-server");
  const { setAgentWorktree, setAgentRefs } = await import("../src/db");
  const root = mkdtempSync(join(tmpdir(), "tack-dependency-validation-"));
  const session = createSession({}); const other = createSession({}); dependencySessions.push(session.id, other.id);
  const downstream = createAgent({ sessionId: session.id, projectName: "down" });
  setAgentWorktree(downstream.id, root, "down"); setAgentRefs(downstream.id, { diffRef: "/diff" });
  const same = createAgent({ sessionId: session.id, projectName: "down" });
  const foreign = createAgent({ sessionId: other.id, projectName: "up" });
  const upstream = createAgent({ sessionId: session.id, projectName: "up" });
  setAgentWorktree(upstream.id, root, "up");
  const cfg = { projects: [{ name: "down", path: root }, { name: "up", path: root }], personas: [], prWatch: { enabled: false } } as TackConfig;
  const spies = [spyOn(config, "loadConfig").mockResolvedValue(cfg), spyOn(McpServer.prototype, "connect").mockResolvedValue()];
  const register = spyOn(McpServer.prototype, "registerTool");
  try {
    await runSupervisorServer(session.id);
    const handler = register.mock.calls.find(([name]) => name === "open_pr")![2] as unknown as (input: unknown) => Promise<unknown>;
    const call = (id: string) => handler({ agentId: downstream.id, title: "test", body: "test", awaitsRelease: [{ agentId: id }] });
    await expect(call(foreign.id)).rejects.toThrow("not in this session");
    await expect(call(same.id)).rejects.toThrow("different project");
    await expect(call(upstream.id)).rejects.toThrow("no session PR");
    upsertSessionPr({ sessionId: session.id, url: "https://github.com/a/up/pull/1", agentId: upstream.id, projectName: "up", number: 1, state: "open" });
    writeFileSync(join(root, "Gemfile"), "");
    await expect(call(upstream.id)).rejects.toThrow("Cannot infer a shared package");
  } finally { register.mockRestore(); for (const spy of spies.reverse()) spy.mockRestore(); rmSync(root, { recursive: true, force: true }); }
});

test("report_pr_feedback accepts dependency source IDs", async () => {
  const { spyOn } = await import("bun:test");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { runCoordinationServer } = await import("../src/mcp/coordination-server");
  const f = dependencyFixture(); await watchDependencies(f.session, f.config, () => {}, polling("merged", { tag: "v1.0", version: "1.0" }));
  const row = listPrFeedback(f.downstream.id)[0]!;
  const agent = createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id });
  assignPrFeedback([row.id], agent.id);
  const connect = spyOn(McpServer.prototype, "connect").mockResolvedValue();
  const register = spyOn(McpServer.prototype, "registerTool");
  try {
    await runCoordinationServer(f.session.id, agent.id);
    const call = register.mock.calls.find(([name]) => name === "report_pr_feedback")!;
    const schema = (call[1] as any).inputSchema.items;
    const input = schema.parse([{ sourceId: row.source_id, decision: "fixed", reply: "Updated." }]);
    const handler = call[2] as unknown as (value: unknown) => Promise<unknown>;
    await handler({ items: input });
    expect(listPrFeedback(f.downstream.id)[0]!.decision).toBe("fixed");
  } finally { register.mockRestore(); connect.mockRestore(); }
});

test("report_pr_feedback rejects empty dependency replies for every decision without recording", async () => {
  const { spyOn } = await import("bun:test");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { runCoordinationServer } = await import("../src/mcp/coordination-server");
  const f = dependencyFixture(); await watchDependencies(f.session, f.config, () => {}, polling("merged", { tag: "v1.0", version: "1.0" }));
  const row = listPrFeedback(f.downstream.id)[0]!;
  const agent = createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id });
  assignPrFeedback([row.id], agent.id);
  const connect = spyOn(McpServer.prototype, "connect").mockResolvedValue();
  const register = spyOn(McpServer.prototype, "registerTool");
  try {
    await runCoordinationServer(f.session.id, agent.id);
    const call = register.mock.calls.find(([name]) => name === "report_pr_feedback")!;
    const schema = (call[1] as any).inputSchema.items;
    const handler = call[2] as unknown as (value: unknown) => Promise<unknown>;
    for (const decision of ["fixed", "declined", "not_applicable"]) {
      const items = [{ sourceId: row.source_id, decision: "not_applicable", reply: "" }, { sourceId: row.source_id, decision, reply: "  " }];
      await expect(handler({ items: schema.parse(items) })).rejects.toThrow("reply");
      expect(listPrFeedback(f.downstream.id)[0]).toMatchObject({ decision: "pending", reply_ref: null });
    }

  } finally { register.mockRestore(); connect.mockRestore(); }
});

test("report_pr_feedback accepts empty declined and not_applicable reviews, but rejects fixed and CI empty replies atomically", async () => {
  const { spyOn } = await import("bun:test");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { runCoordinationServer } = await import("../src/mcp/coordination-server");
  const { insertPrFeedback } = await import("../src/db");
  const f = dependencyFixture();
  const agent = createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id });
  const review = insertPrFeedback({ sessionPrId: f.downstream.id, sourceId: "review", sourceKind: "review_thread", bodyRef: "body" });
  const ci = insertPrFeedback({ sessionPrId: f.downstream.id, sourceId: "ci", sourceKind: "ci_check", bodyRef: "body" });
  assignPrFeedback([review.id, ci.id], agent.id);
  const connect = spyOn(McpServer.prototype, "connect").mockResolvedValue();
  const register = spyOn(McpServer.prototype, "registerTool");
  try {
    await runCoordinationServer(f.session.id, agent.id);
    const call = register.mock.calls.find(([name]) => name === "report_pr_feedback")!;
    const schema = (call[1] as any).inputSchema.items;
    const handler = call[2] as unknown as (value: unknown) => Promise<unknown>;
    for (const invalid of [{ sourceId: "review", decision: "fixed", reply: " " }, { sourceId: "review", decision: "blocked", reply: " " }, ...["fixed", "declined", "not_applicable"].map(decision => ({ sourceId: "ci", decision, reply: "" }))]) {
      await expect(handler({ items: schema.parse([{ sourceId: "review", decision: "declined", reply: "" }, invalid]) })).rejects.toThrow("reply");
      expect(listPrFeedback(f.downstream.id).every(row => row.decision === "pending" && !row.reply_ref)).toBe(true);
    }
    await handler({ items: schema.parse([{ sourceId: "review", decision: "blocked", reply: "install failed" }]) });
    expect(listPrFeedback(f.downstream.id).find(row => row.id === review.id)).toMatchObject({ decision: "blocked", reply_ref: expect.any(String) });
    for (const decision of ["declined", "not_applicable"]) {
      await handler({ items: schema.parse([{ sourceId: "review", decision, reply: "  " }]) });
      expect(listPrFeedback(f.downstream.id).find(row => row.id === review.id)).toMatchObject({ decision, reply_ref: expect.any(String) });
    }
  } finally { register.mockRestore(); connect.mockRestore(); }
});

test("report_pr_feedback tells an ID from this PR but another run apart from an unknown one, recording nothing", async () => {
  const { spyOn } = await import("bun:test");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { runCoordinationServer } = await import("../src/mcp/coordination-server");
  const { insertPrFeedback } = await import("../src/db");
  const f = dependencyFixture();
  const agent = createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id });
  const mine = insertPrFeedback({ sessionPrId: f.downstream.id, sourceId: "mine", sourceKind: "review_thread", bodyRef: "body" });
  insertPrFeedback({ sessionPrId: f.downstream.id, sourceId: "earlier", sourceKind: "review_thread", bodyRef: "body" });
  assignPrFeedback([mine.id], agent.id);
  const connect = spyOn(McpServer.prototype, "connect").mockResolvedValue();
  const register = spyOn(McpServer.prototype, "registerTool");
  try {
    await runCoordinationServer(f.session.id, agent.id);
    const handler = register.mock.calls.find(([name]) => name === "report_pr_feedback")![2] as unknown as (value: unknown) => Promise<unknown>;
    const items = ["mine", "earlier", "bogus"].map(sourceId => ({ sourceId, decision: "fixed", reply: "Done" }));
    await expect(handler({ items })).rejects.toThrow(
      "sourceId(s) on this PR but not part of this run: earlier. List them in your final summary so the supervisor can name them in fix_pr. Unknown sourceId(s): bogus. Valid ids for your task: mine");
    expect(listPrFeedback(f.downstream.id).every(row => row.decision === "pending" && !row.reply_ref)).toBe(true);
  } finally { register.mockRestore(); connect.mockRestore(); }
});

test("skips prereleases and non-containing tags, and prefers package tags", async () => {
  const comparisons: string[] = [];
  const runner: GhRunner = async args => {
    const target = args[1] ?? "";
    if (args[0] === "release") return JSON.stringify([
      { tagName: "pkg-v0.9", createdAt: "2025-01-02T00:00:00Z", isDraft: false, isPrerelease: true },
      { tagName: "pkg-v1.0", createdAt: "2025-01-03T00:00:00Z", isDraft: false, isPrerelease: false },
      { tagName: "pkg-v1.1", createdAt: "2025-01-04T00:00:00Z", isDraft: false, isPrerelease: false },
      { tagName: "v0.8", createdAt: "2025-01-01T01:00:00Z", isDraft: false, isPrerelease: false },
    ]);
    if (target.includes("/tags?")) return JSON.stringify([{ name: "pre-1.0", commit: { sha: "pre" } }]);
    comparisons.push(target);
    return JSON.stringify({ status: target.endsWith("pkg-v1.0") ? "behind" : "ahead" });
  };
  expect(await findRelease("/tmp", "o/r", "sha", "2025-01-01T00:00:00Z", "pkg", runner)).toEqual({ tag: "pkg-v1.1", version: "1.1" });
  expect(comparisons).toHaveLength(2);
  expect(comparisons.every(c => !c.includes("0.9") && !c.includes("pre-"))).toBe(true);
});

test("post-fix publishes a useful dependency reply", async () => {
  const { spyOn } = await import("bun:test");
  const prs = await import("../src/projects/prs");
  const f = dependencyFixture();
  await watchDependencies(f.session, f.config, () => {}, polling("merged", { tag: "v1.0", version: "1.0" }));
  const row = listPrFeedback(f.downstream.id)[0]!;
  const agent = createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id });
  assignPrFeedback([row.id], agent.id);
  recordPrFeedbackDecision(row.id, "fixed", writePrFeedbackArtifact(f.session.id, f.downstream.id, row.source_id, "reply", "Updated pkg to 1.0."));
  setAgentStatus(agent.id, "done");
  const post = spyOn(prs, "postIssueComment").mockResolvedValue("https://github.com/comment/1");
  const login = spyOn(prs, "ghViewerLogin").mockResolvedValue(null);
  try {
    await postFix(getAgent(agent.id)!, f.downstream, { path: "/tmp" } as Project, { ...f.config, prWatch: { ...f.config.prWatch, reply: true } }, () => {});
    const body = post.mock.calls[0]![2];
    expect(body).toContain("[Upstream release]"); expect(body).toContain("Updated pkg to 1.0.");
    expect(body).not.toContain("@Tack"); expect(body).toContain(prs.PR_WATCH_MARKER);
    expect(f.dependency().status).toBe("bumped");
  } finally { post.mockRestore(); login.mockRestore(); }
});


test("description reporting is available only to fix agents and replaces the proposal", async () => {
  const { spyOn } = await import("bun:test");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { runCoordinationServer } = await import("../src/mcp/coordination-server");
  const { readPrDescription } = await import("../src/artifacts/store");
  const f = dependencyFixture();
  const fix = createAgent({ sessionId: f.session.id, projectName: "down", kind: "pr_fix", sessionPrId: f.downstream.id });
  const other = createAgent({ sessionId: f.session.id, projectName: "down" });
  const connect = spyOn(McpServer.prototype, "connect").mockResolvedValue();
  const register = spyOn(McpServer.prototype, "registerTool");
  try {
    await runCoordinationServer(f.session.id, other.id);
    expect(register.mock.calls.some(([name]) => name === "report_pr_description")).toBe(false);
    register.mockClear();
    await runCoordinationServer(f.session.id, fix.id);
    const call = register.mock.calls.find(([name]) => name === "report_pr_description")!;
    expect((call[1] as any).inputSchema.body.safeParse("").success).toBe(false);
    const handler = call[2] as unknown as (value: unknown) => Promise<unknown>;
    await handler({ body: "First" });
    await handler({ body: "Second" });
    expect(readPrDescription(f.session.id, fix.id, "proposed")).toBe("Second");
  } finally { register.mockRestore(); connect.mockRestore(); }
});

describe("merge commit CI probe", () => {
  const NOW = Date.parse("2026-12-01T16:00:00Z");
  const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
  const gh = (checkRuns: unknown[], combined: { total_count: number; statuses: unknown[] }): GhRunner => async args => {
    const target = args[1] ?? "";
    if (target.includes("/check-runs")) return JSON.stringify({ total_count: checkRuns.length, check_runs: checkRuns });
    if (target.endsWith("/status")) return JSON.stringify(combined);
    throw new Error(`unexpected ${target}`);
  };
  const noStatuses = { total_count: 0, statuses: [] };
  test("no check runs and a zero-count combined status is none", async () => {
    expect(await probeCommitCi("/tmp", "o/r", "sha", gh([], { total_count: 0, statuses: [{ state: "pending" }] }), NOW)).toEqual({ state: "none", completedAt: null });
  });
  test("CircleCI commit statuses alone settle to success", async () => {
    const circle = { total_count: 2, statuses: [{ state: "success", updated_at: ago(10) }, { state: "success", updated_at: ago(5) }] };
    expect(await probeCommitCi("/tmp", "o/r", "sha", gh([], circle), NOW)).toEqual({ state: "success", completedAt: ago(5) });
  });
  test("neutral and skipped check runs count as passing", async () => {
    const runs = [{ status: "completed", conclusion: "success", completed_at: ago(9) }, { status: "completed", conclusion: "skipped", completed_at: ago(8) }, { status: "completed", conclusion: "neutral", completed_at: ago(7) }];
    expect((await probeCommitCi("/tmp", "o/r", "sha", gh(runs, noStatuses), NOW)).state).toBe("success");
  });
  test("an all-green result younger than two minutes is still pending", async () => {
    const circle = { total_count: 1, statuses: [{ state: "success", updated_at: ago(1) }] };
    expect(await probeCommitCi("/tmp", "o/r", "sha", gh([], circle), NOW)).toEqual({ state: "pending", completedAt: ago(1) });
  });
  test("queued checks or pending statuses are pending", async () => {
    expect((await probeCommitCi("/tmp", "o/r", "sha", gh([{ status: "in_progress", conclusion: null }], { total_count: 1, statuses: [{ state: "success", updated_at: ago(10) }] }), NOW)).state).toBe("pending");
    expect((await probeCommitCi("/tmp", "o/r", "sha", gh([{ status: "completed", conclusion: "success", completed_at: ago(10) }], { total_count: 1, statuses: [{ state: "pending", updated_at: ago(10) }] }), NOW)).state).toBe("pending");
  });
  for (const [label, runs, combined] of [
    ["a failed commit status", [], { total_count: 1, statuses: [{ state: "failure", updated_at: ago(3) }] }],
    ["an errored commit status", [], { total_count: 1, statuses: [{ state: "error", updated_at: ago(3) }] }],
    ["a cancelled check run, even with others still running", [{ status: "completed", conclusion: "cancelled", completed_at: ago(3) }, { status: "queued" }], noStatuses],
    ["a timed out check run", [{ status: "completed", conclusion: "timed_out", completed_at: ago(3) }], noStatuses],
    ["a check run needing action", [{ status: "completed", conclusion: "action_required", completed_at: ago(3) }], noStatuses],
  ] as const) test(`${label} is failure`, async () => {
    expect((await probeCommitCi("/tmp", "o/r", "sha", gh([...runs], { total_count: combined.total_count, statuses: [...combined.statuses] }), NOW)).state).toBe("failure");
  });
  test("API errors throw instead of reading as no CI", async () => {
    await expect(probeCommitCi("/tmp", "o/r", "sha", async () => { throw new Error("rate limited"); }, NOW)).rejects.toThrow("rate limited");
  });
});

describe("release scan reports whether the upstream tags at all", () => {
  const runner = (releases: unknown[], tags: unknown[], failListing = false): GhRunner => async args => {
    const target = args[1] ?? "";
    if (args[0] === "release") { if (failListing) throw new Error("boom"); return JSON.stringify(releases); }
    if (target.includes("/tags?")) return JSON.stringify(tags);
    if (target.includes("/commits/")) return JSON.stringify({ commit: { committer: { date: "2025-02-01T00:00:00Z" } } });
    return JSON.stringify({ status: "behind" });
  };
  test("a repo with no version-shaped tags or releases is untagged", async () => {
    expect(await scanReleases("/tmp", "o/r", "sha", "2025-01-01T00:00:00Z", "pkg", runner([], [{ name: "deploy-prod", commit: { sha: "x" } }]))).toEqual({ release: null, tagged: false });
  });
  test("version tags that don't contain the merge still mark the repo as tagged", async () => {
    expect(await scanReleases("/tmp", "o/r", "sha", "2025-01-01T00:00:00Z", "pkg", runner([], [{ name: "pkg-v1.0", commit: { sha: "x" } }]))).toEqual({ release: null, tagged: true });
  });
  test("a failed listing counts as tagged", async () => {
    expect((await scanReleases("/tmp", "o/r", "sha", "2025-01-01T00:00:00Z", "pkg", runner([], [], true))).tagged).toBe(true);
  });
});

describe("CI-published fallback", () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const merged = async (f: ReturnType<typeof dependencyFixture>) => watchDependencies(f.session, f.config, () => {}, polling("merged"));
  test("an untagged upstream with settled green CI queues an unversioned bump", async () => {
    const f = dependencyFixture(); await merged(f);
    const finished = minutesAgo(3);
    await watchDependencies(f.session, f.config, () => {}, polling("merged", null, { tagged: false, ci: { state: "success", completedAt: finished } }));
    const dep = f.dependency();
    expect(dep).toMatchObject({ status: "bump_queued", release_tag: null, released_version: null, detail: "Upstream CI finished; bump queued" });
    const rows = listPrFeedback(f.downstream.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: dep.feedback_id, source_kind: "dependency_release", source_id: `dep:${dep.id}:ci:merge-s` });
    const { readArtifact } = await import("../src/artifacts/store");
    const body = readArtifact(rows[0]!.body_ref!);
    expect(body).toContain(`Version: newest published (no GitHub release or tag; CI on merge commit merge-sha-0123 finished at ${finished})`);
    expect(body).toContain("Package: pkg");
    expect(body).not.toContain("Tag:");
  });
  test("a tagging upstream waits 30 minutes after CI for a containing tag", async () => {
    const f = dependencyFixture(); await merged(f);
    await watchDependencies(f.session, f.config, () => {}, polling("merged", null, { tagged: true, ci: { state: "success", completedAt: minutesAgo(10) } }));
    expect(f.dependency().status).toBe("waiting_release");
    await watchDependencies(f.session, f.config, () => {}, polling("merged", null, { tagged: true, ci: { state: "success", completedAt: minutesAgo(31) } }));
    expect(f.dependency()).toMatchObject({ status: "bump_queued", released_version: null });
  });
  test("pending or absent CI keeps waiting", async () => {
    const f = dependencyFixture(); await merged(f);
    await watchDependencies(f.session, f.config, () => {}, polling("merged", null, { tagged: false, ci: { state: "pending", completedAt: null } }));
    await watchDependencies(f.session, f.config, () => {}, polling("merged", null, { tagged: false, ci: { state: "none", completedAt: null } }));
    expect(f.dependency().status).toBe("waiting_release");
    expect(listPrFeedback(f.downstream.id)).toHaveLength(0);
  });
  test("failed CI on the merge commit fails the link", async () => {
    const f = dependencyFixture(); await merged(f);
    await watchDependencies(f.session, f.config, () => {}, polling("merged", null, { tagged: false, ci: { state: "failure", completedAt: minutesAgo(5) } }));
    expect(f.dependency()).toMatchObject({ status: "failed", detail: "Upstream CI failed on merge commit merge-s; nothing was published" });
  });
  test("a containing release wins without probing CI", async () => {
    const f = dependencyFixture(); await merged(f);
    const deps = polling("merged", { tag: "v2.0", version: "2.0" }, { ci: { state: "failure", completedAt: minutesAgo(5) } });
    await watchDependencies(f.session, f.config, () => {}, deps);
    expect(f.dependency()).toMatchObject({ status: "bump_queued", released_version: "2.0" });
    expect(deps.ciCalls).toHaveLength(0);
  });
  test("the timeout says no release, tag or CI signal was seen", async () => {
    const f = dependencyFixture(); updatePrDependency(f.dependency().id, { status: "waiting_release", merge_sha: "x", merged_at: "2020-01-01T00:00:00Z" });
    getDb().prepare("UPDATE pr_dependencies SET updated_at = ? WHERE id = ?").run("2020-01-01T00:00:00Z", f.dependency().id);
    await watchDependencies(f.session, f.config, () => {}, polling("merged"));
    expect(f.dependency().detail).toMatch(/release, tag or finished CI/);
  });
  test("a reset link requeues its previously handled bump", async () => {
    const { resetPrDependency } = await import("../src/db");
    const f = dependencyFixture(); await merged(f);
    const green = polling("merged", null, { tagged: false, ci: { state: "success", completedAt: minutesAgo(5) } });
    await watchDependencies(f.session, f.config, () => {}, green);
    const row = listPrFeedback(f.downstream.id)[0]!;
    recordPrFeedbackDecision(row.id, "declined", writePrFeedbackArtifact(f.session.id, f.downstream.id, row.source_id, "reply", "Not published yet"));
    updatePrDependency(f.dependency().id, { status: "failed", detail: "Not published yet" });
    resetPrDependency(f.dependency().id);
    await merged(f);
    await watchDependencies(f.session, f.config, () => {}, green);
    const again = listPrFeedback(f.downstream.id);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ decision: "pending", handled_at: null, reply_ref: null });
    expect(f.dependency()).toMatchObject({ status: "bump_queued", feedback_id: again[0]!.id });
  });
});

describe("dependency prompt", () => {
  const prompt = (sourceId: string, body: string) => buildPrFixPrompt({ pr: { number: 1, title: null, url: "https://example", head_branch: null }, conflict: false, baseBranch: null, items: [{ sourceId, kind: "dependency_release", author: "Tack", url: "", body }] });
  test("a versioned item asks for the exact released version", () => {
    const p = prompt("dep:d1:1.2", "Package: pkg\nVersion: 1.2\nTag: v1.2");
    expect(p).toContain("exact released version");
    expect(p).not.toContain("newest published non-prerelease");
  });
  test("an unversioned item asks for the newest published version and a verified change", () => {
    const p = prompt("dep:d1:ci:abc1234", "Package: chime-poppy\nVersion: newest published (no GitHub release or tag; CI on merge commit abc finished at 2026-12-01T16:00:00Z)");
    expect(p).toContain("Version: newest published");
    expect(p).not.toContain("exact released version");
    for (const fragment of ["newest published non-prerelease", "bundle update --conservative <gem>", "npm install <pkg>@latest", "poetry add <pkg>@latest", "go get <module>@latest",
      "actually changed from what the lockfile had", "at or after the upstream merge", "6.0.YYYYMMDDHHMMSS", "report declined", "never hand-edit a lockfile"]) expect(p).toContain(fragment);
  });
});

test("await_release declares, validates, resets and keeps live links", async () => {
  const { spyOn } = await import("bun:test");
  const { mkdtempSync, writeFileSync, rmSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const config = await import("../src/config/load");
  const { runSupervisorServer } = await import("../src/mcp/supervisor-server");
  const { approveSessionPlan, setAgentWorktree } = await import("../src/db");
  const root = mkdtempSync(join(tmpdir(), "tack-await-release-"));
  const downPath = join(root, "down"), upPath = join(root, "up"), upWorktree = join(root, "up-worktree");
  for (const dir of [downPath, upPath, upWorktree]) mkdirSync(dir);
  writeFileSync(join(downPath, "Gemfile"), "");
  writeFileSync(join(upWorktree, "chime-poppy.gemspec"), "spec.name = 'chime-poppy'");
  const session = createSession({}); dependencySessions.push(session.id);
  const upAgent = createAgent({ sessionId: session.id, projectName: "up" });
  setAgentWorktree(upAgent.id, upWorktree, "up");
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/a/down/pull/3110", number: 3110, projectName: "down", state: "open" });
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/a/up/pull/23", number: 23, agentId: upAgent.id, projectName: "up", state: "open" });
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/a/up/pull/24", number: 24, projectName: "up", state: "closed" });
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/a/down/pull/25", number: 25, projectName: "down", state: "open" });
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/a/down/pull/26", number: 26, projectName: "down", state: "merged" });
  upsertSessionPr({ sessionId: session.id, url: "https://github.com/a/bare/pull/27", number: 27, projectName: "bare", state: "merged" });
  const cfg = { projects: [{ name: "down", path: downPath }, { name: "up", path: upPath }, { name: "bare", path: root }], personas: [], prWatch: { enabled: false } } as unknown as TackConfig;
  const spies = [spyOn(config, "loadConfig").mockResolvedValue(cfg), spyOn(McpServer.prototype, "connect").mockResolvedValue()];
  const register = spyOn(McpServer.prototype, "registerTool");
  try {
    await runSupervisorServer(session.id);
    const handler = register.mock.calls.find(([name]) => name === "await_release")![2] as unknown as (input: unknown) => Promise<{ content: { text: string }[] }>;
    const call = async (pr: unknown, upstream: unknown[]) => JSON.parse((await handler({ pr, upstream })).content[0]!.text);
    await expect(call(3110, [23])).rejects.toThrow("Plan not approved");
    approveSessionPlan(session.id);
    await expect(call(3110, [99])).rejects.toThrow("isn't a PR in this session");
    await expect(call(3110, ["#24"])).rejects.toThrow("closed without merging");
    await expect(call(3110, [25])).rejects.toThrow("different project");
    await expect(call(26, [23])).rejects.toThrow("is merged");
    await expect(call(3110, [27])).rejects.toThrow("Cannot infer a shared package");
    expect(listPrDependencies(session.id)).toHaveLength(0);

    const first = await call("https://github.com/a/down/pull/3110", ["https://github.com/a/up/pull/23"]);
    expect(first.dependencies).toEqual([{ id: expect.any(String), upstream: 23, package: "chime-poppy", ecosystem: "ruby", status: "waiting_merge" }]);

    updatePrDependency(first.dependencies[0].id, { status: "waiting_release", merge_sha: "abc", merged_at: "2026-12-01T15:55:18Z" });
    const live = await call(3110, ["#23"]);
    expect(live.dependencies[0]).toMatchObject({ id: first.dependencies[0].id, status: "waiting_release" });
    expect(listPrDependencies(session.id)[0]).toMatchObject({ merge_sha: "abc" });

    for (const status of ["timed_out", "failed", "abandoned"] as const) {
      updatePrDependency(first.dependencies[0].id, { status, merge_sha: "abc", merged_at: "2026-12-01T15:55:18Z", release_tag: "v1", released_version: "1", detail: "gone" });
      const reset = await call(3110, [23]);
      expect(reset.dependencies[0]).toMatchObject({ id: first.dependencies[0].id, status: "waiting_merge" });
      expect(listPrDependencies(session.id)[0]).toMatchObject({ merge_sha: null, merged_at: null, release_tag: null, released_version: null, feedback_id: null, detail: null });
    }
  } finally { register.mockRestore(); for (const spy of spies.reverse()) spy.mockRestore(); rmSync(root, { recursive: true, force: true }); }
});
