import type { RunSpec } from "../src/remote/run-spec";

export function runSpec(overrides: Partial<RunSpec> = {}): RunSpec {
  return {
    sessionId: "ses_box", agentId: "agt_box", projectName: "app",
    worktree: { worktreePath: "/box/wt", branch: "tack/ses_box/agt_box", base: "abc" },
    prompt: "Add the feature", model: { key: "codex", provider: "openai", name: "codex", version: "1", runtime: "codex", id: "codex" }, pricing: {},
    resume: false, fork: false, continuation: false,
    posture: { access: "write", network: "sandbox" },
    contextInputs: { sharedContext: "the contract" }, sandboxOverlay: {},
    agents: [{ id: "agt_box", persona: "builder", project: "app", status: "running", model: "sonnet", runtime: "claude", cost: 0 }],
    role: "builder",
    ...overrides,
  };
}
