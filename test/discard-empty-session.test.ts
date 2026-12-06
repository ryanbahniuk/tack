import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import {
  createAgent, createSession, deleteSession, getSession, markSessionFirstPrompt, migrate, setSessionStatus,
  setSessionTitle, stampSessionHeartbeat, upsertSessionJiraTicket, upsertSessionPr,
} from "../src/db";
import type { TackConfig } from "../src/config/schema";
import * as tmux from "../src/session/tmux";
import { discardEmptySessionOnDetach, isDiscardableEmptySession } from "../src/session/lifecycle";
import { supervisorPromptPath, writeSupervisorPrompt } from "../src/supervisor/prompt";

const config = { projects: [] } as unknown as TackConfig;
const sessions: string[] = [];
const mocks: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const mock of mocks.splice(0)) mock.mockRestore();
  for (const id of sessions.splice(0)) {
    if (getSession(id)) deleteSession(id);
    rmSync(supervisorPromptPath(id), { force: true });
  }
});

function unseeded(runtime: "claude" | "codex" = "claude") {
  const session = createSession({ runtime });
  sessions.push(session.id);
  return session;
}

const discardable = (id: string, hook = true) => isDiscardableEmptySession(getSession(id)!, hook);

describe("isDiscardableEmptySession", () => {
  test("a fresh unseeded session on a prompt-hook runtime is discardable", () => {
    expect(discardable(unseeded().id)).toBe(true);
  });

  test("a runtime without the prompt hook can never prove the human stayed silent", () => {
    expect(discardable(unseeded().id, false)).toBe(false);
  });

  test("any submitted prompt keeps the session", () => {
    const { id } = unseeded();
    markSessionFirstPrompt(id);
    expect(discardable(id)).toBe(false);
  });

  test("a title keeps the session, but a blank one does not", () => {
    const blank = unseeded();
    setSessionTitle(blank.id, "   ");
    expect(discardable(blank.id)).toBe(true);
    const titled = unseeded();
    setSessionTitle(titled.id, "fix the build");
    expect(discardable(titled.id)).toBe(false);
  });

  test("a stashed seed prompt keeps the session, but an empty stash does not", () => {
    const { id } = unseeded();
    writeSupervisorPrompt(id, "");
    expect(discardable(id)).toBe(true);
    writeSupervisorPrompt(id, "seed");
    expect(discardable(id)).toBe(false);
  });

  test("agents, session PRs and linked Jira tickets each keep the session", () => {
    const withAgent = unseeded();
    createAgent({ sessionId: withAgent.id, projectName: "test" });
    const withPr = unseeded();
    upsertSessionPr({ sessionId: withPr.id, url: `https://example.com/${withPr.id}/1`, number: 1, state: "open" });
    const withTicket = unseeded();
    upsertSessionJiraTicket({ sessionId: withTicket.id, key: "TACK-1" });
    for (const s of [withAgent, withPr, withTicket]) expect(discardable(s.id)).toBe(false);
  });

  test("archived sessions are never discarded", () => {
    const { id } = unseeded();
    setSessionStatus(id, "archived");
    expect(discardable(id)).toBe(false);
  });
});

describe("discardEmptySessionOnDetach", () => {
  test("deletes an empty session whose recorded pid is the current process without signalling it", () => {
    mocks.push(spyOn(tmux, "tmuxKillSession").mockImplementation(() => {}));
    const signal = spyOn(process, "kill");
    mocks.push(signal);
    const { id } = unseeded();
    stampSessionHeartbeat(id, process.pid);
    expect(discardEmptySessionOnDetach(id, config)).toBe(true);
    expect(getSession(id)).toBeNull();
    expect(signal.mock.calls.some(([pid]) => pid === process.pid)).toBe(false);
  });

  test("is a no-op once a prompt was submitted, for non-hook runtimes, and for unknown sessions", () => {
    mocks.push(spyOn(tmux, "tmuxKillSession").mockImplementation(() => {}));
    const prompted = unseeded();
    markSessionFirstPrompt(prompted.id);
    const codex = unseeded("codex");
    expect(discardEmptySessionOnDetach(prompted.id, config)).toBe(false);
    expect(discardEmptySessionOnDetach(codex.id, config)).toBe(false);
    expect(discardEmptySessionOnDetach("ses_missing", config)).toBe(false);
    expect(getSession(prompted.id)).not.toBeNull();
    expect(getSession(codex.id)).not.toBeNull();
  });
});

test("markSessionFirstPrompt keeps the first timestamp", async () => {
  const { id } = unseeded();
  markSessionFirstPrompt(id);
  const first = getSession(id)!.first_prompt_at;
  expect(first).toBeString();
  await Bun.sleep(5);
  markSessionFirstPrompt(id);
  expect(getSession(id)!.first_prompt_at).toBe(first);
});

test("the first_prompt_at migration backfills existing sessions from created_at", () => {
  const db = new Database(":memory:");
  migrate(db);
  db.exec(`ALTER TABLE sessions DROP COLUMN first_prompt_at;
    DELETE FROM _migrations WHERE version >= 31;
    INSERT INTO sessions (id, status, created_at, updated_at) VALUES ('old', 'active', 'created', 'updated');`);
  migrate(db);
  expect(db.query("SELECT first_prompt_at FROM sessions WHERE id = 'old'").get()).toEqual({ first_prompt_at: "created" });
  db.close();
});
