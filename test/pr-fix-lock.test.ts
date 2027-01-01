import { expect, spyOn, test } from "bun:test";
import { acquirePrimaryLock, createAgent, createSession, deleteSession, getAgent, listSessionPrs, setAgentPlacement, setAgentStatus, setAgentWorktree, upsertSessionPr } from "../src/db";
import type { Project, TackConfig } from "../src/config/schema";
import { primaryWorktreePath } from "../src/worktree/worktree";
import * as worktree from "../src/worktree/worktree";
import * as gitPush from "../src/projects/git-push";
import { postFix } from "../src/prwatch/watch";

function setup(placement: "local" | "remote", status: "done" | "failed") {
  const session = createSession({});
  upsertSessionPr({ sessionId: session.id, projectName: "app", number: 1, url: `https://github.com/a/b/pull/${session.id}`, state: "open", headBranch: "pr" });
  const pr = listSessionPrs(session.id)[0]!;
  const agent = createAgent({ sessionId: session.id, projectName: "app", prFix: true, sessionPrId: pr.id });
  setAgentPlacement(agent.id, placement, placement === "remote" ? "box" : null, null);
  setAgentWorktree(agent.id, primaryWorktreePath(session.id, "app"), "pr");
  setAgentStatus(agent.id, status);
  return { session, pr, agent: getAgent(agent.id)! };
}

test("a failed local PR fix on the primary still requires its lock", async () => {
  const f = setup("local", "failed");
  try {
    await postFix(f.agent, f.pr, { path: "/tmp" } as Project, { prWatch: { autoPush: true, reply: false } } as TackConfig, () => {});
    expect(getAgent(f.agent.id)?.error).toBe("PR fix no longer holds its primary worktree lock");
  } finally { deleteSession(f.session.id); }
});

test("a completed remote PR fix holding the primary lock reaches push", async () => {
  const f = setup("remote", "done");
  expect(acquirePrimaryLock(f.session.id, "app", f.agent.id, process.pid).ok).toBe(true);
  const commit = spyOn(worktree, "commitWorktreeAsync").mockResolvedValue(false);
  const head = spyOn(worktree, "worktreeHead").mockResolvedValue("new");
  const base = spyOn(worktree, "worktreeBase").mockResolvedValue("old");
  const sign = spyOn(worktree, "ensureSignedCommits").mockResolvedValue({ status: "skipped" });
  const push = spyOn(gitPush, "pushBranch").mockResolvedValue({ ok: true });
  try {
    await postFix(f.agent, f.pr, { path: "/tmp" } as Project, { prWatch: { autoPush: true, reply: false } } as TackConfig, () => {});
    expect(push).toHaveBeenCalledWith(f.agent.worktree_path!, "HEAD", "pr");
  } finally { for (const mock of [commit, head, base, sign, push]) mock.mockRestore(); deleteSession(f.session.id); }
});
