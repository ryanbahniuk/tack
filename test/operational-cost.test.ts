import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Model, TackConfig } from "../src/config/schema";
import { migrate, operationalCostSummary, readInsightEvents, recordOperationalRun, sessionWorkCost, upsertOperationalConversation } from "../src/db";
import { aggregateInsights } from "../src/cli/stats";
import { renderCostReport } from "../src/cli/cost";
import { trackOperational } from "../src/ops/cost";
import { recoverOpsCost } from "../src/ops/launch";
import { ClaudeRuntime } from "../src/runtimes/claude";
import type { AgentEvent } from "../src/runtimes/types";

const MODEL = {
  key: "sum", provider: "anthropic", name: "Sum", version: "1", runtime: "claude", id: "claude-sum",
  pricing: { inputPer1M: 1, outputPer1M: 10, cacheReadPer1M: 0, cacheWritePer1M: 0 },
} as unknown as Model;
const UNPRICED = { ...MODEL, key: "free", id: "no-such-model", pricing: undefined } as unknown as Model;

function memoryDb(): Database {
  const db = new Database(":memory:");
  migrate(db);
  return db;
}
async function* stream(events: AgentEvent[], fail?: Error): AsyncGenerator<AgentEvent> {
  for (const ev of events) yield ev;
  if (fail) throw fail;
}
type Recorded = Parameters<typeof recordOperationalRun>[0];
async function drain(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  for await (const ev of events) seen.push(ev);
  return seen;
}

describe("operational_runs migration", () => {
  test("creates the table with defaults, a created_at index and a partial unique (kind, ref) index", () => {
    const db = memoryDb();
    const cols = db.query("PRAGMA table_info(operational_runs)").all() as Array<{ name: string; dflt_value: string | null }>;
    expect(cols.map(c => c.name)).toEqual(["id", "kind", "session_id", "ref", "model", "cost", "cost_source", "tokens_input", "tokens_output", "cache_read", "cache_write", "ok", "created_at", "updated_at"]);
    const indexes = (db.query("PRAGMA index_list(operational_runs)").all() as Array<{ name: string; unique: number; partial: number }>);
    expect(indexes.find(i => i.name === "operational_runs_created")).toMatchObject({ unique: 0 });
    expect(indexes.find(i => i.name === "operational_runs_ref")).toMatchObject({ unique: 1, partial: 1 });
    db.exec("DELETE FROM _migrations WHERE version >= 30");
    migrate(db);
    db.close();
  });
  test("headless runs without a ref never collide on the unique index", () => {
    const db = memoryDb();
    for (let i = 0; i < 3; i++) recordOperationalRun({ kind: "title", model: "m", usd: 0.01, ok: true }, db);
    expect(operationalCostSummary(undefined, db).runs).toBe(3);
    db.close();
  });
});

describe("trackOperational", () => {
  test("re-yields every event unchanged and in order", async () => {
    const events: AgentEvent[] = [
      { type: "session", ref: "r" }, { type: "text", text: "hi" },
      { type: "usage", input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
      { type: "cost", usd: 0.5, source: "runtime" }, { type: "done", ok: true, summary: "s" },
    ];
    const seen = await drain(trackOperational(stream(events), { kind: "title", model: MODEL }, () => ""));
    expect(seen).toEqual(events);
  });
  test("records the latest cumulative usage and cost rather than summing them", async () => {
    const rows: Recorded[] = [];
    await drain(trackOperational(stream([
      { type: "usage", input: 10, output: 1, cacheRead: 0, cacheWrite: 0 },
      { type: "cost", usd: 0.1, source: "runtime" },
      { type: "usage", input: 30, output: 3, cacheRead: 5, cacheWrite: 1 },
      { type: "cost", usd: 0.3, source: "runtime" },
      { type: "done", ok: true },
    ]), { kind: "inbox_summary", sessionId: "ses_x", model: MODEL }, r => { rows.push(r); return ""; }));
    expect(rows).toEqual([{ kind: "inbox_summary", sessionId: "ses_x", model: "sum", usage: { input: 30, output: 3, cacheRead: 5, cacheWrite: 1 }, usd: 0.3, source: "runtime", ok: true }]);
  });
  test("falls back to model pricing × usage when the runtime reports no cost", async () => {
    const rows: Recorded[] = [];
    await drain(trackOperational(stream([{ type: "usage", input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 }]), { kind: "project_summary", model: MODEL }, r => { rows.push(r); return ""; }));
    expect(rows[0]).toMatchObject({ usd: 2, source: "pricing", sessionId: null, ok: true });
  });
  test("records zero with no source when neither cost nor pricing is known", async () => {
    const rows: Recorded[] = [];
    await drain(trackOperational(stream([{ type: "usage", input: 5, output: 5, cacheRead: 0, cacheWrite: 0 }]), { kind: "readme", model: UNPRICED }, r => { rows.push(r); return ""; }));
    expect(rows[0]).toMatchObject({ usd: 0, source: null });
  });
  test("an error event records ok=0 even when the stream ends normally", async () => {
    const rows: Recorded[] = [];
    await drain(trackOperational(stream([{ type: "cost", usd: 0.2, source: "runtime" }, { type: "error", message: "boom" }]), { kind: "jira_check", model: MODEL }, r => { rows.push(r); return ""; }));
    expect(rows[0]).toMatchObject({ ok: false, usd: 0.2 });
  });
  test("a throwing stream records ok=0 and the error still reaches the caller", async () => {
    const rows: Recorded[] = [];
    await expect(drain(trackOperational(stream([{ type: "cost", usd: 0.4, source: "runtime" }], new Error("crashed")), { kind: "publish", model: MODEL }, r => { rows.push(r); return ""; }))).rejects.toThrow("crashed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ok: false, usd: 0.4 });
  });
  test("a caller that stops iterating early (e.g. throwing on an error event) records once with ok=0", async () => {
    const rows: Recorded[] = [];
    const run = async () => {
      for await (const ev of trackOperational(stream([{ type: "error", message: "bad" }, { type: "text", text: "never" }]), { kind: "title", model: MODEL }, r => { rows.push(r); return ""; })) {
        if (ev.type === "error") throw new Error(ev.message);
      }
    };
    await expect(run()).rejects.toThrow("bad");
    expect(rows).toEqual([expect.objectContaining({ ok: false })]);
  });
  test("a database failure while recording never fails or alters the run", async () => {
    const events: AgentEvent[] = [{ type: "text", text: "title" }, { type: "done", ok: true }];
    const seen = await drain(trackOperational(stream(events), { kind: "title", model: MODEL }, () => { throw new Error("database is locked"); }));
    expect(seen).toEqual(events);
  });
});

describe("operational repositories", () => {
  test("upsertOperationalConversation overwrites one row per (kind, ref) and keeps created_at", () => {
    const db = memoryDb();
    upsertOperationalConversation("ops", "conv-1", "sum", { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }, 0.1, "pricing", db);
    const first = db.query("SELECT created_at FROM operational_runs").get() as { created_at: string };
    db.exec("UPDATE operational_runs SET created_at = '2020-01-01T00:00:00.000Z'");
    upsertOperationalConversation("ops", "conv-1", "sum", { input: 50, output: 5, cacheRead: 2, cacheWrite: 1 }, 0.7, "pricing", db);
    const rows = db.query("SELECT * FROM operational_runs").all() as Array<Record<string, unknown>>;
    expect(first.created_at).toBeTruthy();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "ops", ref: "conv-1", cost: 0.7, tokens_input: 50, tokens_output: 5, cache_read: 2, cache_write: 1, created_at: "2020-01-01T00:00:00.000Z" });
    upsertOperationalConversation("ops", "conv-2", "sum", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, 0.05, "pricing", db);
    expect(operationalCostSummary(undefined, db)).toMatchObject({ runs: 2, total: 0.75 });
    db.close();
  });
  test("operationalCostSummary totals by kind and filters by created_at", () => {
    const db = memoryDb();
    recordOperationalRun({ kind: "title", model: "m", usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, usd: 0.01, source: "runtime", ok: true }, db);
    recordOperationalRun({ kind: "title", model: "m", usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 }, usd: 0.02, source: "runtime", ok: false }, db);
    recordOperationalRun({ kind: "readme", model: "m", usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }, usd: 0.5, source: "pricing", ok: true }, db);
    db.exec("UPDATE operational_runs SET created_at = '2020-01-01T00:00:00.000Z' WHERE kind = 'readme'");
    const all = operationalCostSummary(undefined, db);
    expect(all.runs).toBe(3);
    expect(all.tokens).toBe(1165);
    expect(all.total).toBeCloseTo(0.53);
    expect(all.byKind).toEqual([{ kind: "projection", runs: 1, tokens: 1000, cost: 0.5 }, { kind: "title", runs: 2, tokens: 165, cost: expect.closeTo(0.03) }]);
    expect(operationalCostSummary("2025-01-01T00:00:00.000Z", db).byKind.map(k => k.kind)).toEqual(["title"]);
    db.close();
  });
  test("sessionWorkCost sums supervisor and agent cost and never includes operational runs", () => {
    const db = memoryDb();
    db.query("INSERT INTO sessions (id,status,cost,created_at,updated_at) VALUES ('s','active',2,?,?)").run("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    db.query("INSERT INTO agents (id,session_id,project_name,status,cost,created_at,updated_at) VALUES ('a','s','p','done',3,?,?)").run("2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z");
    recordOperationalRun({ kind: "title", usd: 9, ok: true }, db);
    expect(sessionWorkCost(undefined, db)).toEqual({ total: 5, supervisor: 2, agents: 3, connectors: 0 });
    expect(sessionWorkCost("2026-01-02T00:00:00.000Z", db)).toEqual({ total: 3, supervisor: 0, agents: 3, connectors: 0 });
    db.close();
  });
});

describe("opsCost insights", () => {
  test("readInsightEvents surfaces operational cost as opsCost, counted apart from heatmap, models and repos", () => {
    const db = memoryDb();
    const now = new Date(2026, 10, 14, 12);
    const at = new Date(2026, 10, 14, 10).toISOString();
    db.query("INSERT INTO sessions (id,status,cost,supervisor_model,created_at,updated_at) VALUES ('s','active',1,'sup',?,?)").run(at, at);
    recordOperationalRun({ kind: "title", model: "sum", usd: 0.25, ok: true }, db);
    recordOperationalRun({ kind: "readme", model: "sum", usd: 0, ok: true }, db);
    db.query("UPDATE operational_runs SET created_at = ?").run(at);
    const events = readInsightEvents(db);
    expect(events.filter(e => e.metric === "opsCost")).toEqual([{ at, repo: null, model: null, metric: "opsCost", value: 0.25 }]);
    const stats = aggregateInsights(events, "7d", now);
    expect(stats.totals.opsCost).toBe(0.25);
    expect(stats.totals.cost).toBe(1);
    expect(stats.deltas.opsCost).toBe(0.25);
    expect(stats.series.at(-1)).toMatchObject({ opsCost: 0.25, cost: 1 });
    expect(stats.daily.at(-1)?.count).toBe(1);
    expect(stats.models).toEqual([{ model: "sup", sessions: 1, agents: 0, tokens: 0, cost: 1 }]);
    expect(stats.repos).toEqual([]);
    db.close();
  });
});

describe("tack cost output", () => {
  const report = {
    since: null,
    sessionWork: { total: 5.5, supervisor: 2, agents: 3.5, connectors: 0 },
    operational: { total: 0.62, tokens: 3300, runs: 4, byKind: [{ kind: "readme", runs: 1, tokens: 3000, cost: 0.5 }, { kind: "inbox_summary", runs: 3, tokens: 300, cost: 0.12 }] },
  };
  const plain = (lines: string[]) => lines.map(l => l.replace(/\x1b\[[0-9;]*m/g, ""));
  test("prints session work, the operational total and an aligned per-kind table", () => {
    const lines = plain(renderCostReport(report));
    expect(lines[0]).toBe("Cost · all time");
    expect(lines[1]).toContain("$5.5000");
    expect(lines[1]).toContain("supervisor $2.0000 + agents $3.5000");
    expect(lines[2]).toContain("Operational   $0.6200");
    expect(lines.slice(4)).toEqual([
      "Kind           Runs  Tokens     Cost",
      "readme            1    3000  $0.5000",
      "inbox_summary     3     300  $0.1200",
    ]);
  });
  test("names the day window and says when nothing operational was recorded", () => {
    const lines = plain(renderCostReport({ ...report, operational: { total: 0, tokens: 0, runs: 0, byKind: [] } }, 7));
    expect(lines[0]).toBe("Cost · last 7 days");
    expect(lines.at(-1)).toBe("No operational runs recorded.");
  });
});

describe("ops conversation cost recovery", () => {
  const config = { models: [MODEL] } as unknown as TackConfig;
  test("prices recovered transcript usage and upserts it under the resume ref", () => {
    const recover = spyOn(ClaudeRuntime.prototype, "recoverUsage").mockReturnValue({ input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 });
    const calls: unknown[][] = [];
    try {
      recoverOpsCost(config, { model: "sum", resumeRef: "conv-ref" }, "/ops", (...args) => { calls.push(args); });
      expect(recover).toHaveBeenCalledWith({ sessionRef: "conv-ref", cwd: "/ops" });
      expect(calls).toEqual([["ops", "conv-ref", "sum", { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, 1, "pricing"]]);
    } finally { recover.mockRestore(); }
  });
  test("a conversation without a resume ref is keyed on its persisted cost ref", () => {
    const recover = spyOn(ClaudeRuntime.prototype, "recoverUsage").mockReturnValue({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
    const refs: string[] = [];
    try {
      recoverOpsCost(config, { model: "sum", costRef: "generated" }, "/ops", (_k, ref) => { refs.push(ref); });
      recoverOpsCost(config, { model: "sum" }, "/ops", (_k, ref) => { refs.push(ref); });
      expect(refs).toEqual(["generated"]);
    } finally { recover.mockRestore(); }
  });
  test("never throws: unknown models, missing transcripts and DB failures are silent", () => {
    const recover = spyOn(ClaudeRuntime.prototype, "recoverUsage").mockReturnValue(null);
    try {
      expect(() => recoverOpsCost(config, { model: "gone", resumeRef: "r" }, "/ops", () => { throw new Error("no"); })).not.toThrow();
      expect(() => recoverOpsCost(config, { model: "sum", resumeRef: "r" }, "/ops", () => { throw new Error("no"); })).not.toThrow();
      recover.mockReturnValue({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
      expect(() => recoverOpsCost(config, { model: "sum", resumeRef: "r" }, "/ops", () => { throw new Error("locked"); })).not.toThrow();
      expect(() => recoverOpsCost(config, undefined)).not.toThrow();
    } finally { recover.mockRestore(); }
  });
});
