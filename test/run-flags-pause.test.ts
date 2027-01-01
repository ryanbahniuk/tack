import { afterEach, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readArtifact } from "../src/artifacts/store";
import { inboxItems, inboxKey } from "../src/cli/inbox";
import { createAgent, createSession, deleteSession, getAgent, getDb, getSession, getRunFlag, listPendingRunFlags, listPendingRunFlagsBySession, setAgentResumeRef, setAgentStatus, setAgentWorktree, setSessionAwaitingInput } from "../src/db";
import { recordSessionEvent } from "../src/session/events";
import { approveRunFlag, delegateRunFlag, dismissRunFlag, FLAG_APPROVED_INSTRUCTION, flagRun, rejectRunFlag } from "../src/session/run-flags";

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
  const agent = createAgent({ sessionId: session.id, projectName: "p", persona: "builder", model: "opus", runtime: "claude" });
  setAgentStatus(agent.id, "running");
  return { session, agent };
}

function inboxFor(sessionId: string) {
  return inboxItems([{ session: getSession(sessionId)!, agents: [], flags: listPendingRunFlagsBySession([sessionId]).get(sessionId) ?? [] }]);
}

test("flagging stops the run, records a pending flag with a transcript excerpt, and leaves the session's awaiting slot alone", () => {
  const { session, agent } = setup();
  recordSessionEvent({ sessionId: session.id, source: "agent", agentId: agent.id, type: "tool_call", summary: "Bash: cat ~/.netrc" });
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Unsafe action", severity: "high" });
  expect(getAgent(agent.id)?.status).toBe("flagged");
  expect(listPendingRunFlags(session.id)).toEqual([flag]);
  expect(readArtifact(flag.excerpt_ref)).toContain("Bash: cat ~/.netrc");
  expect(getSession(session.id)?.awaiting_input_at).toBeNull();
});

test("a flag is its own inbox item and still shows while the session awaits plan approval", () => {
  const { session, agent } = setup();
  setSessionAwaitingInput(session.id, "plan", { kind: "plan", summary: "The plan" });
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Reads credentials", severity: "high" });
  const items = inboxFor(session.id);
  expect(items.map(item => item.session.awaiting_reason).sort()).toEqual(["flag", "plan"]);
  const flagged = items.find(item => item.flag)!;
  expect(inboxKey(flagged)).toBe(`flag:${flag.id}`);
  expect(JSON.parse(flagged.session.awaiting_detail!)).toMatchObject({ kind: "flag", flagId: flag.id, agentId: agent.id });
  expect(JSON.parse(flagged.session.awaiting_detail!).message).toContain("Reads credentials");
});

test("approving resumes the same conversation through the continuation path with the approval instruction", () => {
  const { session, agent } = setup();
  const worktree = mkdtempSync(join(tmpdir(), "flag-approve-"));
  setAgentWorktree(agent.id, worktree, "tack/branch");
  setAgentResumeRef(agent.id, "conversation-1");
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Review", severity: "low" });
  const spawn = mock(() => 1234);
  expect(approveRunFlag(flag.id, { spawn })).toEqual({ agentId: agent.id, outcome: "continued" });
  expect(spawn).toHaveBeenCalledWith(session.id, agent.id);
  const row = getAgent(agent.id)!;
  expect(row).toMatchObject({ status: "pending", resume_ref: "conversation-1", continuation_started_at: null });
  expect(readArtifact(row.continuation_prompt_ref)).toBe(FLAG_APPROVED_INSTRUCTION);
  expect(listPendingRunFlags(session.id)).toEqual([]);
  expect(getDb().query("SELECT status, resolved_at FROM run_flags WHERE id = ?").get(flag.id)).toMatchObject({ status: "approved", resolved_at: expect.any(String) });
  expect(inboxFor(session.id)).toEqual([]);
});

test("approving a run that never started a conversation restarts it", () => {
  const { session, agent } = setup();
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Review", severity: "low" });
  const spawn = mock(() => 1234);
  expect(approveRunFlag(flag.id, { spawn }).outcome).toBe("restarted");
  expect(spawn).toHaveBeenCalledWith(session.id, agent.id, { resume: true });
  expect(getAgent(agent.id)?.status).toBe("pending");
});

test("stopping a flag fails the run and resolves the flag", () => {
  const { session, agent } = setup();
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Review", severity: "high" });
  rejectRunFlag(flag.id);
  expect(getAgent(agent.id)).toMatchObject({ status: "failed", error: "Rejected by human flag review" });
  expect(listPendingRunFlags(session.id)).toEqual([]);
  expect(getDb().query("SELECT status, resolved_at FROM run_flags WHERE id = ?").get(flag.id)).toMatchObject({ status: "rejected", resolved_at: expect.any(String) });
});

test("a supervisor flag stops nothing and can only be dismissed", () => {
  const { session, agent } = setup();
  const flag = flagRun({ sessionId: session.id, agentId: "supervisor", reason: "Plan ignores the contract", severity: "medium" });
  expect(getAgent(agent.id)?.status).toBe("running");
  expect(() => approveRunFlag(flag.id, { spawn: mock(() => 1) })).toThrow("can only be dismissed");
  expect(() => rejectRunFlag(flag.id)).toThrow("can only be dismissed");
  expect(JSON.parse(inboxFor(session.id)[0]!.session.awaiting_detail!).message).toContain("Monitor flagged the supervisor");
  dismissRunFlag(flag.id);
  expect(getDb().query("SELECT status FROM run_flags WHERE id = ?").get(flag.id)).toEqual({ status: "dismissed" });
});

function fakeTmux(statuses: number[]) {
  const calls: string[][] = [];
  const spawn = ((_command: string, args: string[]) => { calls.push(args); return { status: statuses.shift() ?? 0 }; }) as typeof spawnSync;
  return { spawn, calls };
}

test("delegating sends a single-line note and leaves the agent flagged", () => {
  const { session, agent } = setup();
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Unsafe\naction", severity: "high" });
  const tmux = fakeTmux([0, 0, 0]);
  expect(delegateRunFlag(flag.id, "Fix\nthis", tmux)).toEqual({ agentId: agent.id });
  expect(tmux.calls).toHaveLength(3);
  expect(tmux.calls[1]!.join(" ")).toContain(`agent ${agent.id} (high): Unsafe action`);
  expect(tmux.calls[1]!.join(" ")).toContain("Human note: Fix this");
  expect(tmux.calls[2]).toContain("Enter");
  expect(getRunFlag(flag.id)?.status).toBe("delegated");
  expect(getAgent(agent.id)?.status).toBe("flagged");
});

test("delegation requires a live supervisor that is not awaiting input", () => {
  const { session, agent } = setup();
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Review", severity: "high" });
  expect(() => delegateRunFlag(flag.id, undefined, fakeTmux([1]))).toThrow("supervisor is not live · o to open");
  setSessionAwaitingInput(session.id, "plan", { kind: "plan", summary: "Plan" });
  expect(() => delegateRunFlag(flag.id, undefined, fakeTmux([0]))).toThrow("supervisor is waiting on you; answer it first");
  expect(getRunFlag(flag.id)?.status).toBe("pending");
});

test("a supervisor flag can be delegated", () => {
  const { session } = setup();
  const flag = flagRun({ sessionId: session.id, agentId: "supervisor", reason: "Wrong course", severity: "medium" });
  const tmux = fakeTmux([0, 0, 0]);
  delegateRunFlag(flag.id, "Please fix", tmux);
  expect(tmux.calls[1]!.join(" ")).toContain("monitor flagged your own actions (medium): Wrong course");
  expect(tmux.calls[1]!.join(" ")).toContain("Human note: Please fix");
  expect(getRunFlag(flag.id)?.status).toBe("delegated");
});

test.each([[0, 1], [0, 0, 1]])("a failed send leaves the flag pending: %s", (...statuses) => {
  const { session, agent } = setup();
  const flag = flagRun({ sessionId: session.id, agentId: agent.id, reason: "Review", severity: "high" });
  expect(() => delegateRunFlag(flag.id, undefined, fakeTmux(statuses))).toThrow("could not send to supervisor");
  expect(getRunFlag(flag.id)?.status).toBe("pending");
});
