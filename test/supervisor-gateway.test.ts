import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as artifactStore from "../src/artifacts/store";
import type { Connection, Model, TackConfig } from "../src/config/schema";
import { deleteSession } from "../src/db";
import { ClaudeRuntime } from "../src/runtimes/claude";
import type { RunOptions } from "../src/runtimes/types";
import { createSupervisorSession, superviseInteractive } from "../src/supervisor/supervise";
import * as tmux from "../src/session/tmux";

async function launch(gateway: boolean, { connections = [], autoOpenPrs = true }: { connections?: Connection[]; autoOpenPrs?: boolean } = {}): Promise<{ opts: RunOptions; context: string }> {
  const dir = mkdtempSync(join(tmpdir(), "tack-supervisor-gateway-"));
  const claude = join(dir, "claude"), ori = join(dir, "ori");
  writeFileSync(claude, "#!/bin/sh\necho '2.0.0 (Claude Code)'\n");
  writeFileSync(ori, `#!/bin/sh\necho '{"data":{"version":"0.20.2"}}'\n`);
  chmodSync(claude, 0o755); chmodSync(ori, 0o755);
  const model: Model = { key: "m", provider: "anthropic", name: "Claude", version: "1", runtime: "claude", id: "sonnet",
    ...(gateway ? { gateway: "openrouter" as const, launcher: { bin: ori, args: ["claude"] } } : {}) };
  const config = { models: [model], projects: [], connections, readAllowlist: [], autoOpenPrs,
    roles: { supervisor: ["m"] }, runtimes: { claude: { bin: claude } } } as unknown as TackConfig;
  let captured: RunOptions | undefined;
  let context = "";
  const spies = [
    spyOn(artifactStore, "writeContextFile").mockImplementation((_session, _name, body) => { context = body; return "/dev/null"; }),
    spyOn(ClaudeRuntime.prototype, "interactiveCommand").mockImplementation(opts => { captured = opts; return { command: claude, args: [] }; }),
    spyOn(ClaudeRuntime.prototype, "prepareInteractive").mockImplementation(() => {}),
    spyOn(tmux, "tmuxAvailable").mockReturnValue(true),
    spyOn(tmux, "tmuxEnsureSession").mockReturnValue(true),
  ];
  const session = createSupervisorSession("problem", config);
  try {
    await superviseInteractive({ session, prompt: "", resume: false, config, park: true });
    return { opts: captured!, context };
  } finally {
    for (const spy of spies) spy.mockRestore();
    deleteSession(session.id);
  }
}

describe("interactive supervisor page publishing", () => {
  for (const autoOpenPrs of [true, false]) {
    test(`comment approval is always required when autoOpenPrs is ${autoOpenPrs}`, async () => {
      const { opts } = await launch(false, { autoOpenPrs });
      const name = "mcp__tack-supervisor__post_pr_comments";
      expect(opts.approvalTools).toContain(name);
      expect(opts.approvalPrompts?.[name]).toBe("Post these comments on the PR?");
    });
  }
  test("a gateway supervisor stays fully read-only and keeps its human gates", async () => {
    const { opts, context } = await launch(true);
    expect(opts.writableDirs).toBeUndefined();
    expect(opts.writeGuard).toBeUndefined();
    expect(opts.onPagePublished).toBeUndefined();
    expect(opts.readOnly).toBe(true);
    for (const gate of ["planApprovalTool", "onPlanPresented", "onQuestionAsked", "onPermissionPrompt", "onUserPrompt", "onTurnEnd", "onTurnError"] as const)
      expect(opts[gate]).toBeDefined();
    expect(context).toContain("This session has no page/Artifact tool");
    expect(context).not.toContain("publish it with your page/Artifact tool");
  });

  test("a direct supervisor can draft and publish pages", async () => {
    const { opts, context } = await launch(false);
    expect(opts.writableDirs).toHaveLength(1);
    expect(opts.writeGuard).toBeDefined();
    expect(opts.onPagePublished).toBeDefined();
    expect(context).toContain("publish it with your page/Artifact tool");
    expect(context).not.toContain("This session has no page/Artifact tool");
  });
});

test("supervisor mounts only inline servers from MCP connections without tools", async () => {
  const { opts } = await launch(false, { connections: [
    { name: "mounted", kind: "mcp", mcpServers: [{ name: "direct", command: "echo", args: [] }] },
    { name: "tools", kind: "mcp", mcpServers: [{ name: "bounded", command: "echo", args: [] }], tools: [{ name: "mcp__bounded__read", readOnly: true }] },
    { name: "wiki", kind: "confluence", mcpServers: [{ name: "publish", command: "echo", args: [] }] },
  ] });
  expect(opts.mcpServers?.map(s => s.name)).toEqual(["tack-supervisor", "direct"]);
});
