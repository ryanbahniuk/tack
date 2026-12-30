import { afterEach, describe, expect, test } from "bun:test";
import type { Model } from "../src/config/schema";
import { fetchPricingCatalog, pricingForModel } from "../src/runtimes/pricing-sync";
import { MODEL_CATALOG, pricingFillTargets, pricingFor, repairStaleClaudePricing } from "../src/runtimes/catalog";

const model = (over: Partial<Model> & { id: string }): Model =>
  ({ key: over.id, provider: "anthropic", name: "M", version: "1", runtime: "claude", ...over }) as Model;

const STALE_OPUS = { inputPer1M: 15, outputPer1M: 75, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75 };
const STALE_SMALL = { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 };

describe("pricingFor claude models", () => {
  test("opus 5.5 catalog entry uses the current $4/$20 rates", () => {
    const entry = MODEL_CATALOG.claude.find((m) => m.id === "claude-opus-5-5")!;
    expect(pricingFor(model({ id: "claude-opus-5-5" }))).toEqual({ inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.2, cacheWritePer1M: 5 });
    expect(entry.pricing).toEqual(pricingFor(model({ id: "claude-opus-5-5" })));
  });

  test("an id outside the catalog falls back to the claude price table", () => {
    expect(pricingFor(model({ id: "claude-sonnet-5-5" }))).toEqual({ inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.1, cacheWritePer1M: 2.5 });
    expect(pricingFor(model({ id: "claude-opus-5-6" }))?.inputPer1M).toBe(4);
    expect(pricingFor(model({ id: "claude-fable-5-2" }))?.outputPer1M).toBe(40);
  });

  test("configured pricing wins over the built-in tables", () => {
    const pricing = { inputPer1M: 1, outputPer1M: 2 };
    expect(pricingFor(model({ id: "claude-opus-5-5", pricing }))).toEqual(pricing);
  });

  test("an unknown claude id has no pricing", () => {
    expect(pricingFor(model({ id: "claude-unknown-9" }))).toBeUndefined();
  });
});

describe("repairStaleClaudePricing", () => {
  test("replaces pricing that exactly equals the stale value shipped for that id", () => {
    const repairs = repairStaleClaudePricing([
      model({ id: "claude-opus-5-5", key: "opus-5.5", pricing: STALE_OPUS }),
      model({ id: "claude-fable-5", key: "fable-5", pricing: STALE_SMALL }),
    ]);
    expect(repairs.get("opus-5.5")).toEqual({ inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.2, cacheWritePer1M: 5 });
    expect(repairs.get("fable-5")).toEqual({ inputPer1M: 10, outputPer1M: 50, cacheReadPer1M: 1, cacheWritePer1M: 12.5 });
  });

  test("leaves hand-edited values, other ids' stale values, missing pricing and non-claude models alone", () => {
    const repairs = repairStaleClaudePricing([
      model({ id: "claude-opus-5-5", key: "custom", pricing: { ...STALE_OPUS, inputPer1M: 14 } }),
      model({ id: "claude-opus-5-5", key: "wrong-family", pricing: STALE_SMALL }),
      model({ id: "claude-opus-5", key: "none" }),
      model({ id: "claude-opus-5-5", key: "codex", runtime: "codex", pricing: STALE_OPUS }),
    ]);
    expect(repairs.size).toBe(0);
  });
});

describe("repairStaleClaudePricing is scoped by billing source", () => {
  const FRESH_OPUS = { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.2, cacheWritePer1M: 5 };

  test("a claude opus-5.5 at stale rates is repaired while a grok model with the same id and rates is untouched", () => {
    const repairs = repairStaleClaudePricing([
      model({ id: "claude-opus-5-5", key: "opus-5.5", pricing: STALE_OPUS }),
      model({ id: "claude-opus-5-5", key: "grok-opus", runtime: "grok", pricing: STALE_OPUS }),
    ]);
    expect([...repairs.keys()]).toEqual(["opus-5.5"]);
    expect(repairs.get("opus-5.5")).toEqual(FRESH_OPUS);
  });

  test("a gateway-routed model at the stale rates is untouched", () => {
    expect(repairStaleClaudePricing([model({ id: "claude-opus-5-5", key: "gw", gateway: "openrouter", pricing: STALE_OPUS })]).size).toBe(0);
  });

  test("a grok price never feeds a claude repair", () => {
    const repairs = repairStaleClaudePricing([
      model({ id: "claude-opus-5-5", key: "grok-opus", runtime: "grok", pricing: { inputPer1M: 1, outputPer1M: 2, cacheReadPer1M: 3, cacheWritePer1M: 4 } }),
      model({ id: "claude-opus-5-5", key: "opus-5.5", pricing: STALE_OPUS }),
    ]);
    expect(repairs.get("opus-5.5")).toEqual(FRESH_OPUS);
  });

  test("a hand-edited claude price is untouched", () => {
    expect(repairStaleClaudePricing([model({ id: "claude-opus-5-5", pricing: { ...STALE_OPUS, outputPer1M: 70 } })]).size).toBe(0);
  });
});

describe("models.dev pricing is scoped to the billing source's provider", () => {
  const original = globalThis.fetch;
  afterEach(() => { globalThis.fetch = original; });
  const fixture = {
    anthropic: { models: { "claude-opus-5-5": { cost: { input: 4, output: 20 } } } },
    openrouter: { models: { "anthropic/claude-opus-5-5": { cost: { input: 5, output: 25 } } } },
    openai: { models: { "gpt-x": { cost: { input: 1, output: 2 } }, "claude-opus-5-5": { cost: { input: 99, output: 99 } } } },
    xai: { models: { "claude-opus-5-5": { cost: { input: 77, output: 77 } } } },
  };
  const catalog = async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify(fixture))) as unknown as typeof fetch;
    return fetchPricingCatalog();
  };

  test("a claude model gets the anthropic price and an openrouter-gateway model gets the openrouter price", async () => {
    const c = await catalog();
    expect(pricingForModel(model({ id: "claude-opus-5-5" }), c)).toEqual({ inputPer1M: 4, outputPer1M: 20 });
    expect(pricingForModel(model({ id: "claude-opus-5-5", gateway: "openrouter" }), c)).toEqual({ inputPer1M: 5, outputPer1M: 25 });
  });

  test("a grok model with that id is a miss", async () => {
    expect(pricingForModel(model({ id: "claude-opus-5-5", runtime: "grok" }), await catalog())).toBeUndefined();
  });

  test("a codex model matches only openai", async () => {
    const c = await catalog();
    expect(pricingForModel(model({ id: "gpt-x", runtime: "codex" }), c)).toEqual({ inputPer1M: 1, outputPer1M: 2 });
    expect(pricingForModel(model({ id: "claude-opus-5-5", runtime: "codex" }), c)).toEqual({ inputPer1M: 99, outputPer1M: 99 });
    expect(pricingForModel(model({ id: "gpt-x", runtime: "claude" }), c)).toBeUndefined();
  });
});

describe("pricingFillTargets", () => {
  const models = [
    model({ id: "claude-opus-5-5", key: "c-priced", pricing: STALE_OPUS }),
    model({ id: "claude-opus-5", key: "c-bare" }),
    model({ id: "claude-via-gw", key: "c-gw", gateway: "openrouter" } as Partial<Model> & { id: string }),
    model({ id: "gpt-x", key: "x-priced", runtime: "codex", pricing: STALE_SMALL }),
    model({ id: "gpt-y", key: "x-bare", runtime: "codex" }),
  ];

  test("without --all only unpriced non-claude models are targeted", () => {
    expect(pricingFillTargets(models, false).map((m) => m.key)).toEqual(["x-bare"]);
  });

  test("--all adds non-gateway claude models and every non-claude model", () => {
    expect(pricingFillTargets(models, true).map((m) => m.key)).toEqual(["c-priced", "c-bare", "x-priced", "x-bare"]);
  });
});

describe("fetchPricingCatalog fails fast when models.dev is unreachable", () => {
  const original = globalThis.fetch;
  afterEach(() => { globalThis.fetch = original; });

  test("a fetch that only settles when its signal aborts rejects with a did-not-respond message", async () => {
    globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as unknown as typeof fetch;
    const started = Date.now();
    await expect(fetchPricingCatalog(undefined, { timeoutMs: 20 })).rejects.toThrow("did not respond within");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("a non-ok response still rejects with the HTTP status", async () => {
    globalThis.fetch = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    await expect(fetchPricingCatalog()).rejects.toThrow("models.dev returned HTTP 503");
  });

  test("the fetch receives an AbortSignal", async () => {
    let signal: unknown;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      signal = init?.signal;
      return new Response("{}");
    }) as unknown as typeof fetch;
    await fetchPricingCatalog();
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});
