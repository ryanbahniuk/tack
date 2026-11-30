import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createSession, deleteSession, getSessionPr, listSessionPrs, markSessionPrLinked, upsertSessionPr } from "../src/db";
import * as prs from "../src/projects/prs";
import type { TackConfig } from "../src/config/schema";
import { closableSessionPrs, closeSessionPrs } from "../src/session/lifecycle";

const sessions: string[] = [];
const mocks: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const mock of mocks.splice(0)) mock.mockRestore();
  for (const id of sessions.splice(0)) deleteSession(id);
});

const config = { projects: [{ name: "app", path: "/repos/app" }] } as unknown as TackConfig;

function sessionWithPrs() {
  const session = createSession({});
  sessions.push(session.id);
  const add = (n: number, state: string, project = "app") =>
    upsertSessionPr({ sessionId: session.id, url: `https://github.com/acme/app/pull/${n}-${session.id}`, number: n, state, projectName: project });
  add(1, "open");
  add(2, "open");
  add(3, "merged");
  add(4, "closed");
  add(5, "open");
  markSessionPrLinked(listSessionPrs(session.id).find(p => p.number === 5)!.id);
  return session;
}

function mockGh(fail: (n: number) => boolean = () => false) {
  const calls: Array<{ repo: string; number: number; comment: string }> = [];
  mocks.push(spyOn(prs, "ghViewerLogin").mockResolvedValue("octocat"));
  mocks.push(spyOn(prs, "closePr").mockImplementation(async (repo, number, comment) => {
    calls.push({ repo, number, comment });
    if (fail(number)) throw new Error("gh pr close failed: boom");
  }));
  return calls;
}

describe("closeSessionPrs", () => {
  test("closes only open PRs Tack opened, skipping merged, closed and linked ones", async () => {
    const session = sessionWithPrs();
    const calls = mockGh();
    expect(closableSessionPrs(session.id).map(p => p.number)).toEqual([1, 2]);
    const result = await closeSessionPrs(session.id, config, "archived");
    expect(calls.map(c => [c.repo, c.number])).toEqual([["/repos/app", 1], ["/repos/app", 2]]);
    expect(result.closed.map(p => p.number)).toEqual([1, 2]);
    expect(result.failed).toEqual([]);
  });

  test("marks successfully closed rows closed so the archived session shows the right state", async () => {
    const session = sessionWithPrs();
    mockGh();
    const result = await closeSessionPrs(session.id, config, "deleted");
    for (const pr of result.closed) expect(getSessionPr(pr.id)?.state).toBe("closed");
    expect(closableSessionPrs(session.id)).toEqual([]);
    expect(listSessionPrs(session.id).find(p => p.number === 5)?.state).toBe("open");
  });

  test("a failing close is reported while the remaining PRs are still closed", async () => {
    const session = sessionWithPrs();
    const calls = mockGh(n => n === 1);
    const result = await closeSessionPrs(session.id, config, "archived");
    expect(calls.map(c => c.number)).toEqual([1, 2]);
    expect(result.closed.map(p => p.number)).toEqual([2]);
    expect(result.failed.map(f => [f.pr.number, f.error])).toEqual([[1, "gh pr close failed: boom"]]);
    expect(getSessionPr(result.failed[0]!.pr.id)?.state).toBe("open");
  });

  test("a PR whose project is missing from config is reported as failed without calling gh", async () => {
    const session = createSession({});
    sessions.push(session.id);
    upsertSessionPr({ sessionId: session.id, url: `https://github.com/acme/gone/pull/9-${session.id}`, number: 9, state: "open", projectName: "gone" });
    const calls = mockGh();
    const result = await closeSessionPrs(session.id, config, "archived");
    expect(calls).toEqual([]);
    expect(result.closed).toEqual([]);
    expect(result.failed[0]!.error).toContain("gone");
  });

  test("an unknown GitHub login still closes with a generic attribution", async () => {
    const session = sessionWithPrs();
    const calls = mockGh();
    mocks.push(spyOn(prs, "ghViewerLogin").mockRejectedValue(new Error("no gh")));
    await closeSessionPrs(session.id, config, "archived");
    expect(calls[0]!.comment).toContain("Sent from an AI agent");
  });
});

test("the close comment names the session and reason, is attributed, and carries the PR-watch marker", () => {
  const body = prs.buildSessionCloseComment("ses_123", "deleted", "octocat");
  expect(body).toContain("ses_123");
  expect(body).toContain("deleted");
  expect(body).toContain(prs.agentAttribution("octocat"));
  expect(body.endsWith(prs.PR_WATCH_MARKER)).toBe(true);
});
