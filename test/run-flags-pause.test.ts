import { afterEach, expect, test } from "bun:test";
import { createAgent, createSession, deleteSession, getAgent, getDb, getSession, listPendingRunFlags } from "../src/db";
import { approveRunFlag, flagRun, rejectRunFlag } from "../src/session/run-flags";

const sessions: string[] = [];
afterEach(() => {
  for (const id of sessions.splice(0)) {
    getDb().prepare("DELETE FROM run_flags WHERE session_id = ?").run(id);
    deleteSession(id);
  }
});

function setup() {
  const session = createSession({});
  sessions.push(session.id);
  return { session, agent: createAgent({ sessionId: session.id, projectName: "p" }) };
}

test("flagging records a pending flag, changes status and creates an inbox item", () => {
  const { session, agent } = setup();
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Unsafe action", severity: "high" });
  expect(getAgent(agent.id)?.status).toBe("flagged");
  expect(listPendingRunFlags(session.id)).toEqual([flag]);
  expect(getSession(session.id)?.awaiting_reason).toBe("error");
  expect(JSON.parse(getSession(session.id)!.awaiting_detail!).message).toContain(flag.id);
});

test("approval returns the agent to pending and resolves the flag", () => {
  const { session, agent } = setup();
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Review", severity: "low" });
  approveRunFlag(flag.id);
  expect(getAgent(agent.id)?.status).toBe("pending");
  expect(listPendingRunFlags(session.id)).toEqual([]);
  expect(getDb().query("SELECT status, resolved_at FROM run_flags WHERE id = ?").get(flag.id)).toMatchObject({ status: "approved", resolved_at: expect.any(String) });
  expect(getSession(session.id)?.awaiting_input_at).toBeNull();
});

test("rejection fails the agent and resolves the flag", () => {
  const { session, agent } = setup();
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Review", severity: "high" });
  rejectRunFlag(flag.id);
  expect(getAgent(agent.id)).toMatchObject({ status: "failed", error: "Rejected by human flag review" });
  expect(listPendingRunFlags(session.id)).toEqual([]);
  expect(getDb().query("SELECT status, resolved_at FROM run_flags WHERE id = ?").get(flag.id)).toMatchObject({ status: "rejected", resolved_at: expect.any(String) });
});
