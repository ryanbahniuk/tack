import { expect, test } from "bun:test";
import type { TackConfig } from "../src/config/schema";
import type { Runtime } from "../src/runtimes/types";
import { createSession, deleteSession, getSession, setSessionAwaitingInput } from "../src/db";
import { generateInboxSummary } from "../src/session/inbox-summary";

const config = { models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }], roles: { summary: ["a"] } } as TackConfig;

test("summarizer selects prompt sources, skips permissions, and cleans output", async () => {
  const { id } = createSession({});
  const prompts: string[] = [];
  const runtime = { async *run(opts: { prompt: string }) { prompts.push(opts.prompt); yield { type: "text", text: '  "Choose\n an option."  ' }; } } as unknown as Runtime;
  const resolve = () => ({ runtime, bin: "stub" });
  try {
    setSessionAwaitingInput(id, "plan", { kind: "plan", summary: "P".repeat(12000) + "excluded" });
    await generateInboxSummary(config, id, resolve);
    expect(prompts[0]).toContain("P".repeat(12000));
    expect(prompts[0]).not.toContain("excluded");
    expect(getSession(id)!.awaiting_summary).toBe("Choose an option.");
    await generateInboxSummary(config, id, resolve);
    expect(prompts).toHaveLength(1);
    setSessionAwaitingInput(id, "question", { kind: "text", message: "excluded" + "T".repeat(12000) });
    await generateInboxSummary(config, id, resolve);
    expect(prompts[1]).toContain("T".repeat(12000));
    expect(prompts[1]).not.toContain("excluded");
    setSessionAwaitingInput(id, "question", { kind: "ask", questions: [{ question: "Which?", options: [{ label: "excluded" }] }] });
    await generateInboxSummary(config, id, resolve);
    expect(prompts[2]).toContain("Which?");
    expect(prompts[2]).not.toContain("excluded");
    setSessionAwaitingInput(id, "permission", { kind: "permission", message: "Allow?" });
    await generateInboxSummary(config, id, resolve);
    expect(prompts).toHaveLength(3);
    expect(getSession(id)!.awaiting_summary).toBeNull();
  } finally { deleteSession(id); }
});
