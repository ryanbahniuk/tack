import { afterAll, afterEach, expect, test, mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchAndCachePricing, writeRoutedPricingCache, priceRoutedUsage, routedPricing, setRoutedPricingCachePath } from "./routed-pricing";
import type { Model } from "../config/schema";

const dir = mkdtempSync(join(tmpdir(), "routed-pricing-"));
afterEach(() => { setRoutedPricingCachePath(); mock.restore(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const total = { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite: 0 };
const usage = (input: number, output: number) => ({ input, output, cacheRead: 0, cacheWrite: 0 });
const rates = { inputPer1M: 1, outputPer1M: 2, cacheReadPer1M: 3 };

test("one routed model receives authoritative result totals", () => {
  expect(priceRoutedUsage(total, [{ id: "a", model: "first", usage: usage(1, 1) }], () => rates)).toEqual({ usd: 6, source: "routed" });
});
test("unique messages split each category and last duplicate wins", () => {
  const messages = [{ id: "a", model: "first", usage: usage(99, 99) }, { id: "a", model: "first", usage: usage(1, 1) }, { id: "b", model: "second", usage: usage(3, 1) }];
  expect(priceRoutedUsage(total, messages, id => id === "first" ? rates : { inputPer1M: 4, outputPer1M: 4, cacheReadPer1M: 5 })).toEqual({ usd: 10.25, source: "routed" });
});
test("missing routed rates fall back or leave cost unknown", () => {
  const messages = [{ id: "a", model: "unknown", usage: usage(1, 1) }];
  expect(priceRoutedUsage(total, messages, () => undefined, rates)).toEqual({ usd: 6, source: "pricing" });
  expect(priceRoutedUsage(total, messages, () => undefined)).toBeUndefined();
  expect(priceRoutedUsage(total, [], () => rates, rates)).toEqual({ usd: 6, source: "pricing" });
});
test("lookup prefers configured rates, then normalized catalog and cached rates", () => {
  const path = join(dir, "pricing.json");
  writeFileSync(path, JSON.stringify({ format: 2, pricing: { openrouter: { "vendor/other.1": { inputPer1M: 9 } } } }));
  setRoutedPricingCachePath(path);
  const model = { id: "vendor/claude-haiku-4.5", runtime: "claude", gateway: "openrouter", pricing: rates } as Model;
  expect(routedPricing("vendor/claude-haiku-4.5", [model], "openrouter")).toEqual(rates);
  expect(routedPricing("anthropic/claude-haiku-4.5", [], "claude")?.inputPer1M).toBe(1);
  expect(routedPricing("vendor/other.1", [], "openrouter")?.inputPer1M).toBe(9);
  setRoutedPricingCachePath(join(dir, "missing"));
  expect(routedPricing("unknown", [], "openrouter")).toBeUndefined();
});
test("sync fetch writes the full pricing cache", async () => {
  const path = join(dir, "sync.json");
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ openrouter: { models: { "vendor/model": { cost: { input: 2 } } } } }))) as unknown as typeof fetch;
  try {
    await fetchAndCachePricing(path);
    const cached = JSON.parse(readFileSync(path, "utf8"));
    expect(new Date(cached.fetchedAt).toISOString()).toBe(cached.fetchedAt);
    expect(cached).toMatchObject({ url: "https://models.dev/api.json", pricing: { openrouter: { "vendor/model": { inputPer1M: 2 } } } });
  } finally { globalThis.fetch = original; rmSync(path, { force: true }); }
});

test("zero message totals split a category by unique message count", () => {
  const messages = [
    { id: "a", model: "first", usage: usage(1, 0) },
    { id: "a", model: "first", usage: usage(1, 0) },
    { id: "b", model: "second", usage: usage(1, 0) },
    { id: "c", model: "second", usage: usage(1, 0) },
  ];
  const result = priceRoutedUsage({ input: 0, output: 3_000_000, cacheRead: 0, cacheWrite: 0 }, messages,
    id => ({ outputPer1M: id === "first" ? 1 : 4 }));
  expect(result).toEqual({ usd: 9, source: "routed" });
});

test("mixed routed and configured rates price each share and report routed", () => {
  const messages = [{ id: "a", model: "known", usage: usage(1, 1) }, { id: "b", model: "unknown", usage: usage(1, 1) }];
  expect(priceRoutedUsage({ input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, messages,
    id => id === "known" ? { inputPer1M: 4 } : undefined, { inputPer1M: 2 }))
    .toEqual({ usd: 3, source: "routed" });
  expect(priceRoutedUsage(total, messages, id => id === "known" ? rates : undefined)).toBeUndefined();
});

test("catalog lookup normalizes dots and dashes within the source's own entries", () => {
  expect(routedPricing("anthropic/claude-opus-5.5", [], "grok")).toBeUndefined();
  expect(routedPricing("anthropic/claude-opus-5.5", [], "claude")?.inputPer1M).toBe(4);
});

test("corrupt cache is empty and does not throw", () => {
  const path = join(dir, "corrupt.json");
  writeFileSync(path, "{");
  setRoutedPricingCachePath(path);
  expect(routedPricing("vendor/not-in-catalog", [], "openrouter")).toBeUndefined();
});

test("cache is read only once until reset", () => {
  const path = join(dir, "memo.json");
  const cacheOf = (inputPer1M: number) => JSON.stringify({ format: 2, pricing: { openrouter: { "vendor/memo": { inputPer1M } } } });
  writeFileSync(path, cacheOf(1));
  setRoutedPricingCachePath(path);
  expect(routedPricing("vendor/memo", [], "openrouter")?.inputPer1M).toBe(1);
  writeFileSync(path, cacheOf(9));
  expect(routedPricing("vendor/memo", [], "openrouter")?.inputPer1M).toBe(1);
  setRoutedPricingCachePath(path);
  expect(routedPricing("vendor/memo", [], "openrouter")?.inputPer1M).toBe(9);
});

test("a grok and a claude configured model sharing an id each get their own source's price", () => {
  const claude = { key: "c", id: "shared-id", runtime: "claude", pricing: { inputPer1M: 4 } } as Model;
  const grok = { key: "g", id: "shared-id", runtime: "grok", pricing: { inputPer1M: 15 } } as Model;
  expect(routedPricing("shared-id", [grok, claude], "claude")?.inputPer1M).toBe(4);
  expect(routedPricing("shared-id", [claude, grok], "grok")?.inputPer1M).toBe(15);
  expect(routedPricing("shared-id", [claude, grok], "openrouter")).toBeUndefined();
});

test("an old flat cache file yields no price", () => {
  const path = join(dir, "flat.json");
  writeFileSync(path, JSON.stringify({ pricing: { "vendor/flat": { inputPer1M: 9 } } }));
  setRoutedPricingCachePath(path);
  expect(routedPricing("vendor/flat", [], "openrouter")).toBeUndefined();
});

test("cache lookup reads only the source's provider", () => {
  const path = join(dir, "providers.json");
  const catalog = new Map([
    ["anthropic", new Map([["claude-x", { inputPer1M: 1 }]])],
    ["openrouter", new Map([["claude-x", { inputPer1M: 7 }]])],
  ]);
  writeRoutedPricingCache(catalog, path);
  setRoutedPricingCachePath(path);
  expect(routedPricing("claude-x", [], "openrouter")?.inputPer1M).toBe(7);
  expect(routedPricing("claude-x", [], "claude")?.inputPer1M).toBe(1);
  expect(routedPricing("claude-x", [], "grok")).toBeUndefined();
  expect(routedPricing("claude-x", [], "codex")).toBeUndefined();
});
