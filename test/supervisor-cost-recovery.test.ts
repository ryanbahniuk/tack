import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Model, TackConfig } from "../src/config/schema";
import { createSession, getSession, setSessionCost, setSessionResumeRef } from "../src/db";
import { ClaudeRuntime, claudeTranscriptUsage } from "../src/runtimes/claude";
import type { RecoveredUsage } from "../src/runtimes/types";
import { recoverAttachedSessionCost, recoverSupervisorCost, recoverSupervisorCostById } from "../src/supervisor/supervise";

const MODEL = {
  key: "sup",
  provider: "anthropic",
  name: "Sup",
  version: "1",
  runtime: "claude",
  id: "claude-sup",
  pricing: { inputPer1M: 1, outputPer1M: 10, cacheReadPer1M: 0.1, cacheWritePer1M: 2 },
} as unknown as Model;
const config = { models: [MODEL] } as unknown as TackConfig;

const line = (o: object) => JSON.stringify(o);
const usage = (input: number, output: number) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

describe("claudeTranscriptUsage", () => {
  test("counts an assistant message once even when its usage repeats on every content-block line", () => {
    const text = [
      line({ requestId: "r1", message: { id: "m1", usage: usage(100, 5) } }),
      line({ requestId: "r1", message: { id: "m1", usage: usage(100, 7) } }),
      line({ requestId: "r1", message: { id: "m1", usage: usage(100, 9) } }),
    ].join("\n");
    expect(claudeTranscriptUsage(text)).toEqual({ input: 100, output: 9, cacheRead: 0, cacheWrite: 0 });
  });

  test("falls back to requestId when message.id is missing", () => {
    const text = [
      line({ requestId: "r1", message: { usage: usage(10, 1) } }),
      line({ requestId: "r1", message: { usage: usage(10, 2) } }),
    ].join("\n");
    expect(claudeTranscriptUsage(text)).toEqual({ input: 10, output: 2, cacheRead: 0, cacheWrite: 0 });
  });

  test("sums distinct messages and unkeyed lines, skipping junk", () => {
    const text = [
      line({ message: { id: "m1", usage: usage(10, 1) } }),
      line({ message: { id: "m2", usage: usage(20, 2) } }),
      line({ message: { usage: usage(3, 3) } }),
      line({ message: { usage: usage(3, 3) } }),
      "not json",
      line({ type: "user", message: { content: "hi" } }),
      "",
    ].join("\n");
    expect(claudeTranscriptUsage(text)).toEqual({ input: 36, output: 9, cacheRead: 0, cacheWrite: 0 });
  });

  test("returns null when no line carries usage", () => {
    expect(claudeTranscriptUsage(line({ type: "user" }))).toBeNull();
  });
});

describe("claudeTranscriptUsage routed messages", () => {
  const assistant = (id: string, model: string, output: number) =>
    line({ type: "assistant", message: { id, model, usage: usage(10, output) } });

  test("come only from assistant lines, once per message id with the last usage", () => {
    const text = [
      line({ type: "api-request", message: { id: "req", model: "openrouter/auto-code", usage: usage(1, 1) } }),
      line({ type: "attachment", model: "openrouter/auto-code" }),
      assistant("m1", "anthropic/claude-haiku-5.5", 1),
      assistant("m1", "anthropic/claude-haiku-5.5", 7),
      assistant("err", "<synthetic>", 0),
    ].join("\n");
    expect(claudeTranscriptUsage(text)!.routed).toEqual([
      { id: "m1", model: "anthropic/claude-haiku-5.5", usage: { input: 10, output: 7, cacheRead: 0, cacheWrite: 0 } },
    ]);
  });
});

describe("routed supervisor cost recovery", () => {
  const MILLION_IN = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  const served = { ...MODEL, key: "served", gateway: "openrouter", id: "anthropic/served", pricing: { inputPer1M: 3, outputPer1M: 15 } } as Model;
  const recover = (model: Model) => {
    const spy = spyOn(ClaudeRuntime.prototype, "recoverUsage").mockReturnValue({
      ...MILLION_IN,
      routed: [{ id: "m1", model: "anthropic/served", usage: MILLION_IN }],
    });
    const session = createSession({ supervisorModel: "sup" });
    recoverSupervisorCost({ session, model, cwd: "/x", sessionRef: "ref", models: [model, served] });
    spy.mockRestore();
    return getSession(session.id)!;
  };

  test("a gateway supervisor records the served model and its rates", () => {
    expect(recover({ ...MODEL, gateway: "openrouter" })).toMatchObject({ supervisor_routed_model: "anthropic/served", cost: 3 });
  });

  test("a direct supervisor keeps its own rates and records no routed model", () => {
    expect(recover(MODEL)).toMatchObject({ supervisor_routed_model: null, cost: 1 });
  });
});

describe("supervisor cost recovery", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));
  const transcript = (u: RecoveredUsage | null) => {
    const spy = spyOn(ClaudeRuntime.prototype, "recoverUsage").mockReturnValue(u);
    spies.push(spy);
    return spy;
  };
  const MILLION_IN = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };

  test("recovering twice from the same transcript overwrites instead of accumulating", () => {
    const session = createSession({ supervisorModel: "sup" });
    transcript(MILLION_IN);
    recoverSupervisorCost({ session, model: MODEL, cwd: "/x", sessionRef: "ref" });
    recoverSupervisorCost({ session, model: MODEL, cwd: "/x", sessionRef: "ref" });
    expect(getSession(session.id)).toMatchObject({ cost: 1, tokens_input: 1_000_000 });
  });

  test("opus 5.5 recovery is priced at current rates, not Opus 4-era ones", () => {
    const opus = { ...MODEL, id: "claude-opus-5-5", pricing: undefined } as unknown as Model;
    const session = createSession({ supervisorModel: "sup" });
    transcript({ input: 1_000_000, output: 500_000, cacheRead: 10_000_000, cacheWrite: 2_000_000 });
    recoverSupervisorCost({ session, model: opus, cwd: "/x", sessionRef: "ref" });
    expect(getSession(session.id)!.cost).toBeCloseTo(4 + 10 + 2 + 10, 10);
  });

  test("by id: passes the session's resume ref and persists its cost", () => {
    const session = createSession({ supervisorModel: "sup" });
    setSessionResumeRef(session.id, "ref-1");
    const spy = transcript(MILLION_IN);
    recoverSupervisorCostById(session.id, config);
    expect(spy.mock.calls[0]![0]).toMatchObject({ sessionRef: "ref-1" });
    expect(getSession(session.id)!.cost).toBe(1);
  });

  test("a missing transcript leaves the stored cost untouched", () => {
    const session = createSession({ supervisorModel: "sup" });
    setSessionCost(session.id, 2.5);
    transcript(null);
    recoverSupervisorCostById(session.id, config);
    expect(getSession(session.id)!.cost).toBe(2.5);
  });

  test("a session without a supervisor model is a no-op", () => {
    const session = createSession({});
    const spy = transcript(MILLION_IN);
    recoverSupervisorCostById(session.id, config);
    expect(spy).not.toHaveBeenCalled();
    expect(getSession(session.id)!.cost).toBe(0);
  });

  test("prefix N / B / R hand-off recovers the parked source session from TACK_ATTACHED_SESSION", () => {
    const session = createSession({ supervisorModel: "sup" });
    transcript(MILLION_IN);
    recoverAttachedSessionCost(config, { TACK_ATTACHED_SESSION: session.id });
    expect(getSession(session.id)!.cost).toBe(1);
  });

  test("hand-off recovery is silent for unset, unknown, or unresolvable sessions", () => {
    const spy = transcript(MILLION_IN);
    expect(() => recoverAttachedSessionCost(config, {})).not.toThrow();
    expect(() => recoverAttachedSessionCost(config, { TACK_ATTACHED_SESSION: "ses_missing" })).not.toThrow();
    const unknownModel = createSession({ supervisorModel: "gone" });
    expect(() => recoverAttachedSessionCost(config, { TACK_ATTACHED_SESSION: unknownModel.id })).not.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });
});
