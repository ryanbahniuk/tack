import { expect, test, spyOn } from "bun:test";
import { modelForPersona } from "../src/config/load";
import type { TackConfig, ResolvedPersona } from "../src/config/schema";

test("monitor prefers another model family and warns when it must fall back", () => {
  const models = [
    { key: "author", id: "claude-opus-4-8" },
    { key: "new-opus", id: "claude-opus-5" },
    { key: "sonnet", id: "claude-sonnet-5" },
  ];
  const config = { models } as TackConfig;
  const persona = { name: "watcher", description: "Monitor", background: true, model: ["new-opus", "sonnet"] } as ResolvedPersona;
  expect(modelForPersona(config, persona, { avoidKey: "author" }).key).toBe("sonnet");
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(modelForPersona(config, { ...persona, model: ["new-opus"] }, { avoidKey: "author" }).key).toBe("new-opus");
    expect(warning).toHaveBeenCalledTimes(1);
  } finally {
    warning.mockRestore();
  }
});
