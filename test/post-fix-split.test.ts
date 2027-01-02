import { describe, expect, test } from "bun:test";
import { postFixAct, type PostFixActDeps, type PostFixActInput } from "../src/prwatch/post-fix";
import { recordPostFix } from "../src/prwatch/watch";
import {
  assignPrFeedback, createAgent, createSession, getAgent, insertPrFeedback, listAgentPrFeedback, listSessionPrs, setAgentStatus, upsertSessionPr, deleteSession,
} from "../src/db";

function actHarness(overrides: Partial<PostFixActDeps> = {}) {
  const calls: string[] = [], pushes: unknown[][] = [], bodies: string[] = [];
  const deps: PostFixActDeps = {
    commit: async () => { calls.push("commit"); return true; },
    ensureSigned: async () => { calls.push("sign"); return { status: "ok", resigned: 0 }; },
    push: async (...args) => { calls.push("push"); pushes.push(args); return { ok: true }; },
    head: async () => calls.includes("push") ? "pushed-sha-1234" : "head-sha",
    base: async () => "base-sha",
    fetchBody: async () => "Base description",
    updateBody: async (_repo, _n, body) => { calls.push("updateBody"); bodies.push(body); },
    login: async () => "octo",
    threadReply: async () => { calls.push("threadReply"); return "https://github.com/a/b/pull/3#discussion_r1"; },
    issueComment: async () => { calls.push("issueComment"); return "https://github.com/a/b/pull/3#issuecomment-1"; },
    ...overrides,
  };
  const input = (patch: Partial<PostFixActInput> = {}): PostFixActInput => ({
    worktreePath: "/wt", branch: "tack/ses/fix", repoPath: "/repo", diffBase: "base-sha", prHeadBranch: "pr-head", prNumber: 3, prUrl: "https://github.com/a/b/pull/3",
    autoPush: true, replies: true, commitSubject: "Address review feedback", baseDescription: "Base description", proposedDescription: "New description",
    items: [{ id: "fb1", sourceId: "IC_1", sourceKind: "issue_comment", inReplyTo: null, author: "alice", isBot: false, url: null, original: "Rename it", decision: "fixed", reply: "Renamed." }],
    ...patch,
  });
  return { calls, pushes, bodies, deps, input };
}

describe("fixer act (runs on the agent's machine)", () => {
  test("commits, signs, pushes HEAD to the PR branch without force, updates the description and replies citing the pushed commit", async () => {
    const h = actHarness();
    const result = await postFixAct(h.input(), () => {}, h.deps);
    expect(h.calls).toEqual(["commit", "sign", "push", "updateBody", "issueComment"]);
    expect(h.pushes).toEqual([["/wt", "HEAD", "pr-head"]]);
    expect(result).toMatchObject({ outcome: "pushed", pushedSha: "pushed-sha-1234", descriptionUpdated: true, description: "New description", replies: [{ feedbackId: "fb1", handled: "posted" }] });
  });

  test("a description edited on GitHub during the run is left alone", async () => {
    const h = actHarness({ fetchBody: async () => "A human edited this" });
    const result = await postFixAct(h.input(), () => {}, h.deps);
    expect(h.calls).not.toContain("updateBody");
    expect(result.descriptionUpdated).toBe(false);
  });

  test("a signing failure pushes nothing and replies to nothing", async () => {
    const h = actHarness({ ensureSigned: async () => ({ status: "error", error: "agent refused", unsigned: 1 }) });
    const result = await postFixAct(h.input(), () => {}, h.deps);
    expect(result).toMatchObject({ outcome: "awaiting_signature", replies: [] });
    expect(result.error).toContain("agent refused");
    expect(h.calls).not.toContain("push");
    expect(h.calls).not.toContain("issueComment");
  });

  test("a rejected push is reported, never forced, and nothing is posted", async () => {
    const h = actHarness({ push: async (...args) => { h.pushes.push(args); return { ok: false, error: "non-fast-forward" }; } });
    const result = await postFixAct(h.input(), () => {}, h.deps);
    expect(result).toMatchObject({ outcome: "push_rejected", error: "non-fast-forward" });
    expect(h.pushes).toHaveLength(1);
    expect(h.calls).not.toContain("issueComment");
  });

  test("with autoPush off the commits stay local", async () => {
    const h = actHarness();
    const result = await postFixAct(h.input({ autoPush: false }), () => {}, h.deps);
    expect(result.outcome).toBe("not_pushed");
    expect(h.calls).not.toContain("push");
  });
});

describe("fixer record (runs on the laptop)", () => {
  function setup() {
    const session = createSession({ title: "split" });
    upsertSessionPr({ sessionId: session.id, url: "https://github.com/a/b/pull/3", number: 3, state: "open", headBranch: "pr-head" });
    const pr = listSessionPrs(session.id)[0]!;
    const agent = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr.id });
    setAgentStatus(agent.id, "done");
    const feedback = insertPrFeedback({ sessionPrId: pr.id, sourceId: "IC_1", sourceKind: "issue_comment" });
    assignPrFeedback([feedback.id], agent.id);
    return { session, pr, agent: getAgent(agent.id)!, feedback };
  }

  test("a pushed result marks feedback handled with the reply url and latches post-fix", () => {
    const { session, pr, agent, feedback } = setup();
    try {
      recordPostFix(agent, pr, listAgentPrFeedback(agent.id), { outcome: "pushed", pushedSha: "abc1234", descriptionUpdated: false, replies: [{ feedbackId: feedback.id, handled: "posted", url: "https://reply" }] }, () => {});
      expect(listAgentPrFeedback(agent.id)[0]).toMatchObject({ reply_url: "https://reply" });
      expect(listAgentPrFeedback(agent.id)[0]!.handled_at).not.toBeNull();
      expect(getAgent(agent.id)).toMatchObject({ fix_outcome: "pushed", fix_pushed_sha: "abc1234" });
      expect(getAgent(agent.id)!.post_fixed_at).not.toBeNull();
    } finally { deleteSession(session.id); }
  });

  test("a signing failure inside the retry window keeps the items open and the run unlatched", () => {
    const { session, pr, agent } = setup();
    try {
      recordPostFix(agent, pr, listAgentPrFeedback(agent.id), { outcome: "awaiting_signature", error: "locked", descriptionUpdated: false, replies: [] }, () => {});
      expect(getAgent(agent.id)).toMatchObject({ fix_outcome: "awaiting_signature", post_fixed_at: null });
      expect(getAgent(agent.id)!.error).toContain("Waiting for commit signing");
      expect(listAgentPrFeedback(agent.id)[0]!.handled_at).toBeNull();
    } finally { deleteSession(session.id); }
  });

  test("a rejected push releases the items for the next tick", () => {
    const { session, pr, agent } = setup();
    try {
      recordPostFix(agent, pr, listAgentPrFeedback(agent.id), { outcome: "push_rejected", error: "non-fast-forward", descriptionUpdated: false, replies: [] }, () => {});
      expect(getAgent(agent.id)).toMatchObject({ fix_outcome: "push_rejected" });
      expect(listAgentPrFeedback(agent.id)).toHaveLength(0);
    } finally { deleteSession(session.id); }
  });
});
