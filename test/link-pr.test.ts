import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { TackConfig } from "../src/config/schema";
import {
  createAgent, createSession, getSessionPr, insertPrFeedback, listPrFeedback, listSessionPrs,
  prFeedbackSourceIds, upsertSessionPr, reopenPrFeedback, restorePrFeedback, listUnassignedPrFeedback, getDb,
} from "../src/db";
import * as prs from "../src/projects/prs";
import { normalizeFeedback, parseGithubPrUrl, type PrStatus, type ReviewThread } from "../src/projects/prs";
import { liveBaselineSourceIds, referencedPrFeedback, selectReferencedPrFeedback } from "../src/mcp/supervisor-server";
import { readyToPromote } from "../src/prwatch/watch";
import { linkSessionPr, resolveLinkProject, unlinkSessionPr } from "../src/session/link-pr";
import { composeSessionSummary } from "../src/session/summary";

describe("parseGithubPrUrl", () => {
  const valid: Array<[string, { host: string; owner: string; repo: string; number: number }]> = [
    ["https://github.com/acme/app/pull/12", { host: "github.com", owner: "acme", repo: "app", number: 12 }],
    ["https://github.com/acme/app/pull/12/", { host: "github.com", owner: "acme", repo: "app", number: 12 }],
    ["https://github.com/acme/app/pull/12/files", { host: "github.com", owner: "acme", repo: "app", number: 12 }],
    ["https://github.com/acme/app/pull/12/commits/abc123", { host: "github.com", owner: "acme", repo: "app", number: 12 }],
    ["https://github.com/acme/app/pull/12/checks?check_run_id=9", { host: "github.com", owner: "acme", repo: "app", number: 12 }],
    ["https://github.com/acme/app/pull/12#discussion_r123", { host: "github.com", owner: "acme", repo: "app", number: 12 }],
    ["  https://github.com/Acme-Co/my.app_x/pull/7?w=1  ", { host: "github.com", owner: "Acme-Co", repo: "my.app_x", number: 7 }],
    ["https://GitHub.example.com/team/svc/pull/3", { host: "github.example.com", owner: "team", repo: "svc", number: 3 }],
  ];
  for (const [url, want] of valid) test(`parses ${url.trim()}`, () => expect(parseGithubPrUrl(url)).toEqual(want));

  for (const url of [
    "", "github.com/acme/app/pull/12", "https://github.com/acme/app", "https://github.com/acme/app/issues/12",
    "https://github.com/acme/app/pull/", "https://github.com/acme/app/pull/abc", "https://github.com/acme/app/pull/0",
    "https://github.com/acme/app/pulls/12", "https://github.com/acme/pull/12", "ftp://github.com/acme/app/pull/12",
    "https://github.com/acme/app/pull/12 trailing words", "#12",
  ]) test(`rejects ${JSON.stringify(url)}`, () => expect(parseGithubPrUrl(url)).toBeNull());
});

const config = {
  prWatch: { allowAuthors: { bots: ["human", "alice", "bob", "cursor", "rev"], humans: [] } },
  projects: [
    { name: "app", path: "/repos/app", description: "" },
    { name: "lib", path: "/repos/lib", description: "" },
  ],
} as unknown as TackConfig;
const repos: Record<string, { owner: string; name: string }> = {
  "/repos/app": { owner: "Acme", name: "App" },
  "/repos/lib": { owner: "acme", name: "lib" },
};
const fakeGhRepo = async (path: string) => {
  const r = repos[path];
  if (!r) throw new Error("not a GitHub repo");
  return r;
};

describe("resolveLinkProject", () => {
  test("matches owner/name case-insensitively", async () => {
    expect((await resolveLinkProject(config, { owner: "acme", repo: "app" }, undefined, fakeGhRepo)).name).toBe("app");
    expect((await resolveLinkProject(config, { owner: "ACME", repo: "LIB" }, undefined, fakeGhRepo)).name).toBe("lib");
  });
  test("an explicit project must be the PR's repo", async () => {
    expect((await resolveLinkProject(config, { owner: "acme", repo: "lib" }, "lib", fakeGhRepo)).name).toBe("lib");
    await expect(resolveLinkProject(config, { owner: "acme", repo: "lib" }, "app", fakeGhRepo)).rejects.toThrow(/isn't the GitHub repo acme\/lib/);
    await expect(resolveLinkProject(config, { owner: "acme", repo: "lib" }, "nope", fakeGhRepo)).rejects.toThrow(/isn't a configured project/);
  });
  test("an unconfigured repo is refused by name", async () => {
    await expect(resolveLinkProject(config, { owner: "other", repo: "thing" }, undefined, fakeGhRepo))
      .rejects.toThrow("other/thing isn't a configured project");
  });
});

describe("linkSessionPr / unlinkSessionPr", () => {
  const url = "https://github.com/acme/app/pull/42";
  const thread: ReviewThread = { isResolved: false, comments: { nodes: [
    { databaseId: 101, author: { login: "rev" }, body: "rename this", path: "a.ts", line: 3, url: `${url}#discussion_r101` },
  ] } };
  const resolved: ReviewThread = { isResolved: true, comments: { nodes: [
    { databaseId: 102, author: { login: "rev" }, body: "old nit", path: "b.ts", line: 1 },
  ] } };
  let status: PrStatus;
  let view: Awaited<ReturnType<typeof prs.fetchPrForLink>>;
  let threads: ReviewThread[];
  let checks: prs.PrCheck[];
  let spies: Array<{ mockRestore(): void }> = [];

  beforeEach(() => {
    status = {
      state: "OPEN", isDraft: true, mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "sha1",
      headRefName: "feature/x", url, title: "Human PR",
      comments: [{ id: "IC_1", author: { login: "human" }, body: "please also do y", url: `${url}#c1` }],
      reviews: [{ id: "R_1", author: { login: "rev" }, body: "changes requested", url: `${url}#r1` }],
    } as PrStatus;
    view = {
      author: { login: "alice" }, number: 42, url, title: "Human PR", state: "OPEN", isDraft: true, headRefName: "feature/x",
      baseRefName: "main", headRefOid: "sha1", mergeable: "MERGEABLE", mergedAt: null, isCrossRepository: false,
    };
    threads = [thread, resolved];
    checks = [{ name: "test", state: "FAILURE", workflow: "CI", link: "https://ci/1" }];
    spies = [
      spyOn(prs, "ghRepo").mockImplementation(fakeGhRepo),
      spyOn(prs, "ghViewerLogin").mockResolvedValue("alice"),
      spyOn(prs, "fetchPrForLink").mockImplementation(async () => view),
      spyOn(prs, "fetchPrStatus").mockImplementation(async () => status),
      spyOn(prs, "fetchReviewThreads").mockImplementation(async () => threads),
      spyOn(prs, "fetchPrChecks").mockImplementation(async () => checks),
    ];
  });
  afterEach(() => { for (const s of spies.reverse()) s.mockRestore(); });

  test("author controls auto-fix defaults and explicit choices survive relinking", async () => {
    const session = createSession({ title: "authors" });
    const own = await linkSessionPr({ sessionId: session.id, config, url, ghViewerLogin: async () => "ALICE" });
    expect(own.autoFix).toBe(true);
    expect(listSessionPrs(session.id)[0]!.author_login).toBe("alice");
    const off = await linkSessionPr({ sessionId: session.id, config, url, autoFix: false, ghViewerLogin: async () => "alice" });
    expect(off.autoFix).toBe(false);
    expect((await linkSessionPr({ sessionId: session.id, config, url, ghViewerLogin: async () => "alice" })).autoFix).toBe(false);
    expect((await linkSessionPr({ sessionId: session.id, config, url, autoFix: true, ghViewerLogin: async () => null })).autoFix).toBe(true);
    const other = createSession({ title: "other" });
    expect(await linkSessionPr({ sessionId: other.id, config, url, ghViewerLogin: async () => "bob" })).toMatchObject({ autoFix: false, autoFixReason: "authored by @alice, not you" });
    const unknown = createSession({ title: "unknown" });
    expect(await linkSessionPr({ sessionId: unknown.id, config, url, ghViewerLogin: async () => { throw new Error("offline"); } })).toMatchObject({ autoFix: false, autoFixReason: "couldn't confirm you authored it (@alice)" });
  });

  test("matches references with sentence punctuation and rejects embedded identifiers", () => {
    const row = { source_id: "123", url: "https://github.com/o/r/pull/5#discussion_r99" } as ReturnType<typeof listPrFeedback>[number];
    const cases: [string, boolean][] = [
      ["Please address 123.", true], ["Please address 123, next", true],
      ["Please address 123: next", true], ["Please address 123; next", true],
      ["Please address 123!", true], ["Please address 123?", true],
      ["(123)", true], ["[123]", true], ["#123", true],
      ["`123`", true], ['"123"', true], ["'123'", true],
      ["see https://github.com/o/r/pull/5#discussion_r99.", true],
      ["12345", false], ["41234", false], ["discussion_r1234", false],
      ["abc-123", false], ["abc#123", false],
      ["https://github.com/o/r/pull/5#discussion_r99/extra", false],
      ["123.more", false], ["123:more", false],
    ];
    for (const [prompt, expected] of cases) {
      expect(referencedPrFeedback([row], prompt).length === 1).toBe(expected);
    }
  });

  test("links a draft, latches readiness and baselines existing feedback and CI as handled", async () => {
    const session = createSession({ title: "link" });
    const result = await linkSessionPr({ sessionId: session.id, config, url: `${url}/files` });
    expect(result).toMatchObject({
      ok: true, pr: 42, url, project: "app", title: "Human PR", state: "draft",
      headBranch: "feature/x", baseBranch: "main", baselined: 5,
      next: "Use fix_pr with this PR to add changes; existing comments are included automatically; name a sourceId or URL in prompt to focus on or revisit one, or use skipExisting: true for an unrelated change. Don't open a new PR.",
    });
    expect(result.baselineWarning).toBeUndefined();
    const row = listSessionPrs(session.id)[0]!;
    expect(row).toMatchObject({ agent_id: null, project_name: "app", number: 42, state: "draft", base_branch: "main",
      head_sha: "sha1", linked_at: expect.any(String), ready_promoted_at: expect.any(String) });
    const feedback = listPrFeedback(row.id);
    expect(feedback.map((f) => f.source_id).sort()).toEqual(["101", "102", "IC_1", "R_1", "ci:sha1:CI/test"]);
    expect(feedback.every((f) => f.decision === "not_applicable" && f.handled_at && f.baselined_at === f.handled_at && !f.reply_ref && !f.fix_agent_id)).toBe(true);

    expect(referencedPrFeedback(feedback, "Review 101 and 41234").map(f => f.source_id)).toEqual(["101"]);
    expect(referencedPrFeedback(feedback, "Review 41012")).toHaveLength(0);
    const linkedComment = feedback.find(f => f.source_id === "101")!;
    expect(referencedPrFeedback(feedback, `Review ${linkedComment.url}`).map(f => f.source_id)).toContain("101");
    expect(referencedPrFeedback(feedback, `${linkedComment.url}/extra`).map(f => f.source_id)).not.toContain("101");
    const eligible = liveBaselineSourceIds(feedback, [thread, resolved], new Set(["ci:sha1:CI/test"]), true);
    expect(selectReferencedPrFeedback(feedback, "", eligible).reopen).toEqual(eligible);
    expect(selectReferencedPrFeedback(feedback, "", eligible, true).reopen).toEqual([]);
    expect(selectReferencedPrFeedback(feedback, "Fix 101", eligible, true).reopen).toEqual(["101"]);
    expect(selectReferencedPrFeedback(feedback, `Fix ${linkedComment.url}`, eligible, true).reopen).toContain("101");
    expect(selectReferencedPrFeedback(feedback, "Revisit 102", eligible, true)).toEqual({ reopen: ["102"], context: [], reopenedReferenced: 1 });
    expect(eligible.sort()).toEqual(["101", "IC_1", "R_1", "ci:sha1:CI/test"]);
    expect(liveBaselineSourceIds(feedback, [thread, resolved], new Set(), true)).not.toContain("ci:sha1:CI/test");
    getDb().prepare("UPDATE pr_feedback SET decision = 'blocked', reply_ref = 'reason', fix_agent_id = 'agent' WHERE session_pr_id = ? AND source_id IN ('101', 'IC_1')").run(row.id);
    const blockedRows = listPrFeedback(row.id);
    const blockedEligible = liveBaselineSourceIds(blockedRows, null, new Set(), false);
    expect(selectReferencedPrFeedback(blockedRows, "Fix 101", blockedEligible, true).reopen).toEqual(["101"]);
    expect(selectReferencedPrFeedback(blockedRows, `Fix ${linkedComment.url}`, blockedEligible, true).reopen).toEqual(["101"]);
    expect(reopenPrFeedback(row.id, ["101"])).toHaveLength(1);
    expect(listUnassignedPrFeedback(row.id).map(f => f.source_id)).toContain("101");
    getDb().prepare("UPDATE pr_feedback SET decision = 'not_applicable', handled_at = baselined_at, fix_agent_id = NULL, reply_ref = NULL WHERE session_pr_id = ? AND source_id IN ('101', 'IC_1')").run(row.id);
    const reopened = reopenPrFeedback(row.id, eligible);
    expect(reopened).toHaveLength(4);
    expect(listUnassignedPrFeedback(row.id)).toHaveLength(4);
    restorePrFeedback(reopened);
    expect(listUnassignedPrFeedback(row.id)).toHaveLength(0);
    getDb().prepare("UPDATE pr_feedback SET decision = 'fixed' WHERE session_pr_id = ? AND source_id IN ('101', 'ci:sha1:CI/test')").run(row.id);
    const current = listPrFeedback(row.id);
    const handled = selectReferencedPrFeedback(current, "Revisit 101 and ci:sha1:CI/test",
      liveBaselineSourceIds(current, [thread, resolved], new Set(), true), true);
    expect(handled.reopen).toEqual(["101"]);
    expect(handled.context.map(f => f.source_id)).toEqual(["ci:sha1:CI/test"]);
    expect(reopenPrFeedback(row.id, ["ci:sha1:CI/test"])).toEqual([]);

    getDb().prepare("UPDATE pr_feedback SET decision = 'not_applicable' WHERE session_pr_id = ?").run(row.id);

    // The watcher's view: nothing pending from history, CI already seen for this head…
    const known = prFeedbackSourceIds(row.id);
    expect(normalizeFeedback(status, threads, known, { bots: ["human", "alice", "bob", "cursor", "rev"], humans: [] })).toEqual([]);
    expect(prs.normalizeCiFailures(checks, "sha1", known)).toEqual([]);
    // …and the linked draft is never auto-promoted.
    expect(readyToPromote({ allowedAuthors: ["human", "alice"],
      enabled: true, autoReady: true, isDraft: true, readyPromotedAt: row.ready_promoted_at, mergeable: "MERGEABLE",
      prFixBusy: false, freshCount: 0, releasedCount: 0, feedback: [], checks: [],
    })).toBe(false);

    // Feedback that arrives after the link is still picked up.
    status.comments.push({ id: "IC_2", author: { login: "human" }, body: "one more thing", url: `${url}#c2` });
    expect(normalizeFeedback(status, threads, known, { bots: ["human", "alice", "bob", "cursor", "rev"], humans: [] }).map((f) => f.sourceId)).toEqual(["IC_2"]);
  });

  test("baselines hand-written comments from authors outside prWatch.allowAuthors so fix_pr can reopen them", async () => {
    const session = createSession({ title: "link outsiders" });
    status.comments.push({ id: "IC_outsider", author: { login: "outsider" }, body: "please rename this by hand", url: `${url}#c9` });
    threads = [{ isResolved: false, comments: { nodes: [
      { databaseId: 201, author: { login: "stranger" }, body: "nit: typo", path: "c.ts", line: 2, url: `${url}#discussion_r201` },
    ] } }];
    const result = await linkSessionPr({ sessionId: session.id, config, url });
    expect(result.baselined).toBe(5);
    const row = listSessionPrs(session.id)[0]!;
    const feedback = listPrFeedback(row.id);
    expect(feedback.map((f) => f.source_id).sort()).toEqual(["201", "IC_1", "IC_outsider", "R_1", "ci:sha1:CI/test"]);
    expect(feedback.every((f) => f.decision === "not_applicable" && f.baselined_at && !f.reply_ref)).toBe(true);
    expect(liveBaselineSourceIds(feedback, threads, new Set(), true).sort()).toEqual(["201", "IC_1", "IC_outsider", "R_1"]);
    expect(readyToPromote({ allowedAuthors: { bots: ["human", "rev"], humans: [] },
      enabled: true, autoReady: true, isDraft: true, readyPromotedAt: null, mergeable: "MERGEABLE",
      prFixBusy: false, freshCount: 0, releasedCount: 0, feedback: feedback.filter((f) => f.author === "outsider" || f.author === "stranger"), checks: [],
    })).toBe(true);
  });

  test("re-linking refreshes metadata without duplicating or re-baselining", async () => {
    const session = createSession({ title: "relink" });
    await linkSessionPr({ sessionId: session.id, config, url });
    const first = listSessionPrs(session.id)[0]!;
    const fb = listPrFeedback(first.id);
    view = { ...view, title: "Renamed", isDraft: false };
    status.comments.push({ id: "IC_2", author: { login: "human" }, body: "new", url });
    const again = await linkSessionPr({ sessionId: session.id, config, url });
    expect(again).toMatchObject({ title: "Renamed", state: "open", baselined: 1 });
    const rows = listSessionPrs(session.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.id, title: "Renamed", linked_at: first.linked_at,
      ready_promoted_at: first.ready_promoted_at });
    const after = listPrFeedback(first.id);
    expect(after).toHaveLength(fb.length + 1);
    for (const f of fb) expect(after.find((a) => a.id === f.id)).toEqual(f);
  });

  test("baseline failure still links, with a warning", async () => {
    spies.push(spyOn(prs, "fetchReviewThreads").mockRejectedValue(new Error("graphql down")));
    const session = createSession({ title: "warn" });
    const result = await linkSessionPr({ sessionId: session.id, config, url });
    expect(result.baselined).toBe(0);
    expect(result.baselineWarning).toContain("graphql down");
    expect(listSessionPrs(session.id)[0]!.linked_at).toEqual(expect.any(String));
  });

  test("refuses bad URLs, merged/closed and fork PRs", async () => {
    const session = createSession({ title: "refuse" });
    await expect(linkSessionPr({ sessionId: session.id, config, url: "https://github.com/acme/app/issues/1" }))
      .rejects.toThrow(/isn't a GitHub pull request URL/);
    view = { ...view, state: "MERGED", mergedAt: "then" };
    await expect(linkSessionPr({ sessionId: session.id, config, url })).rejects.toThrow(/already merged/);
    view = { ...view, state: "CLOSED", mergedAt: null };
    await expect(linkSessionPr({ sessionId: session.id, config, url })).rejects.toThrow(/is closed/);
    view = { ...view, state: "OPEN", isCrossRepository: true };
    await expect(linkSessionPr({ sessionId: session.id, config, url })).rejects.toThrow(/fork/);
    expect(listSessionPrs(session.id)).toEqual([]);
  });

  test("accepts a fork as review-only", async () => {
    const session = createSession({ title: "review fork" });
    view = { ...view, state: "OPEN", isCrossRepository: true };
    await linkSessionPr({ sessionId: session.id, config, url, review: true });
    expect(listSessionPrs(session.id)[0]!.review_only).toBe(1);
  });

  test("leaves a PR this session opened alone", async () => {
    const session = createSession({ title: "own" });
    upsertSessionPr({ sessionId: session.id, url, number: 42, state: "draft", projectName: "app", headBranch: "tack/pr/x/y" });
    const result = await linkSessionPr({ sessionId: session.id, config, url });
    expect(result.alreadySessionPr).toBe(true);
    const row = listSessionPrs(session.id)[0]!;
    expect(row.linked_at).toBeNull();
    expect(row.ready_promoted_at).toBeNull();
    expect(listPrFeedback(row.id)).toEqual([]);
    expect(() => unlinkSessionPr(row)).toThrow(/opened by this session/);
    expect(getSessionPr(row.id)).not.toBeNull();
  });

  test("unlink removes a linked PR and its feedback, but refuses while a fix is busy", async () => {
    const session = createSession({ title: "unlink" });
    await linkSessionPr({ sessionId: session.id, config, url });
    const row = listSessionPrs(session.id)[0]!;
    const fix = createAgent({ sessionId: session.id, projectName: "app", kind: "pr_fix", sessionPrId: row.id });
    expect(() => unlinkSessionPr(row)).toThrow(/still running or awaiting/);
    const { getDb } = await import("../src/db");
    getDb().prepare(`UPDATE agents SET status = 'done', post_fixed_at = 'then' WHERE id = ?`).run(fix.id);
    insertPrFeedback({ sessionPrId: row.id, sourceId: "late", sourceKind: "issue_comment" });
    expect(unlinkSessionPr(row)).toEqual({ ok: true, pr: 42, url });
    expect(getSessionPr(row.id)).toBeNull();
    expect(listPrFeedback(row.id)).toEqual([]);
  });
});

describe("session summary", () => {
  test("labels a linked PR as linked", () => {
    const base = { title: "T", project_name: "app", url: "u", state: "open", head_branch: "b" };
    const summary = composeSessionSummary({
      session: { id: "s", title: "S", created_at: "2026-01-01T00:00:00Z" }, jira: [], contract: null,
      prs: [{ row: { ...base, linked_at: "2026-02-03T00:00:00Z" } }, { row: { ...base, url: "v", linked_at: null } }],
    });
    expect(summary).toContain("- Linked: 2026-02-03 (existing PR adopted into this session)");
    expect(summary.match(/- Linked:/g)).toHaveLength(1);
  });
});
