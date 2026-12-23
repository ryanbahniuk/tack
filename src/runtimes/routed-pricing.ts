import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Model, Pricing } from "../config/schema";
import { TACK_HOME } from "../paths";
import { MODEL_CATALOG } from "./catalog";
import { fetchPricingCatalog, idKeys, MODELS_DEV_URL } from "./pricing-sync";
import { costFromPricing, type TokenUsage } from "./pricing";

export const ROUTED_PRICING_CACHE = join(TACK_HOME, "models-dev-pricing.json");
let cached: Record<string, Pricing> | undefined;
let cachePath = ROUTED_PRICING_CACHE;
export function setRoutedPricingCachePath(path = ROUTED_PRICING_CACHE): void { cachePath = path; resetRoutedPricingCache(); }
export async function fetchAndCachePricing(path = ROUTED_PRICING_CACHE): Promise<Map<string, Pricing>> {
  const catalog = await fetchPricingCatalog();
  writeRoutedPricingCache(catalog, path);
  return catalog;
}
export function resetRoutedPricingCache(): void { cached = undefined; }
export function writeRoutedPricingCache(catalog: Map<string, Pricing>, path = ROUTED_PRICING_CACHE): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ fetchedAt: new Date().toISOString(), url: MODELS_DEV_URL, pricing: Object.fromEntries(catalog) }));
  resetRoutedPricingCache();
}
function cache(): Record<string, Pricing> {
  if (cached) return cached;
  try {
    const data = JSON.parse(readFileSync(cachePath, "utf8"));
    if (!data.pricing || typeof data.pricing !== "object" || Array.isArray(data.pricing)) throw new Error("invalid cache");
    cached = Object.fromEntries(Object.entries(data.pricing).filter(([, p]) => {
      if (!p || typeof p !== "object" || Array.isArray(p)) return false;
      const values = Object.values(p);
      return values.length > 0 && values.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0);
    })) as Record<string, Pricing>;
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
export function routedPricing(id: string, models: Model[] = []): Pricing | undefined {
  const configured = match(id, models);
  if (configured) return configured;
  const builtIn = match(id, Object.values(MODEL_CATALOG).flat());
  if (builtIn) return builtIn;
  const entries = cache();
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
