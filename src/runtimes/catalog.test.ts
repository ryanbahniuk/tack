import { describe, expect, test } from "bun:test";
import type { Model } from "../config/schema";
import { pricingFor, replacementFor } from "./catalog";

const m = (key: string, runtime: Model["runtime"], provider: string, id: string, version: string): Model => ({
  key, runtime, provider, id, version, name: key,
});
const staleOpus = m("opus-5", "claude", "anthropic", "claude-opus-5", "5");
const claudeSonnet = m("sonnet-5", "claude", "anthropic", "claude-sonnet-5", "5");
const grokOpus = m("grok-claude-opus-5-5", "grok", "anthropic", "claude-opus-5-5", "5");
const staleLuna = m("gpt-5.6-luna", "codex", "openai", "gpt-5.6-luna", "5.6");
const grokLuna = m("grok-gpt-5.6-luna", "grok", "openai", "gpt-5.6-luna", "5.6");

describe("replacementFor (models sync re-pin)", () => {
  test("prefers the stale pin's own runtime over a newer same-family model on grok", () => {
    expect(replacementFor(staleOpus, "agent", [grokOpus, claudeSonnet])?.key).toBe("sonnet-5");
  });

  test("falls back to the same provider on another runtime when its own runtime has nothing", () => {
    expect(replacementFor(staleLuna, "agent", [grokLuna, claudeSonnet])?.key).toBe("grok-gpt-5.6-luna");
  });

  test("never re-pins supervisor or projection onto grok, which can't serve them", () => {
    for (const role of ["supervisor", "projection"]) {
      expect(replacementFor(staleOpus, role, [grokOpus])).toBeUndefined();
      expect(replacementFor(staleLuna, role, [grokLuna])).toBeUndefined();
    }
    expect(replacementFor(staleOpus, "summary", [grokOpus])?.key).toBe("grok-claude-opus-5-5");
  });

  test("never crosses providers", () => {
    expect(replacementFor(staleOpus, "agent", [grokLuna])).toBeUndefined();
  });
});

test("pricingFor matches the catalog by runtime and id, so a grok id never borrows another runtime's pricing", () => {
  expect(pricingFor(m("x", "grok", "xai", "grok-4.7", "4.7"))).toBeDefined();
  expect(pricingFor(m("x", "grok", "anthropic", "claude-opus-5-5", "5"))).toBeUndefined();
  expect(pricingFor(m("x", "claude", "anthropic", "claude-opus-5-5", "5.5"))).toBeDefined();
});
