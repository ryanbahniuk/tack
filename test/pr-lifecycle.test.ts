import { describe, expect, test } from "bun:test";
import { runBuilderLifecycle, type BuilderLifecycleInput, type LifecycleDeps } from "../src/agent/pr-lifecycle";

function harness(overrides: Partial<LifecycleDeps> = {}) {
  const calls: string[] = [], pushes: unknown[][] = [];
  const deps: LifecycleDeps = {
    commit: async () => { calls.push("commit"); return true; },
    reword: async () => { calls.push("reword"); return 0; },
    syncBase: async () => { calls.push("syncBase"); return { status: "merged", base: "main", fetched: true } as Awaited<ReturnType<LifecycleDeps["syncBase"]>>; },
    ensureSigned: async () => { calls.push("ensureSigned"); return { status: "ok", resigned: 0 }; },
    push: async (...args) => { calls.push("push"); pushes.push(args); return { ok: true }; },
    createPr: async input => { calls.push("createPr"); return { url: "https://github.com/a/b/pull/9", number: 9, headBranch: input.prBranch } as Awaited<ReturnType<LifecycleDeps["createPr"]>>; },
    uniqueBranch: async (_repo, candidate) => { calls.push("uniqueBranch"); return `${candidate}-2`; },
    head: async () => "head-sha",
    ...overrides,
  };
  const input = (patch: Partial<BuilderLifecycleInput> = {}, pr: Partial<BuilderLifecycleInput["pr"]> = {}): BuilderLifecycleInput => ({
    repoPath: "/repo", worktreePath: "/wt", branch: "tack/ses/agt", diffBase: "base-sha", sessionId: "ses",
    pr: { autoOpenPrs: true, draft: true, prBranch: "tack/pr/ses/work", base: "main", takenBranches: [], fallbackTitle: "Fallback title", ...pr },
    report: { title: "Add the thing", body: "It adds the thing." }, outputText: "output text", ...patch,
  });
  return { calls, pushes, deps, input };
}

describe("builder PR lifecycle", () => {
  test("opens a draft PR: commit, reword, merge base, sign, non-force push, gh pr create", async () => {
    const h = harness();
    const result = await runBuilderLifecycle(h.input(), h.deps);
    expect(h.calls).toEqual(["commit", "reword", "syncBase", "ensureSigned", "push", "createPr"]);
    expect(result).toMatchObject({ status: "opened", url: "https://github.com/a/b/pull/9", number: 9, headBranch: "tack/pr/ses/work", draft: true, pushedSha: "head-sha", title: "Add the thing" });
    expect(h.pushes).toEqual([["/repo", "tack/ses/agt", "tack/pr/ses/work"]]);
  });

  test("autoOpenPrs off commits, signs and pushes the branch only, with no PR", async () => {
    const h = harness();
    const result = await runBuilderLifecycle(h.input({}, { autoOpenPrs: false }), h.deps);
    expect(h.calls).not.toContain("createPr");
    expect(result).toMatchObject({ status: "pushed", headBranch: "tack/pr/ses/work", pushedSha: "head-sha" });
  });

  test("a base merge conflict is reported and the PR still opens", async () => {
    const h = harness({ syncBase: async () => ({ status: "conflict", base: "main", conflictedFiles: ["a.ts"] }) as Awaited<ReturnType<LifecycleDeps["syncBase"]>> });
    const result = await runBuilderLifecycle(h.input(), h.deps);
    expect(result).toMatchObject({ status: "opened", baseSync: { status: "conflict", conflictedFiles: ["a.ts"] } });
  });

  test("a signing failure pushes nothing and reports awaiting_signature with the reason", async () => {
    const h = harness({ ensureSigned: async () => ({ status: "error", error: "1Password is locked", unsigned: 2 }) });
    const result = await runBuilderLifecycle(h.input(), h.deps);
    expect(result).toMatchObject({ status: "awaiting_signature" });
    expect(result?.error).toContain("1Password is locked");
    expect(h.calls).not.toContain("push");
    expect(h.calls).not.toContain("createPr");
  });

  test("a commit that fails to sign is awaiting_signature; any other commit failure is failed", async () => {
    const signing = harness({ commit: async () => { throw new Error("error: gpg failed to sign the data"); } });
    expect(await runBuilderLifecycle(signing.input(), signing.deps)).toMatchObject({ status: "awaiting_signature" });
    const other = harness({ commit: async () => { throw new Error("index.lock exists"); } });
    expect(await runBuilderLifecycle(other.input(), other.deps)).toMatchObject({ status: "failed" });
    expect(signing.calls).not.toContain("push");
    expect(other.calls).not.toContain("push");
  });

  test("a branch still at the fork point has nothing to open", async () => {
    const h = harness({ head: async () => "base-sha" });
    expect(await runBuilderLifecycle(h.input(), h.deps)).toBeNull();
    expect(h.calls).toEqual(["commit"]);
  });

  test("a rejected push fails without opening a PR and never retries with force", async () => {
    const h = harness({ push: async (...args) => { h.pushes.push(args); return { ok: false, error: "non-fast-forward" }; } });
    const result = await runBuilderLifecycle(h.input(), h.deps);
    expect(result).toMatchObject({ status: "failed" });
    expect(result?.error).toContain("non-fast-forward");
    expect(h.pushes).toHaveLength(1);
    expect(h.pushes[0]).toHaveLength(3);
    expect(h.calls).not.toContain("createPr");
  });

  test("a gh failure after the push is failed but keeps the pushed branch and sha", async () => {
    const h = harness({ createPr: async () => { throw new Error("gh: not logged in"); } });
    expect(await runBuilderLifecycle(h.input(), h.deps)).toMatchObject({ status: "failed", headBranch: "tack/pr/ses/work", pushedSha: "head-sha", error: "gh: not logged in" });
  });

  test("the reported slug renames the PR branch uniquely, and the Jira key keeps its prefix", async () => {
    const h = harness();
    await runBuilderLifecycle(h.input({ report: { title: "T", body: "B", slug: "add-thing" } }), h.deps);
    expect(h.pushes[0]![2]).toBe("tack/pr/ses/add-thing-2");
    const jira = harness();
    await runBuilderLifecycle(jira.input({ report: { title: "T", body: "B", slug: "add-thing" } }, { jiraKey: "ABC-12" }), jira.deps);
    expect(String(jira.pushes[0]![2])).toContain("ABC-12");
  });

  test("without report_pr the title falls back to the prompt's first line and the body to the agent's output", async () => {
    const h = harness();
    const result = await runBuilderLifecycle(h.input({ report: null }), h.deps);
    expect(result).toMatchObject({ title: "Fallback title", body: "output text" });
  });
});
