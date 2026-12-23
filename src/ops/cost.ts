import type { Model } from "../config/schema";
import { operationalCostSummary, recordOperationalRun, sessionWorkCost, type OperationalCostSummary, type OperationalKind, type OperationalUsage, type SessionWorkCost } from "../db";
import { costFromPricing } from "../runtimes/pricing";
import { pricingFor } from "../runtimes/catalog";
import type { AgentEvent } from "../runtimes/types";

export interface OperationalTrack {
  kind: OperationalKind;
  sessionId?: string | null;
  model: Model;
}

/**
 * Re-yields a headless run's events unchanged and records one `operational_runs`
 * row when the run settles, however it settles. Recording never throws.
 */
export async function* trackOperational(
  events: AsyncIterable<AgentEvent>,
  track: OperationalTrack,
  record: typeof recordOperationalRun = recordOperationalRun,
): AsyncGenerator<AgentEvent> {
  let usage: OperationalUsage | null = null;
  let cost: { usd: number; source: "runtime" | "pricing" | "routed" } | null = null;
  let ok = false;
  let failed = false;
  try {
    for await (const ev of events) {
      if (ev.type === "usage") usage = { input: ev.input, output: ev.output, cacheRead: ev.cacheRead, cacheWrite: ev.cacheWrite };
      else if (ev.type === "cost") cost = { usd: ev.usd, source: ev.source };
      else if (ev.type === "error") failed = true;
      yield ev;
    }
    ok = !failed;
  } finally {
    try {
      const priced = !cost && usage ? costFromPricing(pricingFor(track.model), usage) : null;
      record({
        kind: track.kind,
        sessionId: track.sessionId ?? null,
        model: track.model.key,
        usage,
        usd: cost?.usd ?? priced ?? 0,
        source: cost?.source ?? (priced !== null ? "pricing" : null),
        ok,
      });
    } catch {
      /* best-effort */
    }
  }
}

export interface CostReport { since: string | null; sessionWork: SessionWorkCost; operational: OperationalCostSummary }

/** Session work and operational cost over the last `days` days (all time when omitted). */
export function costReport(days?: number, now = new Date()): CostReport {
  const since = days === undefined ? null : new Date(now.getTime() - days * 86_400_000).toISOString();
  return { since, sessionWork: sessionWorkCost(since ?? undefined), operational: operationalCostSummary(since ?? undefined) };
}
