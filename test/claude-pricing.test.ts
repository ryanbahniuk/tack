import { describe, expect, test } from "bun:test";
import type { Model } from "../src/config/schema";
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
