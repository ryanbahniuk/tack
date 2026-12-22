import { afterEach, expect, test, mock } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { approveSessionPlan, createSession, deleteSession, getSession, setSessionAwaitingInput, setSessionPlanFeedback } from "../src/db";
import { planApprovalForm, requestPlanApproval } from "../src/mcp/supervisor-server";
import { answeredQuestionHookArgs, awaitPlanHookArgs, awaitQuestionHookArgs } from "../src/supervisor/supervise";

const sessions: string[] = [];
afterEach(() => {
  for (const id of sessions.splice(0)) deleteSession(id);
});
function fixture() {
  const session = createSession({});
  sessions.push(session.id);
  setSessionAwaitingInput(session.id, "plan");
  return session.id;
}
function client(...results: unknown[]) {
  const queue = [...results];
  const elicitInput = mock(async () => {
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  return {
    elicitInput,
    getClientCapabilities: () => ({ elicitation: {} }),
  } as unknown as Pick<McpServer["server"], "getClientCapabilities" | "elicitInput">;
}
function incapableClient() {
  return {
    elicitInput: mock(async () => null),
    getClientCapabilities: () => ({}),
  } as unknown as Pick<McpServer["server"], "getClientCapabilities" | "elicitInput">;
}
const PROMPT = "Review the plan above. Accept to approve it, or Decline to say what to change.";
const TIMEOUT = { timeout: 24 * 60 * 60 * 1000, signal: expect.any(AbortSignal) };

test("plan approval form is only a prompt pointing at the plan in chat, with no fields", () => {
  expect(planApprovalForm()).toEqual({ message: PROMPT, requestedSchema: { type: "object", properties: {} } });
});

test("accept with no content approves", async () => {
  const id = fixture();
  const c = client({ action: "accept" });
  expect(await requestPlanApproval(c, id, "Build it")).toEqual({ approved: true, note: expect.any(String) });
  expect(c.elicitInput).toHaveBeenCalledTimes(1);
  expect(getSession(id)?.plan_approved_at).toBeTruthy();
});

test("accept on the decision form approves without a second form", async () => {
  const id = fixture();
  const c = client({ action: "accept", content: { feedback: "ignored" } });
  expect(await requestPlanApproval(c, id, "Build it")).toEqual({ approved: true, note: expect.any(String) });
  expect(c.elicitInput).toHaveBeenCalledTimes(1);
  expect(c.elicitInput).toHaveBeenCalledWith({ message: PROMPT, requestedSchema: { type: "object", properties: {} } }, TIMEOUT);
  expect(getSession(id)?.plan_approved_at).toBeTruthy();
  expect(getSession(id)?.awaiting_input_at).toBeNull();
});

test("decline returns to chat without a second form", async () => {
  const id = fixture();
  const c = client({ action: "decline" });
  const result = await requestPlanApproval(c, id, "Plan");
  expect(result).toMatchObject({ approved: false, action: "decline" });
  expect(result).not.toHaveProperty("keepPlanning");
  const { note } = result as { note: string };
  expect(note).toContain("Ask them in chat");
  expect(note).toContain("Do NOT say they left no feedback");
  expect(c.elicitInput).toHaveBeenCalledTimes(1);
  expect(getSession(id)?.plan_approved_at).toBeNull();
  expect(getSession(id)?.awaiting_input_at).toBeNull();
});

test("dashboard feedback written as the human declines keeps planning with it", async () => {
  const id = fixture();
  const c = client();
  c.elicitInput = mock(async () => {
    setSessionPlanFeedback(id, "revise it");
    return { action: "decline" as const };
  });
  expect(await requestPlanApproval(c, id, "Plan")).toMatchObject({ approved: false, keepPlanning: true, feedback: "revise it" });
  expect(getSession(id)?.plan_feedback).toBeNull();
  expect(c.elicitInput).toHaveBeenCalledTimes(1);
});

test("cancel on the decision form asks in chat", async () => {
  const id = fixture();
  const c = client({ action: "cancel" });
  const result = await requestPlanApproval(c, id, "Plan");
  expect(result).toMatchObject({ approved: false, action: "cancel" });
  expect(result).not.toHaveProperty("keepPlanning");
  const { note } = result as { note: string };
  expect(note).toContain("dismissed the approval form without deciding");
  expect(note).toContain("Ask them in chat whether they want changes");
  expect(note).toContain("Do NOT say they left no feedback");
  expect(c.elicitInput).toHaveBeenCalledTimes(1);
  expect(getSession(id)?.plan_approved_at).toBeNull();
  expect(getSession(id)?.awaiting_input_at).toBeNull();
});

test("missing capability and elicitation errors preserve the awaiting marker", async () => {
  for (const c of [incapableClient(), client(new Error("unavailable"))]) {
    const id = fixture();
    const result = await requestPlanApproval(c, id, "Plan");
    expect(result).toMatchObject({ approved: false, note: expect.stringContaining(`tack session approve ${id}`) });
    expect(getSession(id)?.plan_approved_at).toBeNull();
    expect(getSession(id)?.awaiting_input_at).toBeTruthy();
  }
});

test("already approved skips elicitation", async () => {
  const id = fixture();
  approveSessionPlan(id);
  setSessionAwaitingInput(id, "plan");
  const c = client();
  expect(await requestPlanApproval(c, id, "Plan")).toMatchObject({ approved: true });
  expect(c.elicitInput).not.toHaveBeenCalled();
  expect(getSession(id)?.awaiting_input_at).toBeNull();
});

for (const outcome of ["cancel", "decline", "error"] as const) {
  test(`out-of-band approval during the decision form wins over ${outcome}`, async () => {
    const id = fixture();
    const c = client();
    c.elicitInput = mock(async () => {
      approveSessionPlan(id);
      if (outcome === "error") throw new Error("unavailable");
      return { action: outcome };
    });
    expect(await requestPlanApproval(c, id, "Plan")).toMatchObject({ approved: true });
    expect(c.elicitInput).toHaveBeenCalledTimes(1);
    expect(getSession(id)?.awaiting_input_at).toBeNull();
  });
}

test("supervisor plan hook has no reason argument", () => {
  expect(awaitPlanHookArgs("ses_x")).toEqual(["__await-plan", "ses_x"]);
});

test("supervisor question hooks set and clear only the question reason", () => {
  expect(awaitQuestionHookArgs("ses_x")).toEqual(["__await-input", "ses_x", "question"]);
  expect(answeredQuestionHookArgs("ses_x")).toEqual(["__await-input", "ses_x", "question", "--clear"]);
});

for (const decision of ["approval", "feedback"] as const) {
  test(`out-of-band ${decision} aborts the pending elicitation`, async () => {
    const id = fixture();
    let signal: AbortSignal | undefined;
    const c = {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: (_params: unknown, options: { signal: AbortSignal }) => {
        signal = options.signal;
        return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted"))));
      },
    } as unknown as Pick<McpServer["server"], "getClientCapabilities" | "elicitInput">;
    const pending = requestPlanApproval(c, id, "Plan");
    if (decision === "approval") approveSessionPlan(id);
    else setSessionPlanFeedback(id, "change scope");
    const result = await pending;
    expect(signal?.aborted).toBe(true);
    if (decision === "approval") expect(result).toMatchObject({ approved: true });
    else {
      expect(result).toMatchObject({ approved: false, keepPlanning: true, feedback: "change scope" });
      expect(getSession(id)?.plan_feedback).toBeNull();
    }
  });
}
