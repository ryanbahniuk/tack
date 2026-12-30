import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Model, Pricing } from "../config/schema";
import { TACK_HOME } from "../paths";
import { billingSource, MODEL_CATALOG, type BillingSource } from "./catalog";
import { fetchPricingCatalog, idKeys, MODELS_DEV_PROVIDER, MODELS_DEV_URL, type PricingCatalog } from "./pricing-sync";
import { costFromPricing, type TokenUsage } from "./pricing";

export const ROUTED_PRICING_CACHE = join(TACK_HOME, "models-dev-pricing.json");
type ProviderPricing = Record<string, Record<string, Pricing>>;
let cached: ProviderPricing | undefined;
let cachePath = ROUTED_PRICING_CACHE;
export function setRoutedPricingCachePath(path = ROUTED_PRICING_CACHE): void { cachePath = path; resetRoutedPricingCache(); }
export async function fetchAndCachePricing(path = ROUTED_PRICING_CACHE): Promise<PricingCatalog> {
  const catalog = await fetchPricingCatalog();
  writeRoutedPricingCache(catalog, path);
  return catalog;
}
export function resetRoutedPricingCache(): void { cached = undefined; }
export function writeRoutedPricingCache(catalog: PricingCatalog, path = ROUTED_PRICING_CACHE): void {
  mkdirSync(dirname(path), { recursive: true });
  const pricing = Object.fromEntries([...catalog].map(([provider, byId]) => [provider, Object.fromEntries(byId)]));
  writeFileSync(path, JSON.stringify({ fetchedAt: new Date().toISOString(), url: MODELS_DEV_URL, format: 2, pricing }));
  resetRoutedPricingCache();
}
const validPricing = (p: unknown): p is Pricing => {
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  const values = Object.values(p);
  return values.length > 0 && values.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0);
};
function cache(): ProviderPricing {
  if (cached) return cached;
  try {
    const data = JSON.parse(readFileSync(cachePath, "utf8"));
    // The old flat format (id → pricing) has no provider level, so it can't be scoped; it reads as empty.
    if (data.format !== 2 || !data.pricing || typeof data.pricing !== "object" || Array.isArray(data.pricing)) throw new Error("invalid cache");
    cached = Object.fromEntries(Object.entries(data.pricing as Record<string, unknown>)
      .filter(([, byId]) => byId && typeof byId === "object" && !Array.isArray(byId))
      .map(([provider, byId]) => [provider, Object.fromEntries(Object.entries(byId as Record<string, unknown>).filter(([, p]) => validPricing(p))) as Record<string, Pricing>]));
  } catch { cached = {}; }
  return cached!;
}
function match(id: string, models: Model[]): Pricing | undefined {
  const priced = models.filter(m => m.pricing);
  const exact = priced.find(m => m.id.toLowerCase() === id.toLowerCase());
  if (exact) return exact.pricing;
  const key = idKeys(id).at(-1);
  return priced.find(m => idKeys(m.id).at(-1) === key)?.pricing;
}
export function routedPricing(id: string, models: Model[], source: BillingSource): Pricing | undefined {
  const configured = match(id, models.filter(m => billingSource(m) === source));
  if (configured) return configured;
  const builtIn = match(id, Object.values(MODEL_CATALOG).flat().filter(m => billingSource(m) === source));
  if (builtIn) return builtIn;
  const provider = MODELS_DEV_PROVIDER[source];
  const entries = provider ? cache()[provider] : undefined;
  if (!entries) return undefined;
  const exact = entries[id.toLowerCase()];
  if (exact) return exact;
  const key = idKeys(id).at(-1);
  return Object.entries(entries).find(([candidate]) => idKeys(candidate).at(-1) === key)?.[1];
}

export interface RoutedMessage { id: string; model: string; usage: TokenUsage }
export function priceRoutedUsage(totals: TokenUsage, messages: RoutedMessage[], resolve: (id: string) => Pricing | undefined, fallback?: Pricing): { usd: number; source: "routed" | "pricing" } | undefined {
  const unique = new Map(messages.map(message => [message.id, message]));
  const groups = new Map<string, { count: number; usage: TokenUsage }>();
  for (const message of unique.values()) {
    const group = groups.get(message.model) ?? { count: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    group.count++;
    for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) group.usage[key] += message.usage[key];
    groups.set(message.model, group);
  }
  if (!groups.size) {
    const usd = costFromPricing(fallback, totals);
    return usd === null ? undefined : { usd, source: "pricing" };
  }
  let usd = 0, usedRouted = false;
  const keys = ["input", "output", "cacheRead", "cacheWrite"] as const;
  for (const [model, group] of groups) {
    const rates = resolve(model);
    const pricing = rates ?? fallback;
    if (!pricing) return undefined;
    if (rates) usedRouted = true;
    const share = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const key of keys) {
      const sum = [...groups.values()].reduce((n, g) => n + g.usage[key], 0);
      share[key] = totals[key] * (sum ? group.usage[key] / sum : group.count / unique.size);
    }
    usd += costFromPricing(pricing, share)!;
  }
  return { usd, source: usedRouted ? "routed" : "pricing" };
}
