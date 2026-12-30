import type { Model, Pricing } from "../config/schema";
import { billingSource, type BillingSource } from "./catalog";

/**
 * Pricing sync from models.dev — so codex models don't need a hand-maintained USD
 * table that silently goes stale (SPEC §5 requires codex models to carry pricing to
 * yield a cost). models.dev publishes a single machine-readable JSON catalog keyed
 * by provider → model, each with a `cost` object in USD per MILLION tokens — exactly
 * Tack's `Pricing` shape. This is the ONLY network call Tack makes, it's read-only
 * (a public GET, no credentials, nothing of the user's sent), and it only fires when
 * the user runs `tack models sync`. Pricing otherwise stays vendored/offline
 * in the catalog.
 */

export const MODELS_DEV_URL = "https://models.dev/api.json";
export const MODELS_DEV_TIMEOUT_MS = 15_000;

/** The subset of a models.dev model entry we read. */
interface ModelsDevEntry {
  id?: string;
  cost?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
  };
}
type ModelsDevApi = Record<string, { models?: Record<string, ModelsDevEntry> }>;

/** Rounds to 6 decimals, dropping floating-point noise (e.g. 0.12500000000000003 →
 * 0.125) so a clean literal lands in the user's config. */
function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Maps a models.dev `cost` block (USD per 1M tokens) to Tack's `Pricing`, or null
 * when it carries no usable rate. */
function toPricing(cost: ModelsDevEntry["cost"]): Pricing | null {
  if (!cost) return null;
  const pricing: Pricing = {};
  if (typeof cost.input === "number") pricing.inputPer1M = round(cost.input);
  if (typeof cost.output === "number") pricing.outputPer1M = round(cost.output);
  if (typeof cost.cache_read === "number") pricing.cacheReadPer1M = round(cost.cache_read);
  if (typeof cost.cache_write === "number") pricing.cacheWritePer1M = round(cost.cache_write);
  return Object.keys(pricing).length ? pricing : null;
}

/** Normalizes a model id for matching: lowercased, and the bare name after any
 * `provider/` prefix (models.dev ids look like `openai/gpt-5-codex`). */
export function idKeys(id: string): string[] {
  const lower = id.toLowerCase();
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  return [...new Set([lower, bare, bare.replace(/\./g, "-")])];
}

/** The models.dev provider that publishes a billing source's prices. Grok Build isn't on models.dev. */
export const MODELS_DEV_PROVIDER: Partial<Record<BillingSource, string>> = { claude: "anthropic", codex: "openai", openrouter: "openrouter" };

/** models.dev prices by provider, then by normalized model id. */
export type PricingCatalog = Map<string, Map<string, Pricing>>;

/**
 * Fetches the models.dev catalog and returns, per provider, a map from model id (both
 * the full `provider/id` and the bare id, lowercased) to `Pricing`. Throws on a
 * network or parse failure so the caller can report it rather than silently no-op.
 */
export async function fetchPricingCatalog(url = MODELS_DEV_URL, { timeoutMs = MODELS_DEV_TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<PricingCatalog> {
  let data: ModelsDevApi;
  try {
    const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`models.dev returned HTTP ${res.status}`);
    data = (await res.json()) as ModelsDevApi;
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new Error(`models.dev did not respond within ${Math.round(timeoutMs / 1000)}s — check that https://models.dev is reachable from this machine`);
    }
    throw err;
  }

  const catalog: PricingCatalog = new Map();
  for (const [providerName, provider] of Object.entries(data)) {
    const models = provider?.models;
    if (!models) continue;
    const byId = new Map<string, Pricing>();
    for (const [key, entry] of Object.entries(models)) {
      const pricing = toPricing(entry?.cost);
      if (!pricing) continue;
      for (const k of idKeys(key)) byId.set(k, pricing);
      if (typeof entry.id === "string") for (const k of idKeys(entry.id)) byId.set(k, pricing);
    }
    catalog.set(providerName, byId);
  }
  return catalog;
}

/** The pricing a fetched catalog has for a model, matched by its CLI `id` within its billing source's provider only. */
export function pricingForModel(model: Model, catalog: PricingCatalog): Pricing | undefined {
  const provider = MODELS_DEV_PROVIDER[billingSource(model)];
  const byId = provider ? catalog.get(provider) : undefined;
  if (!byId) return undefined;
  for (const k of idKeys(model.id)) {
    const p = byId.get(k);
    if (p) return p;
  }
  return undefined;
}
