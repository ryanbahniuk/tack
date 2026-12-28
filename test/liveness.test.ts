import { describe, expect, test } from "bun:test";
import { agentDisplayStatus, sessionActive, sessionAgentsRunning, sessionLive, sessionNeedsInput, sessionUnread, sessionWorking } from "../src/cli/liveness";
import { tmuxSessionName } from "../src/session/tmux";
import type { AgentRow, SessionRow } from "../src/db";
import { roleFields } from "./agent-roles";

const none = new Set<string>();
const before = "2026-11-14T10:00:00.000Z";
const seen = "2026-11-14T11:00:00.000Z";
const after = "2026-11-14T12:00:00.000Z";

const session = {
  id: "ses_test",
  awaiting_input_at: null,
  last_seen_at: seen,
} as unknown as SessionRow;

function agent(status: AgentRow["status"], finished_at: string | null = null, pid: number | null = null): AgentRow {
  return { status, finished_at, pid } as unknown as AgentRow;
}

describe("session activity", () => {
  test("only live non-manual agents count as running", () => {
    expect(sessionAgentsRunning([agent("running", null, process.pid)])).toBe(true);
    expect(sessionAgentsRunning([agent("running", null, 2147483646)])).toBe(false);
    expect(sessionAgentsRunning([agent("done", null, process.pid)])).toBe(false);
    expect(sessionAgentsRunning([{ ...agent("running", null, process.pid), ...roleFields("manual") }])).toBe(false);
  });

  test("a live supervisor or agent makes a session active", () => {
    expect(sessionActive({ ...session, pid: process.pid }, [], none)).toBe(true);
    expect(sessionActive({ ...session, pid: null }, [agent("running", null, process.pid)], none)).toBe(true);
    expect(sessionActive({ ...session, pid: null }, [], none)).toBe(false);
  });
});

describe("sessionWorking", () => {
  const working = { ...session, pid: process.pid, supervisor_turn_started_at: after };

  test("a live supervisor with a turn in progress is working", () => {
    expect(sessionWorking(working)).toBe(true);
  });

  test("an idle supervisor is not working", () => {
    expect(sessionWorking({ ...working, supervisor_turn_started_at: null })).toBe(false);
  });

  test("a pending plan prompt takes precedence over the turn flag", () => {
    expect(sessionWorking({ ...working, awaiting_input_at: after })).toBe(false);
  });

  test("a missing or dead supervisor cannot leave a stale working signal", () => {
    for (const pid of [null, 2147483646]) {
      expect(sessionWorking({ ...working, pid }, none)).toBe(false);
    }
  });
});

describe("supervisor running in tmux after its launcher exited", () => {
  const dead = { ...session, pid: 2147483646, supervisor_turn_started_at: after };
  const tmux = new Set([tmuxSessionName("ses_test")]);

  test("a dead pid with a tmux session is live and active", () => {
    expect(sessionLive(dead, tmux)).toBe(true);
    expect(sessionActive(dead, [], tmux)).toBe(true);
  });

  test("a dead pid with a tmux session mid-turn is working", () => {
    expect(sessionWorking(dead, tmux)).toBe(true);
  });

  test("a dead pid with a tmux session awaiting input is not working", () => {
    expect(sessionWorking({ ...dead, awaiting_input_at: after }, tmux)).toBe(false);
  });

  test("a dead pid with no tmux session is neither live nor working", () => {
    expect(sessionLive(dead, none)).toBe(false);
    expect(sessionWorking(dead, none)).toBe(false);
  });

  test("a live pid with no tmux session is still live", () => {
    expect(sessionLive({ ...dead, pid: process.pid }, none)).toBe(true);
  });

  test("a tmux session alone does not make an archived session live", () => {
    expect(sessionLive({ ...dead, status: "archived" } as SessionRow, tmux)).toBe(false);
  });
});

describe("sessionNeedsInput", () => {
  test("an open question needs input and isn't working, even mid-turn", () => {
    const asking = { ...session, pid: process.pid, supervisor_turn_started_at: after, awaiting_input_at: after, awaiting_reason: "question" };
    expect(sessionNeedsInput(asking)).toBe(true);
    expect(sessionWorking(asking)).toBe(false);
  });

  test("only the awaiting flag determines whether input is needed", () => {
    expect(sessionNeedsInput({ ...session, awaiting_input_at: after })).toBe(true);
    expect(sessionNeedsInput(session)).toBe(false);
  });
});

describe("sessionUnread", () => {
  test("unread work remains distinct when a prompt is pending", () => {
    const pending = { ...session, awaiting_input_at: after };
    expect(sessionNeedsInput(pending)).toBe(true);
    expect(sessionUnread(pending, [agent("done", after)])).toBe(true);
  });

  test("unread completed work waits while a sibling is pending", () => {
    expect(sessionUnread(session, [agent("done", after), agent("pending")])).toBe(false);
  });

  test("unread completed work waits while a sibling has a live process", () => {
    expect(sessionUnread(session, [
      agent("done", after), agent("running", null, process.pid),
    ])).toBe(false);
  });

  test("an orphaned running sibling does not suppress unread completed work", () => {
    expect(sessionUnread(session, [
      agent("done", after), agent("running", null, 2147483646),
    ])).toBe(true);
  });

  test("terminal agents are unread when one finished after the last visit", () => {
    expect(sessionUnread(session, [agent("done", before), agent("failed", after)])).toBe(true);
  });

  test("terminal agents are not unread when all finished before the last visit", () => {
    expect(sessionUnread(session, [agent("done", before), agent("failed", before)])).toBe(false);
  });

  test("a done agent is unread when the session has never been seen", () => {
    expect(sessionUnread({ ...session, last_seen_at: null }, [agent("done", after)])).toBe(true);
  });

  test("a stopped agent alone is not unread", () => {
    expect(sessionUnread(session, [agent("stopped", after)])).toBe(false);
  });
});

describe("agentDisplayStatus", () => {
  const fix = { ...agent("done"), ...roleFields("pr_fix"), post_fixed_at: "now", fix_outcome: null } as AgentRow;

  test("successful runtime completion stays yellow while post-fix is pending", () => {
    expect(agentDisplayStatus({ ...fix, post_fixed_at: null })).toEqual({ label: "pushing", color: "yellow" });
    expect(agentDisplayStatus({ ...fix, post_fixed_at: null, fix_outcome: "awaiting_signature" })).toEqual({ label: "awaiting signature", color: "yellow" });
  });

  test("maps every persisted post-fix outcome", () => {
    for (const [outcome, label, color] of [
      ["pushed", "done", "green"],
      ["no_changes", "no-op", "gray"],
      ["push_rejected", "rejected", "yellow"],
      ["not_pushed", "unpushed", "yellow"],
      ["failed", "failed", "red"],
      ["stopped", "stopped", "gray"],
    ] as const) {
      expect(agentDisplayStatus({ ...fix, fix_outcome: outcome })).toEqual({ label, color });
    }
  });

  test("legacy fixes and normal agents preserve raw status and liveness colors", () => {
    expect(agentDisplayStatus(fix)).toEqual({ label: "done", color: "green" });
    for (const kind of [null, "pr_fix"] as const) {
      for (const [status, color] of [["pending", "gray"], ["running", "gray"], ["failed", "red"], ["stopped", "gray"]] as const) {
        expect(agentDisplayStatus({ ...fix, ...roleFields(kind), status, post_fixed_at: null })).toEqual({ label: status, color });
      }
      expect(agentDisplayStatus({ ...fix, ...roleFields(kind), status: "running", pid: process.pid })).toEqual({ label: "running", color: "yellow" });
    }
    expect(agentDisplayStatus({ ...fix, ...roleFields(null), post_fixed_at: null })).toEqual({ label: "done", color: "green" });
  });
});
