import { describe, expect, test } from "bun:test";
import type { Model } from "../src/config/schema";
import { ClaudeRuntime, autoAllowMatcher } from "../src/runtimes/claude";
import type { RunOptions } from "../src/runtimes/types";

const MODEL = {
  key: "test",
  provider: "anthropic",
  name: "Test",
  version: "1",
  runtime: "claude",
  id: "claude-test",
} as unknown as Model;

const OPEN_PR = "mcp__tack-supervisor__open_pr";
const PLAN_APPROVAL = "mcp__tack-supervisor__request_plan_approval";

type HookEntry = { matcher: string; hooks: Array<{ type: string; command: string }> };

function settingsOf(over: Partial<RunOptions> = {}): any {
  const { args } = new ClaudeRuntime().interactiveCommand({
    readOnly: true,
    model: MODEL,
    bin: "claude",
    cwd: "/tmp/x",
    prompt: "",
    mcpServers: [{ name: "tack-supervisor", command: "tack", args: [] }],
    ...over,
  });
  const i = args.indexOf("--settings");
  return i === -1 ? undefined : JSON.parse(args[i + 1]!);
}

function preToolUse(over: Partial<RunOptions> = {}): HookEntry[] {
  const settings = settingsOf(over);
  expect(settings).toBeDefined();
  return settings.hooks?.PreToolUse ?? [];
}

/** The auto-allow entry: the one whose hook emits an `allow` decision. */
function allowEntry(entries: HookEntry[]): HookEntry {
  const found = entries.filter((e) =>
    e.hooks.some((h) => h.command.includes('"permissionDecision":"allow"')),
  );
  expect(found).toHaveLength(1);
  return found[0]!;
}

describe("ClaudeRuntime.interactiveCommand auto-allow hook", () => {
  test("allows every tack-supervisor tool when there are no approval tools", () => {
    const entry = allowEntry(preToolUse());
    const re = new RegExp(entry.matcher);
    expect(re.test("mcp__tack-supervisor__check_agents")).toBe(true);
    expect(re.test(OPEN_PR)).toBe(true);
  });

  test("excludes approval tools, which keep their ask hook", () => {
    const entries = preToolUse({ approvalTools: [OPEN_PR] });
    const re = new RegExp(allowEntry(entries).matcher);
    expect(re.test("mcp__tack-supervisor__check_agents")).toBe(true);
    expect(re.test("mcp__tack-supervisor__spawn_agent")).toBe(true);
    expect(re.test(OPEN_PR)).toBe(false);
    // Only the exact tool is carved out, not anything sharing its prefix.
    expect(re.test(`${OPEN_PR}_draft`)).toBe(true);

    const ask = entries.find((e) => e.matcher === OPEN_PR);
    expect(ask).toBeDefined();
    expect(ask!.hooks[0]!.command).toContain('"permissionDecision":"ask"');
  });

  test("allows the plan-approval tool and retains its marker hook", () => {
    const entries = preToolUse({
      planApprovalTool: PLAN_APPROVAL,
      onPlanPresented: { command: "tack", args: ["__await-plan", "ses_x"] },
    });
    const re = new RegExp(allowEntry(entries).matcher);
    expect(re.test("mcp__tack-supervisor__check_agents")).toBe(true);
    expect(re.test(PLAN_APPROVAL)).toBe(true);
    expect(entries.find((e) => e.matcher === PLAN_APPROVAL)).toBeDefined();
  });

  test("does not match another server's tools", () => {
    const re = new RegExp(allowEntry(preToolUse()).matcher);
    expect(re.test("mcp__other__check_agents")).toBe(false);
    expect(re.test("xmcp__tack-supervisor__check_agents")).toBe(false);
  });

  test("is supervisor-only: no allow hook outside readOnly", () => {
    const { args } = new ClaudeRuntime().interactiveCommand({
      model: MODEL,
      bin: "claude",
      cwd: "/tmp/x",
      prompt: "",
      mcpServers: [{ name: "tack-supervisor", command: "tack", args: [] }],
    });
    expect(args.join(" ")).not.toContain('"permissionDecision":"allow"');
  });
});

describe("ClaudeRuntime.interactiveCommand settings permissions", () => {
  test("the supervisor's --settings allows the tack-supervisor server", () => {
    expect(settingsOf().permissions.allow).toEqual(["mcp__tack-supervisor"]);
  });

  test("retains edit denies and both human gates alongside server-wide allows", () => {
    const settings = settingsOf({
      approvalTools: [OPEN_PR],
      planApprovalTool: PLAN_APPROVAL,
      onPlanPresented: { command: "tack", args: ["__await-plan", "ses_x"] },
    });
    expect(settings.permissions).toEqual({
      deny: ["Edit", "Write", "NotebookEdit", "ExitPlanMode", "EnterPlanMode", "mcp__claude-in-chrome", "mcp__Claude_Browser"],
      allow: ["mcp__tack-supervisor"],
      ask: [OPEN_PR],
    });
    const entries = settings.hooks.PreToolUse as HookEntry[];
    const allow = new RegExp(allowEntry(entries).matcher);
    expect(allow.test(PLAN_APPROVAL)).toBe(true);
    expect(allow.test(OPEN_PR)).toBe(false);
    expect(allow.test("mcp__tack-supervisor__sync_projects")).toBe(true);
    expect(entries.find((e) => e.matcher === PLAN_APPROVAL)?.hooks[0]?.command)
      .toContain("__await-plan");
  });

  test("denies Claude in Chrome server-wide in read-only sessions without enableChrome", () => {
    expect(settingsOf().permissions.deny).toContain("mcp__claude-in-chrome");
  });

  test("does not deny Claude in Chrome when enableChrome is set", () => {
    expect(settingsOf({ enableChrome: true }).permissions.deny).not.toContain("mcp__claude-in-chrome");
  });

  test("keeps the --allowedTools flag alongside the settings rule", () => {
    const { args } = new ClaudeRuntime().interactiveCommand({
      readOnly: true,
      model: MODEL,
      bin: "claude",
      cwd: "/tmp/x",
      prompt: "",
      mcpServers: [{ name: "tack-supervisor", command: "tack", args: [] }],
    });
    const i = args.indexOf("--allowedTools");
    expect(args[i + 1]).toBe("mcp__tack-supervisor");
  });

  test("no allow rule outside readOnly", () => {
    const settings = settingsOf({ readOnly: false });
    expect(settings?.permissions?.allow).toBeUndefined();
  });

  test("open_pr keeps its ask hook and gains an ask rule when approvalTools are set", () => {
    const settings = settingsOf({ approvalTools: [OPEN_PR], approvalPrompt: "Open a PR for this?" });
    // The server-wide allow stays; the ask rule outranks it (deny → ask → allow).
    expect(settings.permissions.allow).toEqual(["mcp__tack-supervisor"]);
    expect(settings.permissions.ask).toEqual([OPEN_PR]);
    const ask = (settings.hooks.PreToolUse as HookEntry[]).find((e) => e.matcher === OPEN_PR);
    expect(ask!.hooks[0]!.command).toContain('"permissionDecision":"ask"');
    expect(ask!.hooks[0]!.command).toContain("Open a PR for this?");
  });

  test("no ask rule when approvalTools are unset (autoOpenPrs on)", () => {
    expect(settingsOf().permissions.ask).toBeUndefined();
  });
});

describe("autoAllowMatcher", () => {
  test("escapes regex metacharacters in server and tool names", () => {
    const re = new RegExp(autoAllowMatcher("a.b", ["mcp__a.b__x+y"]));
    expect(re.test("mcp__a.b__check")).toBe(true);
    expect(re.test("mcp__aXb__check")).toBe(false);
    expect(re.test("mcp__a.b__x+y")).toBe(false);
    expect(re.test("mcp__a.b__xxy")).toBe(true);
  });

  test("ignores approval tools from other servers", () => {
    expect(autoAllowMatcher("s", ["mcp__other__open_pr"])).toBe("^mcp__s__.*");
  });
});

describe("ClaudeRuntime.interactiveCommand prompt hook", () => {
  test("adds UserPromptSubmit while keeping all PreToolUse gates", () => {
    const gates = {
      approvalTools: [OPEN_PR],
      planApprovalTool: PLAN_APPROVAL,
      onPlanPresented: { command: "tack", args: ["__await-plan", "ses_x"] },
    };
    const settings = settingsOf({
      ...gates,
      onUserPrompt: { command: "/path with spaces/tack", args: ["__approve-prompt", "ses_x"] },
    });
    expect(settings.hooks.PreToolUse).toEqual(settingsOf(gates).hooks.PreToolUse);
    const entries = settings.hooks.UserPromptSubmit;
    expect(entries).toHaveLength(1);
    expect(entries[0].hooks[0]).toEqual({
      type: "command",
      command: "'/path with spaces/tack' '__approve-prompt' 'ses_x'",
    });
  });

  test("omits UserPromptSubmit when no command is supplied", () => {
    expect(settingsOf().hooks.UserPromptSubmit).toBeUndefined();
  });
});

describe("ClaudeRuntime.interactiveCommand writable page directory", () => {
  const dir = "/Users/test/a page's/artifacts";
  const writeGuard = { command: "/path with spaces/tack", args: ["__guard-write", dir] };

  test("empty dirs preserve the exact command, including settings bytes", () => {
    const runtime = new ClaudeRuntime();
    const opts = { model: MODEL, bin: "claude", cwd: "/tmp/x", prompt: "", logPath: "/dev/null", readOnly: true };
    expect(runtime.interactiveCommand({ ...opts, writableDirs: [] }))
      .toEqual(runtime.interactiveCommand(opts));
    expect(settingsOf({ writableDirs: [] })).toEqual(settingsOf());
  });

  test("scopes Write/Edit allows and keeps native plan and notebook tools denied", () => {
    const settings = settingsOf({ writableDirs: [dir], writeGuard, approvalTools: [OPEN_PR] });
    expect(settings.permissions).toEqual({
      deny: ["NotebookEdit", "ExitPlanMode", "EnterPlanMode", "mcp__claude-in-chrome", "mcp__Claude_Browser"],
      allow: ["mcp__tack-supervisor", `Write(/${dir}/**)`, `Edit(/${dir}/**)`],
      ask: [OPEN_PR],
    });
    const guard = (settings.hooks.PreToolUse as HookEntry[]).find((e) => e.matcher === "Edit|Write|MultiEdit|NotebookEdit");
    expect(guard?.hooks).toEqual([{
      type: "command",
      command: "'/path with spaces/tack' '__guard-write' '/Users/test/a page'\\''s/artifacts'",
    }]);
    expect(settings.permissions.allow).not.toContain("Artifact");
    expect(allowEntry(settings.hooks.PreToolUse).matcher).not.toContain("Artifact");
  });

  test("supports multiple writable dirs without changing the human gates", () => {
    const gates = {
      approvalTools: [OPEN_PR],
      planApprovalTool: PLAN_APPROVAL,
      onPlanPresented: { command: "tack", args: ["__await-plan", "ses_x"] },
    };
    const settings = settingsOf({ ...gates, writableDirs: ["/one", "/two"], writeGuard });
    expect(settings.permissions.allow).toEqual([
      "mcp__tack-supervisor", "Write(//one/**)", "Edit(//one/**)", "Write(//two/**)", "Edit(//two/**)",
    ]);
    expect(settings.permissions.ask).toEqual(settingsOf(gates).permissions.ask);
    expect(settings.hooks.PreToolUse.slice(1)).toEqual(settingsOf(gates).hooks.PreToolUse);
  });

  test("does not enable scoped writes outside readOnly", () => {
    expect(settingsOf({ readOnly: false, writableDirs: [dir], writeGuard }))
      .toEqual(settingsOf({ readOnly: false }));
  });

  test("refuses to relax the deny list without a guard", () => {
    expect(() => settingsOf({ writableDirs: [dir] })).toThrow("require a writeGuard");
  });
});

test("turn callbacks preserve permission hooks and wire prompt-submit, Stop and idle notifications", () => {
  const settings = settingsOf({
    onUserPrompt: { command: "/path with spaces/tack", args: ["__approve-prompt", "ses_test"] },
    onTurnEnd: { command: "/path with spaces/tack", args: ["__turn-end", "ses_test"] },
    onTurnError: { command: "/path with spaces/tack", args: ["__turn-error", "ses_test"] },
  });
  expect(settings.hooks.PreToolUse.length).toBeGreaterThan(0);
  expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toContain("__approve-prompt");
  expect(settings.hooks.Stop[0].hooks[0].command).toContain("__turn-end");
  expect(settings.hooks.StopFailure[0].hooks[0].command).toContain("__turn-error");
  expect(settings.hooks.Notification).toEqual([
    { matcher: "idle_prompt", hooks: [{ type: "command", command: settings.hooks.Stop[0].hooks[0].command }] },
  ]);
  expect(settingsOf().hooks.Stop).toBeUndefined();
  expect(settingsOf().hooks.Notification).toBeUndefined();
});

describe("ClaudeRuntime.interactiveCommand question hooks", () => {
  const gates = {
    approvalTools: [OPEN_PR],
    planApprovalTool: PLAN_APPROVAL,
    onPlanPresented: { command: "tack", args: ["__await-plan", "ses_x"] },
    onUserPrompt: { command: "tack", args: ["__approve-prompt", "ses_x"] },
    onTurnEnd: { command: "tack", args: ["__turn-end", "ses_x"] },
  };
  const question = {
    onQuestionAsked: { command: "/path with spaces/tack", args: ["__await-input", "ses_x", "question"] },
    onQuestionAnswered: { command: "/path with spaces/tack", args: ["__await-input", "ses_x", "question", "--clear"] },
  };

  test("adds silent AskUserQuestion Pre/PostToolUse hooks without clobbering others", () => {
    const base = settingsOf(gates);
    const settings = settingsOf({ ...gates, ...question });
    const pre = settings.hooks.PreToolUse as HookEntry[];
    const ask = pre.filter((e) => e.matcher === "AskUserQuestion");
    expect(ask).toHaveLength(1);
    expect(ask[0]!.hooks).toEqual([{
      type: "command",
      command: "'/path with spaces/tack' '__await-input' 'ses_x' 'question'",
    }]);
    // Every existing gate is intact, in order, and the auto-allow still excludes open_pr.
    expect(pre.filter((e) => e.matcher !== "AskUserQuestion")).toEqual(base.hooks.PreToolUse);
    expect(allowEntry(pre).matcher).not.toContain("AskUserQuestion");
    expect(settings.hooks.PostToolUse).toEqual([{
      matcher: "AskUserQuestion",
      hooks: [{ type: "command", command: "'/path with spaces/tack' '__await-input' 'ses_x' 'question' '--clear'" }],
    }]);
    for (const key of ["UserPromptSubmit", "Stop", "Notification"])
      expect(settings.hooks[key]).toEqual(base.hooks[key]);
    expect(settings.permissions).toEqual(base.permissions);
  });

  const permission = {
    onPermissionPrompt: { command: "/path with spaces/tack", args: ["__await-input", "ses_x", "permission"] },
    onPermissionResolved: { command: "sh", args: ["-c", 'exec "$@"', "sh", "tack", "--clear"] },
  };

  test("permission_prompt joins idle_prompt and the all-tools clear joins AskUserQuestion without clobbering either", () => {
    const base = settingsOf({ ...gates, ...question });
    const settings = settingsOf({ ...gates, ...question, ...permission });
    expect(settings.hooks.Notification).toEqual([
      ...base.hooks.Notification,
      { matcher: "permission_prompt", hooks: [{
        type: "command", command: "'/path with spaces/tack' '__await-input' 'ses_x' 'permission'",
      }] },
    ]);
    expect(settings.hooks.Notification[0].matcher).toBe("idle_prompt");
    expect(settings.hooks.PostToolUse).toEqual([
      ...base.hooks.PostToolUse,
      { hooks: [{ type: "command", command: `'sh' '-c' 'exec "$@"' 'sh' 'tack' '--clear'` }] },
    ]);
    expect(settings.hooks.PostToolUse[0].matcher).toBe("AskUserQuestion");
    for (const key of ["PreToolUse", "UserPromptSubmit", "Stop"])
      expect(settings.hooks[key]).toEqual(base.hooks[key]);
    expect(settings.permissions).toEqual(base.permissions);
  });

  test("page publication hook follows existing PostToolUse hooks without changing PreToolUse", () => {
    const base = settingsOf({ ...gates, ...question, ...permission });
    const settings = settingsOf({ ...gates, ...question, ...permission, onPagePublished: { command: "tack", args: ["__projection-published", "ses_x", "/tmp/pages"] } });
    expect(settings.hooks.PreToolUse).toEqual(base.hooks.PreToolUse);
    expect(settings.hooks.PostToolUse).toEqual([...base.hooks.PostToolUse, {
      matcher: "Artifact", hooks: [{ type: "command", command: "'tack' '__projection-published' 'ses_x' '/tmp/pages'" }],
    }]);
  });

  test("permission hooks stand alone when no other Notification or PostToolUse hook is requested", () => {
    const settings = settingsOf(permission);
    expect(settings.hooks.Notification.map((e: HookEntry) => e.matcher)).toEqual(["permission_prompt"]);
    expect(settings.hooks.PostToolUse).toHaveLength(1);
    expect(settings.hooks.PostToolUse[0].matcher).toBeUndefined();
  });

  test("omits the permission hooks when not requested", () => {
    const settings = settingsOf({ ...gates, ...question });
    expect(settings.hooks.Notification.map((e: HookEntry) => e.matcher)).toEqual(["idle_prompt"]);
    expect(settings.hooks.PostToolUse.map((e: HookEntry) => e.matcher)).toEqual(["AskUserQuestion"]);
  });

  test("omits the question hooks when not requested", () => {
    const settings = settingsOf(gates);
    expect((settings.hooks.PreToolUse as HookEntry[]).some((e) => e.matcher === "AskUserQuestion")).toBe(false);
    expect(settings.hooks.PostToolUse).toBeUndefined();
  });
});

const browserRules = ["mcp__claude-in-chrome", "mcp__Claude_Browser"];

test("interactive sessions deny both browser servers", () => {
  for (const readOnly of [true, false]) {
    expect(settingsOf({ readOnly }).permissions.deny).toEqual(expect.arrayContaining(browserRules));
  }
});

test("headless sessions deny browser servers in every permission posture", () => {
  const runtime = new ClaudeRuntime();
  for (const extra of [{}, { readOnly: true }, { readOnly: true, allowTools: ["Read"], inheritUserMcp: true }]) {
    const cmd = (runtime as any).buildCmd({ bin: "claude", model: MODEL, cwd: "/tmp/x", prompt: "", ...extra });
    expect(cmd[cmd.indexOf("--disallowedTools") + 1].split(",")).toEqual(expect.arrayContaining(browserRules));
  }
});

test("no-chrome is passed only when the help probe offers it", () => {
  for (const [help, expected] of [["--no-chrome", true], ["--chrome", false], ["", false]] as const) {
    const spawn = (() => ({ status: 0, stdout: help })) as any;
    const runtime = new ClaudeRuntime(spawn);
    const opts = { bin: "claude", model: MODEL, cwd: "/tmp/x", prompt: "" };
    expect(runtime.interactiveCommand(opts).args.includes("--no-chrome")).toBe(expected);
    expect((runtime as any).buildCmd(opts).includes("--no-chrome")).toBe(expected);
    expect(runtime.interactiveCommand({ ...opts, enableChrome: true }).args).not.toContain("--no-chrome");
  }
});
