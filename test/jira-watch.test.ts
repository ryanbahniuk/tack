import { describe, expect, test } from "bun:test";
import { completionMarker, parseCompletionVerdict, sessionPrsSettled } from "../src/jirawatch/completion";
import { selectDoneTransition } from "../src/projects/jira";

describe("Jira completion", () => {
  test("requires a merged PR and no open PRs", () => {
    expect(sessionPrsSettled([])).toBe(false);
    expect(sessionPrsSettled([{ state: "closed" }])).toBe(false);
    expect(sessionPrsSettled([{ state: "merged" }, { state: "draft" }])).toBe(false);
    expect(sessionPrsSettled([{ state: "merged" }, { state: "closed" }])).toBe(true);
  });
  test("marker follows the latest merge", () => {
    expect(completionMarker([{ state: "merged", merged_at: "2026-01-01" }, { state: "merged", merged_at: "2026-02-01" }, { state: "closed", merged_at: null }])).toBe("2026-02-01");
  });
  test("requires a valid final JSON verdict", () => {
    const json = '{"key":"ABC-1","done":true,"confidence":"high","reason":"covered","unmet":[]}';
    expect(parseCompletionVerdict(`\`\`\`json\n${json}\n\`\`\``, "ABC-1")?.done).toBe(true);
    expect(parseCompletionVerdict(json, "ABC-1")).toBeNull();
    expect(parseCompletionVerdict("```json\n{\n```", "ABC-1")).toBeNull();
    expect(parseCompletionVerdict(`\`\`\`json\n${json}\n\`\`\``, "OTHER-1")).toBeNull();
  });
  test("prefers Done and falls back to another Done-category transition", () => {
    const transition = (id: string, name: string, category: string) => ({ id, name, to: { name, statusCategory: { key: category } } });
    const other = transition("1", "Complete", "done"), done = transition("2", "done", "done");
    expect(selectDoneTransition({ transitions: [other, done] })?.id).toBe("2");
    expect(selectDoneTransition({ transitions: [other] })?.id).toBe("1");
    expect(selectDoneTransition({ transitions: [transition("3", "Done", "new")] })).toBeNull();
  });
});

test("claims serialize checks, allow stale takeover, and preserve check results on refresh", async () => {
  const { createSession, deleteSession, claimJiraCheck, releaseJiraCheck, getSession, upsertSessionJiraTicket, setJiraCheckResult, listSessionJiraTickets } = await import("../src/db");
  const session = createSession({});
  try {
    const first = new Date("2026-01-01T00:00:00.000Z");
    expect(claimJiraCheck(session.id, first)).toBe(true);
    expect(claimJiraCheck(session.id, new Date(first.getTime() + 60_000))).toBe(false);
    expect(claimJiraCheck(session.id, new Date(first.getTime() + 15 * 60_000))).toBe(false);
    expect(claimJiraCheck(session.id, new Date(first.getTime() + 15 * 60_000 + 1))).toBe(true);
    releaseJiraCheck(session.id, first.toISOString());
    expect(getSession(session.id)?.jira_check_claimed_at).not.toBeNull();
    upsertSessionJiraTicket({ sessionId: session.id, key: "ABC-1" });
    setJiraCheckResult(session.id, "ABC-1", "not_done", "Missing work", "/artifact/check.md", "marker");
    const before = listSessionJiraTickets(session.id)[0]!;
    upsertSessionJiraTicket({ sessionId: session.id, key: "ABC-1", status: "In progress" });
    const after = listSessionJiraTickets(session.id)[0]!;
    expect([after.check_name, after.check_at, after.check_result, after.check_reason, after.check_ref, after.check_marker]).toEqual([before.check_name, before.check_at, before.check_result, before.check_reason, before.check_ref, before.check_marker]);
  } finally { deleteSession(session.id); }
});

import { Database } from "bun:sqlite";
import { createSession, deleteSession, listSessionJiraTickets, migrate, setSessionStatus, upsertSessionJiraTicket, upsertSessionPr, setJiraCheckResult } from "../src/db";
import { jiraWatchFinished, jiraWatchPass } from "../src/jirawatch/watch";
import type { TackConfig } from "../src/config/schema";

const watchConfig = (mode: "off" | "evaluate" | "update", comment = true) => ({ jira: { siteUrl: "https://jira.example", mcpServer: "fake", watch: { mode, comment, start: false, intervalSeconds: 300 } } } as TackConfig);
const verdict = (confidence = "high") => `\`\`\`json\n${JSON.stringify({ key: "ABC-1", done: true, confidence, reason: "Requirements met", unmet: [] })}\n\`\`\``;
const refresh = async () => ({ tickets: [], skipped: [], unavailable: false });

async function checkFixture<T>(fn: (id: string) => Promise<T> | T): Promise<T> {
  const session = createSession({});
  try { return await fn(session.id); } finally { deleteSession(session.id); }
}

function fakeJira() {
  const calls: string[] = [];
  return { calls, deps: {
    fetch: async () => ({ key: "ABC-1", title: "Issue", status: "Open", statusCategory: "new", description: "Requirements", subtasks: [] }),
    transition: async () => { calls.push("transition"); return { kind: "updated" as const, status: "Done" }; },
    comment: async (_config: TackConfig, _key: string, body: string) => { calls.push(body); },
  } };
}

function addTicketAndPr(id: string, state = "merged") {
  upsertSessionJiraTicket({ sessionId: id, key: "ABC-1", statusCategory: "new" });
  upsertSessionPr({ sessionId: id, url: "https://example.com/pr/1", state, mergedAt: state === "merged" ? "2026-01-01" : null });
}

test("watcher exit conditions include inactive, off, empty, done and checked tickets", async () => {
  await checkFixture(id => {
    const config = watchConfig("evaluate");
    expect(jiraWatchFinished(id, config)).toBe(true);
    addTicketAndPr(id);
    expect(jiraWatchFinished(id, watchConfig("off"))).toBe(true);
    expect(jiraWatchFinished(id, config)).toBe(false);
    setJiraCheckResult(id, "ABC-1", "not_done", "missing", null, "2026-01-01");
    expect(jiraWatchFinished(id, config)).toBe(true);
    upsertSessionPr({ sessionId: id, url: "https://example.com/pr/2", state: "open" });
    expect(jiraWatchFinished(id, config)).toBe(false);
    upsertSessionJiraTicket({ sessionId: id, key: "ABC-1", statusCategory: "done" });
    expect(jiraWatchFinished(id, config)).toBe(true);
    setSessionStatus(id, "archived");
    expect(jiraWatchFinished(id, config)).toBe(true);
  });
  expect(jiraWatchFinished("missing-session", watchConfig("evaluate"))).toBe(true);
});

test.each([
  ["off", false, true, "would_update", 0],
  ["evaluate", false, true, "would_update", 0],
  ["update", true, true, "would_update", 0],
  ["update", false, false, "updated", 1],
  ["update", false, true, "updated", 2],
] as const)("%s dry=%s comment=%s records %s", async (mode, dryRun, comment, expected, writes) => {
  await checkFixture(async id => {
    addTicketAndPr(id);
    const fake = fakeJira();
    expect(await jiraWatchPass(id, watchConfig(mode, comment), { dryRun, refresh, deps: fake.deps, runner: async () => verdict() })).toBe(true);
    const ticket = listSessionJiraTickets(id)[0]!;
    expect(ticket.check_result).toBe(expected);
    expect(fake.calls.length).toBe(writes);
    if (writes === 2) {
      expect(fake.calls[1]).toContain("Marked done by Tack");
      expect(fake.calls[1]).toContain("https://example.com/pr/1");
      expect(fake.calls[1]).toContain(id);
    }
  });
});

test.each([["missing", "text", "error"], ["malformed", "```json\n{\n```", "error"], ["medium confidence", verdict("medium"), "not_done"]])("%s verdict never writes", async (_name, output, expected) => {
  await checkFixture(async id => {
    addTicketAndPr(id);
    const fake = fakeJira();
    await jiraWatchPass(id, watchConfig("update"), { refresh, deps: fake.deps, runner: async () => output });
    expect(listSessionJiraTickets(id)[0]!.check_result).toBe(expected);
    expect(fake.calls).toEqual([]);
  });
});

test("force bypasses both settled gate and marker latch", async () => {
  await checkFixture(async id => {
    addTicketAndPr(id, "open");
    const fake = fakeJira();
    let runs = 0;
    const options = { refresh, deps: fake.deps, runner: async () => { runs++; return verdict(); } };
    await jiraWatchPass(id, watchConfig("evaluate"), options);
    expect(runs).toBe(0);
    await jiraWatchPass(id, watchConfig("evaluate"), { ...options, force: true });
    expect(runs).toBe(1);
    upsertSessionPr({ sessionId: id, url: "https://example.com/pr/1", state: "merged", mergedAt: "2026-01-01" });
    setJiraCheckResult(id, "ABC-1", "not_done", "missing", null, "2026-01-01");
    await jiraWatchPass(id, watchConfig("evaluate"), options);
    expect(runs).toBe(1);
    await jiraWatchPass(id, watchConfig("evaluate"), { ...options, force: true });
    expect(runs).toBe(2);
  });
});

test("migration adds Jira watch fields to an in-memory database", () => {
  const db = new Database(":memory:");
  try {
    migrate(db); migrate(db);
    const columns = (table: string) => (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);
    expect(columns("sessions")).toContain("jira_check_claimed_at");
    expect(columns("sessions")).toContain("jira_watch_code_version");
    expect(columns("session_jira_tickets")).toContain("check_marker");
    expect(columns("session_jira_tickets")).toContain("check_ref");
    for (const column of ["start_result", "start_reason", "start_at"]) expect(columns("session_jira_tickets")).toContain(column);
    expect(db.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({ v: 37 });
  } finally { db.close(); }
});

test("no Done-category transition is recorded without a comment", async () => {
  await checkFixture(async id => {
    addTicketAndPr(id);
    const fake = fakeJira();
    const deps = { ...fake.deps, transition: async () => ({ kind: "no_transition" as const }) };
    await jiraWatchPass(id, watchConfig("update"), { refresh, deps, runner: async () => verdict() });
    expect(listSessionJiraTickets(id)[0]!.check_result).toBe("no_transition");
    expect(fake.calls).toEqual([]);
  });
});

test("a later merge re-triggers a ticket check", async () => {
  await checkFixture(async id => {
    addTicketAndPr(id);
    const fake = fakeJira();
    let runs = 0;
    const options = { refresh, deps: fake.deps, runner: async () => { runs++; return verdict("medium"); } };
    await jiraWatchPass(id, watchConfig("evaluate"), options);
    await jiraWatchPass(id, watchConfig("evaluate"), options);
    expect(runs).toBe(1);
    upsertSessionPr({ sessionId: id, url: "https://example.com/pr/2", state: "merged", mergedAt: "2026-02-01" });
    await jiraWatchPass(id, watchConfig("evaluate"), options);
    expect(runs).toBe(2);
    expect(listSessionJiraTickets(id)[0]!.check_marker).toBe("2026-02-01");
  });
});

import { addSharedContext, listSessionPrs, setSessionPrBodyRef } from "../src/db";
import { writeSessionPrBody, writeSharedContext } from "../src/artifacts/store";
import { describeJiraCheckOutcome } from "../src/jirawatch/watch";
import { jiraTicketChecks } from "../src/jirawatch/completion";

async function relatedFixture<T>(fn: (id: string, otherId: string) => Promise<T> | T): Promise<T> {
  const other = createSession({});
  try { return await checkFixture(id => fn(id, other.id)); } finally { deleteSession(other.id); }
}

function addOtherSessionWork(otherId: string, url: string, state: string, body: string, contract?: string) {
  upsertSessionJiraTicket({ sessionId: otherId, key: "ABC-1", statusCategory: "new" });
  upsertSessionPr({ sessionId: otherId, url, title: `PR ${url}`, state, mergedAt: state === "merged" ? "2025-12-01" : null });
  const pr = listSessionPrs(otherId).find(p => p.url === url)!;
  setSessionPrBodyRef(pr.id, writeSessionPrBody(otherId, pr.id, body));
  if (contract) addSharedContext({ sessionId: otherId, bodyRef: writeSharedContext(otherId, 1, contract), authoredBy: "supervisor" });
}

async function capturePrompt(id: string, mode: "evaluate" | "update" = "evaluate", fake = fakeJira()): Promise<string> {
  let prompt = "";
  await jiraWatchPass(id, watchConfig(mode), { refresh, deps: fake.deps, runner: async (_c, _s, p) => { prompt = p; return verdict(); } });
  return prompt;
}

describe("cross-session completion evidence", () => {
  test("another session's merged PR and shared contract appear in the prompt", async () => {
    await relatedFixture(async (id, otherId) => {
      addTicketAndPr(id);
      addOtherSessionWork(otherId, "https://example.com/other/3097", "merged", "Refuses Poppy clients for secret auth", "Earlier contract: AC2");
      const prompt = await capturePrompt(id);
      expect(prompt).toContain("PRs from other Tack sessions linked to ABC-1");
      expect(prompt).toContain(`Session ${otherId}`);
      expect(prompt).toContain(`${otherId} | PR https://example.com/other/3097 | merged | 2025-12-01 | https://example.com/other/3097`);
      expect(prompt).toContain("Refuses Poppy clients for secret auth");
      expect(prompt).toContain("Earlier contract: AC2");
      expect(prompt).not.toContain("exceeds this session");
    });
  });

  test("another session's open PR is listed with its open state", async () => {
    await relatedFixture(async (id, otherId) => {
      addTicketAndPr(id);
      addOtherSessionWork(otherId, "https://example.com/other/4", "open", "Still in review");
      const prompt = await capturePrompt(id);
      expect(prompt).toContain("| open |  | https://example.com/other/4");
      expect(prompt).toContain("still open or draft");
    });
  });

  test("archived sessions linking the same ticket still count as evidence", async () => {
    await relatedFixture(async (id, otherId) => {
      addTicketAndPr(id);
      addOtherSessionWork(otherId, "https://example.com/other/5", "merged", "Archived work");
      setSessionStatus(otherId, "archived");
      expect(await capturePrompt(id)).toContain("https://example.com/other/5");
    });
  });

  test("sessions linking a different ticket are not evidence", async () => {
    await relatedFixture(async (id, otherId) => {
      addTicketAndPr(id);
      upsertSessionJiraTicket({ sessionId: otherId, key: "XYZ-9" });
      upsertSessionPr({ sessionId: otherId, url: "https://example.com/unrelated", state: "merged", mergedAt: "2025-12-01" });
      expect(await capturePrompt(id)).not.toContain("https://example.com/unrelated");
    });
  });

  test("the Done comment lists merged PRs from every linked session but not open ones", async () => {
    await relatedFixture(async (id, otherId) => {
      addTicketAndPr(id);
      addOtherSessionWork(otherId, "https://example.com/other/3097", "merged", "body");
      upsertSessionPr({ sessionId: otherId, url: "https://example.com/other/closed", state: "closed" });
      const fake = fakeJira();
      await capturePrompt(id, "update", fake);
      const comment = fake.calls[1]!;
      expect(comment).toContain("https://example.com/pr/1");
      expect(comment).toContain("https://example.com/other/3097");
      expect(comment).not.toContain("https://example.com/other/closed");
    });
  });

  test("another session's PRs do not move this session's marker or settled gate", async () => {
    await relatedFixture(async (id, otherId) => {
      addTicketAndPr(id, "open");
      addOtherSessionWork(otherId, "https://example.com/other/6", "merged", "body");
      let runs = 0;
      await jiraWatchPass(id, watchConfig("evaluate"), { refresh, deps: fakeJira().deps, runner: async () => { runs++; return verdict(); } });
      expect(runs).toBe(0);
    });
  });
});

test("recheck re-runs a ticket already checked at the current marker but keeps the settled gate", async () => {
  await checkFixture(async id => {
    addTicketAndPr(id);
    let runs = 0;
    const options = { refresh, deps: fakeJira().deps, runner: async () => { runs++; return verdict("medium"); } };
    await jiraWatchPass(id, watchConfig("evaluate"), options);
    await jiraWatchPass(id, watchConfig("evaluate"), options);
    expect(runs).toBe(1);
    await jiraWatchPass(id, watchConfig("evaluate"), { ...options, recheck: true });
    expect(runs).toBe(2);
    upsertSessionPr({ sessionId: id, url: "https://example.com/pr/2", state: "draft" });
    await jiraWatchPass(id, watchConfig("evaluate"), { ...options, recheck: true });
    expect(runs).toBe(2);
  });
});

describe("describeJiraCheckOutcome", () => {
  const ticket = (key: string, check_result: string | null, check_reason: string | null, status_category: string | null = "new") => ({ key, check_result, check_reason, status_category });
  test("lists each ticket's result and reason", () => {
    expect(describeJiraCheckOutcome({ claimed: true, prs: [{ state: "merged" }], tickets: [ticket("ABC-1", "not_done", "AC2 missing"), ticket("ABC-2", "would_update", "Requirements met")] }))
      .toBe("ABC-1: not_done — AC2 missing · ABC-2: would_update — Requirements met");
  });
  test("reports unchecked and already-done tickets without a reason", () => {
    expect(describeJiraCheckOutcome({ claimed: true, prs: [{ state: "merged" }], tickets: [ticket("ABC-1", null, null), ticket("ABC-2", null, null, "done")] }))
      .toBe("ABC-1: not_checked · ABC-2: already_done");
  });
  test("explains the settled-PR gate", () => {
    expect(describeJiraCheckOutcome({ claimed: true, prs: [{ state: "merged" }, { state: "open" }], tickets: [ticket("ABC-1", "not_done", "old")] }))
      .toBe("PRs not all merged/closed yet; nothing to check");
  });
  test("reports a check that is already running", () => {
    expect(describeJiraCheckOutcome({ claimed: false, prs: [{ state: "merged" }], tickets: [] })).toBe("A Jira check is already running");
  });
  test("reports an error message", () => {
    expect(describeJiraCheckOutcome({ error: new Error("Jira unreachable") })).toBe("Jira unreachable");
  });
});

test("check_prs ticket entries carry status and the latest check verdict", async () => {
  await checkFixture(id => {
    upsertSessionJiraTicket({ sessionId: id, key: "ABC-1", status: "In Progress", statusCategory: "indeterminate" });
    upsertSessionJiraTicket({ sessionId: id, key: "ABC-2", status: "To Do", statusCategory: "new" });
    setJiraCheckResult(id, "ABC-1", "not_done", "AC2 missing", null, "2026-01-01");
    const [checked, unchecked] = jiraTicketChecks(listSessionJiraTickets(id));
    expect(checked).toMatchObject({ key: "ABC-1", status: "In Progress", statusCategory: "indeterminate", check: { result: "not_done", reason: "AC2 missing" } });
    expect(typeof checked!.check!.at).toBe("string");
    expect(unchecked).toEqual({ key: "ABC-2", status: "To Do", statusCategory: "new", start: null, check: null });
  });
});

import { selectInProgressTransition } from "../src/projects/jira";

test("start transition prefers the In Progress target and falls back to any in-progress category", () => {
  const item = (id: string, name: string, category: string) => ({ id, to: { name, statusCategory: { key: category } } });
  const other = item("1", "Doing", "indeterminate"), preferred = item("2", "in progress", "indeterminate");
  expect(selectInProgressTransition({ transitions: [other, preferred] })?.id).toBe("2");
  expect(selectInProgressTransition([other])?.id).toBe("1");
  expect(selectInProgressTransition([item("3", "Open", "new")])).toBeNull();
});

test.each([
  ["off", false, true, 0], ["evaluate", false, true, 0], ["update", true, true, 0],
  ["update", false, false, 0], ["update", false, true, 1],
] as const)("start gate %s dry=%s enabled=%s", async (mode, dryRun, enabled, expected) => {
  await checkFixture(async id => {
    upsertSessionJiraTicket({ sessionId: id, key: "ABC-1", statusCategory: "new" });
    const config = watchConfig(mode); config.jira!.watch.start = enabled;
    let calls = 0;
    await jiraWatchPass(id, config, { dryRun, refresh, startDeps: { start: async () => { calls++; return { transitioned: "In Progress", noTransition: false, assignment: "assigned", status: "In Progress", statusCategory: "indeterminate" }; } } });
    expect(calls).toBe(expected);
    if (expected) expect(listSessionJiraTickets(id)[0]).toMatchObject({ start_result: "updated", status: "In Progress", status_category: "indeterminate" });
  });
});

test.each([
  ["already_self", false, "no_change", "already assigned to you"],
  ["other", false, "no_change", "assigned to someone else"],
  ["other", true, "no_transition", "No In Progress transition"],
] as const)("start records %s and missing transition=%s", async (assignment, noTransition, result, reason) => {
  await checkFixture(async id => {
    upsertSessionJiraTicket({ sessionId: id, key: "ABC-1", statusCategory: "new" });
    const config = watchConfig("update"); config.jira!.watch.start = true;
    await jiraWatchPass(id, config, { refresh, startDeps: { start: async () => ({ transitioned: null, noTransition, assignment, status: "In Progress", statusCategory: "indeterminate" }) } });
    const ticket = listSessionJiraTickets(id)[0]!;
    expect(ticket.start_result).toBe(result); expect(ticket.start_reason).toContain(reason);
  });
});

test("start errors retry, success latches, and start runs before completion", async () => {
  await checkFixture(async id => {
    addTicketAndPr(id);
    const config = watchConfig("update"); config.jira!.watch.start = true;
    const order: string[] = []; let calls = 0;
    const fake = fakeJira();
    const options = { refresh, startDeps: { start: async () => { order.push("start"); if (++calls === 1) throw new Error("failed"); return { transitioned: null, noTransition: false, assignment: "already_self" as const, status: "In Progress", statusCategory: "indeterminate" }; } }, deps: { ...fake.deps, fetch: async () => { order.push("completion"); return fake.deps.fetch(); } }, runner: async () => verdict("medium") };
    await jiraWatchPass(id, config, options);
    expect(order).toEqual(["start", "completion"]); expect(listSessionJiraTickets(id)[0]!.start_result).toBe("error");
    expect(jiraWatchFinished(id, config)).toBe(false);
    await jiraWatchPass(id, config, options); await jiraWatchPass(id, config, options);
    expect(calls).toBe(2); expect(listSessionJiraTickets(id)[0]!.start_result).toBe("no_change");
  });
});
