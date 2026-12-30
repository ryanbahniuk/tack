import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveAgentSandbox, loadConfig } from "../src/config/load";
import { resolveSandboxPaths } from "../src/config/sandbox-paths";
import { AgentSandboxSchema, DEFAULT_UNSANDBOXED_COMMANDS, ConfigSchema } from "../src/config/schema";
import { agentSandboxSettings, ClaudeRuntime, plantableHookPaths } from "../src/runtimes/claude";
import { codexSandboxFlags, CodexRuntime } from "../src/runtimes/codex";
import type { RunOptions } from "../src/runtimes/types";
import { CONFIG_PATH, DB_PATH } from "../src/paths";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function configFile(src: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-sandbox-")));
  dirs.push(dir);
  const path = join(dir, "config.ts");
  writeFileSync(path, src);
  return path;
}

const CONFIG = (extra: string) => `export default {
  models: [{ key: "a", provider: "p", name: "A", version: "1", runtime: "claude", id: "a" }],
  roles: { supervisor: "a", agent: "a", summary: "a" },
  personas: [{ name: "monitor", description: "Monitor", model: "a", runtime: "claude", permissions: {} }, { name: "fixer", description: "Fix", model: "a", runtime: "claude", permissions: { access: "write" } }],
  ${extra}
};
`;

const model = { key: "a", provider: "p", name: "A", version: "1", runtime: "claude" as const, id: "a" };
const codexModel = { ...model, runtime: "codex" as const, id: "gpt" };
const base: RunOptions = { bin: "x", cwd: "/w", prompt: "Go", model, logPath: "/tmp/log" };
const argv = (runtime: object, opts: RunOptions) => (runtime as { buildCmd(o: RunOptions): string[] }).buildCmd(opts);
const settingsArg = (cmd: string[]) => JSON.parse(cmd[cmd.indexOf("--settings") + 1]!);
const humanAddDirs = (cmd: string[]) => cmd.filter((arg, i) => cmd[i - 1] === "--add-dir" && arg !== base.cwd);

const RUBY = {
  allowedDomains: ["*.jfrog.io", "rubygems.org"],
  readPaths: ["/h/.rbenv", "/h/.bundle"],
  writePaths: ["/h/.rbenv/versions", "/h/.gem"],
};

describe("agentSandbox config", () => {
  test("each list defaults to empty", () => {
    const parsed = ConfigSchema.parse({ roles: { agent: "x", supervisor: "x", summary: "x" }, agentSandbox: {} });
    expect(parsed.agentSandbox).toEqual({ allowedDomains: [], readPaths: [], writePaths: [] });
  });

  test("no block anywhere yields no sandbox allowances", async () => {
    const config = await loadConfig(configFile(CONFIG(`projects: [{ name: "p", path: "/p", description: "P." }],`)));
    expect(config.agentSandbox).toBeUndefined();
    expect(effectiveAgentSandbox(config, "p")?.unsandboxedCommands).toEqual(DEFAULT_UNSANDBOXED_COMMANDS);
  });

  test("all-empty blocks yield no sandbox allowances", async () => {
    const config = await loadConfig(configFile(CONFIG(`agentSandbox: {},
  projects: [{ name: "p", path: "/p", description: "P.", agentSandbox: { readPaths: [] } }],`)));
    expect(effectiveAgentSandbox(config, "p")?.unsandboxedCommands).toEqual(DEFAULT_UNSANDBOXED_COMMANDS);
  });

  test("effective sandbox is the de-duplicated union of global and project blocks, home-expanded", async () => {
    const config = await loadConfig(configFile(CONFIG(`agentSandbox: { allowedDomains: ["rubygems.org"], readPaths: ["~/.bundle"], writePaths: ["~/.gem"] },
  projects: [
    { name: "p", path: "/p", description: "P.", agentSandbox: { allowedDomains: ["*.jfrog.io", "rubygems.org"], readPaths: ["~/.rbenv", "~/.bundle"] } },
    { name: "q", path: "/q", description: "Q." },
  ],`)));
    const home = homedir();
    expect(effectiveAgentSandbox(config, "p")).toEqual({
      unsandboxedCommands: DEFAULT_UNSANDBOXED_COMMANDS,
      allowedDomains: ["rubygems.org", "*.jfrog.io"],
      readPaths: [join(home, ".bundle"), join(home, ".rbenv")],
      writePaths: [join(home, ".gem")],
    });
    expect(effectiveAgentSandbox(config, "q")).toEqual({
      unsandboxedCommands: DEFAULT_UNSANDBOXED_COMMANDS,
      allowedDomains: ["rubygems.org"],
      readPaths: [join(home, ".bundle")],
      writePaths: [join(home, ".gem")],
    });
  });

  test("allowLocalBinding is on when the global or project block sets it", async () => {
    const load = (global: string, project: string) => loadConfig(configFile(CONFIG(`agentSandbox: { ${global} },
  projects: [{ name: "p", path: "/p", description: "P.", agentSandbox: { ${project} } }],`)));
    const on = "allowLocalBinding: true";
    const off = "allowLocalBinding: false";
    for (const [global, project] of [[on, off], [off, on], ["", on]] as const) {
      const sandbox = effectiveAgentSandbox(await load(global, project), "p");
      expect(sandbox?.allowLocalBinding).toBe(true);
      expect(resolveSandboxPaths({ ...sandbox!, unsandboxedCommands: [] }).sandbox?.allowLocalBinding).toBe(true);
    }
    expect(effectiveAgentSandbox(await load(off, ""), "p")).not.toHaveProperty("allowLocalBinding");
  });

  test("allowLocalBinding accepts only a boolean", () => {
    expect(AgentSandboxSchema.safeParse({ allowLocalBinding: "true" }).success).toBe(false);
  });

  test("a project-only block applies to that project alone", async () => {
    const config = await loadConfig(configFile(CONFIG(`projects: [
    { name: "p", path: "/p", description: "P.", agentSandbox: { writePaths: ["/opt/gems"] } },
    { name: "q", path: "/q", description: "Q." },
  ],`)));
    expect(effectiveAgentSandbox(config, "p")).toEqual({ allowedDomains: [], readPaths: [], writePaths: ["/opt/gems"], unsandboxedCommands: DEFAULT_UNSANDBOXED_COMMANDS });
    expect(effectiveAgentSandbox(config, "q")?.unsandboxedCommands).toEqual(DEFAULT_UNSANDBOXED_COMMANDS);
  });
});

const GIT = { humanPaths: { readPaths: [], writePaths: [] }, allowedDomains: [], readPaths: ["/repo/.git"], writePaths: ["/repo/.git/worktrees/worker", "/repo/.git/objects", "/repo/.git/refs", "/repo/.git/logs"] };

describe("claude worktree agent sandbox settings", () => {
  const denied = [CONFIG_PATH, DB_PATH];
  const deniedTools = denied.flatMap((path) => [`Read(/${path})`, `Edit(/${path})`]);
  const hookWrites = plantableHookPaths(base.cwd);
  const hookEdits = ["Edit(//w/.grok/hooks/**)", "Edit(//w/.claude/settings.json)", "Edit(//w/.claude/settings.local.json)"];
  const DEFAULT = JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyRead: denied, denyWrite: [...denied, ...hookWrites] } }, permissions: { blockReadsOutsideWorkingDirectories: true, deny: [...deniedTools, ...hookEdits] } });

  test("argv is byte-for-byte the default without allowances", () => {
    const plain = argv(new ClaudeRuntime(), base);
    expect(settingsArg(plain)).toEqual(JSON.parse(DEFAULT));
    expect(plain[plain.indexOf("--settings") + 1]).toBe(DEFAULT);
    expect(argv(new ClaudeRuntime(), { ...base, sandbox: { allowedDomains: [], readPaths: [], writePaths: [] } })).toEqual(plain);
  });

  test("allowances merge into the sandbox blob while the hard gates stay", () => {
    expect(settingsArg(argv(new ClaudeRuntime(), { ...base, sandbox: RUBY }))).toEqual({
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        network: { allowedDomains: ["*.jfrog.io", "rubygems.org"] },
        filesystem: {
          allowRead: ["/h/.rbenv", "/h/.bundle", "/h/.rbenv/versions", "/h/.gem"],
          allowWrite: ["/h/.rbenv/versions", "/h/.gem"],
          denyRead: denied,
          denyWrite: [...denied, "/h/.bundle", ...hookWrites],
        },
      },
      permissions: { blockReadsOutsideWorkingDirectories: true, deny: [...deniedTools, "Edit(//h/.bundle/**)", ...hookEdits] },
    });
  });

  test("linked worktree Git paths reach settings without weakening hard gates", () => {
    const settings = settingsArg(argv(new ClaudeRuntime(), { ...base, sandbox: GIT }));
    expect(settings.sandbox).toEqual({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { allowRead: [...GIT.readPaths, ...GIT.writePaths], allowWrite: GIT.writePaths, denyRead: denied, denyWrite: [...denied, ...hookWrites] } });
    expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
  });

  test("human read and write paths become add-dirs while worktree Git grants stay out", () => {
    const sandbox = {
      ...RUBY, humanPaths: RUBY,
      readPaths: [...RUBY.readPaths, ...GIT.readPaths],
      writePaths: [...RUBY.writePaths, ...GIT.writePaths],
    };
    const cmd = argv(new ClaudeRuntime(), { ...base, sandbox });
    expect(humanAddDirs(cmd)).toEqual(["/h/.bundle", ...RUBY.writePaths]);
    expect(settingsArg(cmd).sandbox.filesystem.allowRead).toContain(GIT.readPaths[0]);
    expect(settingsArg(cmd).permissions.deny).toEqual([...deniedTools, "Edit(//h/.bundle/**)", ...hookEdits]);
    const gitOnly = argv(new ClaudeRuntime(), { ...base, sandbox: GIT });
    expect(humanAddDirs(gitOnly)).toEqual([]);
    expect(settingsArg(gitOnly).permissions.deny).toEqual([...deniedTools, ...hookEdits]);
    expect(settingsArg(gitOnly).sandbox.filesystem.denyWrite).toEqual([...denied, ...hookWrites]);
  });

  test("a read-only parent stays allowRead-only while nested write paths and independent read paths become add-dirs", () => {
    const sandbox = { allowedDomains: [], readPaths: ["/h/.rbenv", "/h/.nvm"], writePaths: ["/h/.rbenv/versions"] };
    const cmd = argv(new ClaudeRuntime(), { ...base, sandbox });
    expect(humanAddDirs(cmd)).toEqual(["/h/.nvm", "/h/.rbenv/versions"]);
    const settings = settingsArg(cmd);
    expect(settings.permissions.deny).toEqual([...deniedTools, "Edit(//h/.nvm/**)", ...hookEdits]);
    expect(settings.sandbox.filesystem).toEqual({
      allowRead: ["/h/.rbenv", "/h/.nvm", "/h/.rbenv/versions"],
      allowWrite: ["/h/.rbenv/versions"],
      denyRead: denied,
      denyWrite: [...denied, "/h/.nvm", ...hookWrites],
    });
  });

  test("a read covered by a write root remains an add-dir even if it contains another write path", () => {
    const sandbox = { allowedDomains: [], readPaths: ["/h/cache/", "/h/cache/nested", "/h/caches"], writePaths: ["/h/cache", "/h/cache/nested/gems"] };
    const cmd = argv(new ClaudeRuntime(), { ...base, sandbox });
    expect(humanAddDirs(cmd)).toEqual([...sandbox.readPaths, ...sandbox.writePaths]);
    expect(settingsArg(cmd).permissions.deny).toEqual([...deniedTools, "Edit(//h/caches/**)", ...hookEdits]);
    expect(settingsArg(cmd).sandbox.filesystem.denyWrite).toEqual([...denied, "/h/caches", ...hookWrites]);
  });

  test("read-only paths get absolute Edit denies and sandbox denyWrite without allowWrite", () => {
    const sandbox = { allowedDomains: [], readPaths: ["/h/.bundle", "/h/Library/Application Support/tool/"], writePaths: [] };
    const cmd = argv(new ClaudeRuntime(), { ...base, sandbox });
    expect(humanAddDirs(cmd)).toEqual(sandbox.readPaths);
    expect(settingsArg(cmd).permissions.deny).toEqual([...deniedTools, "Edit(//h/.bundle/**)", "Edit(//h/Library/Application Support/tool/**)", ...hookEdits]);
    expect(settingsArg(cmd).sandbox.filesystem).toEqual({ allowRead: sandbox.readPaths, denyRead: denied, denyWrite: [...denied, ...sandbox.readPaths, ...hookWrites] });
  });

  test("write paths and reads at or below them receive no write deny", () => {
    const sandbox = { allowedDomains: [], readPaths: ["/h/cache", "/h/cache/gems", "/h/caches"], writePaths: ["/h/cache/", "/h/write-only"] };
    const settings = settingsArg(argv(new ClaudeRuntime(), { ...base, sandbox }));
    expect(settings.permissions.deny).toEqual([...deniedTools, "Edit(//h/caches/**)", ...hookEdits]);
    expect(settings.sandbox.filesystem.denyWrite).toEqual([...denied, "/h/caches", ...hookWrites]);
    expect(settings.sandbox.filesystem.allowWrite).toEqual(sandbox.writePaths);
    const writableOnly = settingsArg(argv(new ClaudeRuntime(), { ...base, sandbox: { ...sandbox, readPaths: ["/h/cache", "/h/cache/gems"] } }));
    expect(writableOnly.permissions.deny).toEqual([...deniedTools, ...hookEdits]);
    expect(writableOnly.sandbox.filesystem.denyWrite).toEqual([...denied, ...hookWrites]);
  });

  test("domains alone add only the network allowlist", () => {
    expect(agentSandboxSettings({ allowedDomains: ["rubygems.org"], readPaths: [], writePaths: [] }).sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: ["rubygems.org"] },
      filesystem: { denyRead: denied, denyWrite: denied },
    } as any);
  });

  test("allowLocalBinding opens localhost without touching anything else", () => {
    const empty = { allowedDomains: [], readPaths: [], writePaths: [] };
    expect(agentSandboxSettings({ ...empty, allowLocalBinding: true }).sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      network: { allowLocalBinding: true },
      filesystem: { denyRead: denied, denyWrite: denied },
    } as any);
    expect(agentSandboxSettings({ ...RUBY, allowLocalBinding: true }).sandbox).toMatchObject({
      network: { allowedDomains: RUBY.allowedDomains, allowLocalBinding: true },
    });
    expect(agentSandboxSettings({ ...RUBY, allowLocalBinding: false })).toEqual(agentSandboxSettings(RUBY));
    expect(agentSandboxSettings({ ...empty, allowLocalBinding: false })).toEqual(agentSandboxSettings(empty));
  });

  test("read-only runs never carry the agent sandbox", () => {
    const cmd = argv(new ClaudeRuntime(), { ...base, readOnly: true, sandbox: RUBY });
    expect(cmd).not.toContain("--settings");
    expect(humanAddDirs(cmd)).toEqual([]);
    const agent = argv(new ClaudeRuntime(), { ...base, readOnly: true, agentSandbox: true });
    expect(settingsArg(agent).sandbox.filesystem).toEqual({ denyRead: denied, denyWrite: denied });
  });
});

describe("codex worktree agent sandbox flags", () => {
  const opts: RunOptions = { ...base, model: codexModel };

  test("no allowances add no flags", () => {
    expect(codexSandboxFlags(undefined)).toEqual([]);
    expect(codexSandboxFlags({ allowedDomains: [], readPaths: ["/h/.rbenv"], writePaths: [] })).toEqual([]);
    expect(argv(new CodexRuntime(), { ...opts, sandbox: { allowedDomains: [], readPaths: [], writePaths: [] } }))
      .toEqual(argv(new CodexRuntime(), opts));
  });

  test("write paths become add-dirs and any domain turns on workspace-write network access", () => {
    expect(codexSandboxFlags(RUBY)).toEqual([
      "--add-dir", "/h/.rbenv/versions",
      "--add-dir", "/h/.gem",
      "-c", "sandbox_workspace_write.network_access=true",
    ]);
    const cmd = argv(new CodexRuntime(), { ...opts, sandbox: RUBY });
    expect(cmd.slice(0, 8)).toEqual(["x", "exec", "--json", "--skip-git-repo-check", "-m", "gpt", "--approve-for-me", "--add-dir"]);
    expect(cmd).not.toContain("/h/.bundle");
  });

  test("linked worktree Git write paths become add-dir arguments", () => {
    const cmd = argv(new CodexRuntime(), { ...opts, sandbox: GIT });
    for (const path of GIT.writePaths) expect(cmd.slice(cmd.indexOf(path) - 1, cmd.indexOf(path) + 1)).toEqual(["--add-dir", path]);
    expect(cmd).not.toContain(GIT.readPaths[0]!);
  });

  test("on resume the allowances precede the subcommand", () => {
    const cmd = argv(new CodexRuntime(), { ...opts, resume: true, sessionRef: "ref", sandbox: RUBY });
    const resume = cmd.indexOf("resume");
    expect(cmd.slice(resume)).toEqual(["resume", "ref", "Go"]);
    expect(cmd.indexOf("sandbox_workspace_write.network_access=true")).toBeLessThan(resume);
    expect(cmd.lastIndexOf("--add-dir")).toBeLessThan(resume);
  });

  test("read-only runs ignore allowances", () => {
    const ro = { ...opts, readOnly: true };
    expect(argv(new CodexRuntime(), { ...ro, sandbox: RUBY })).toEqual(argv(new CodexRuntime(), ro));
  });
});

describe("glob sandbox paths at agent launch", () => {
  function versions(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tack-rbenv-")));
    dirs.push(root);
    for (const v of ["3.2.2/lib/ruby/gems/3.2.0", "3.3.0/lib/ruby/gems/3.3.0"]) mkdirSync(join(root, "versions", v), { recursive: true });
    return root;
  }

  test("project and top-level blocks are unioned, then each glob expands", async () => {
    const root = versions();
    const config = await loadConfig(configFile(CONFIG(`agentSandbox: { writePaths: ["${root}/versions/*/lib/ruby/gems/*", "/h/.bundle"] },
  projects: [{ name: "p", path: "/p", description: "P.", agentSandbox: { readPaths: ["${root}/versions/3.3.*"], writePaths: ["/h/.bundle", "${root}/nodenv/*"] } }],`)));
    expect(resolveSandboxPaths(effectiveAgentSandbox(config, "p"))).toEqual({
      sandbox: {
        unsandboxedCommands: DEFAULT_UNSANDBOXED_COMMANDS,
        allowedDomains: [],
        readPaths: [`${root}/versions/3.3.0`],
        writePaths: [`${root}/versions/3.2.2/lib/ruby/gems/3.2.0`, `${root}/versions/3.3.0/lib/ruby/gems/3.3.0`, "/h/.bundle"],
      },
      unmatched: [`${root}/nodenv/*`],
      tooBroad: [],
      redundant: [],
    });
  });

  test("a glob writePath reaches codex --add-dir and claude allowWrite as concrete paths, never the pattern", () => {
    const root = versions();
    const pattern = `${root}/versions/*/lib/ruby/gems/*`;
    const { sandbox } = resolveSandboxPaths({ allowedDomains: [], readPaths: [`${root}/versions/*`], writePaths: [pattern] });
    const gems = [`${root}/versions/3.2.2/lib/ruby/gems/3.2.0`, `${root}/versions/3.3.0/lib/ruby/gems/3.3.0`];

    const codex = argv(new CodexRuntime(), { ...base, model: codexModel, sandbox });
    expect(codexSandboxFlags(sandbox)).toEqual(gems.flatMap((g) => ["--add-dir", g]));
    expect(codex.join(" ")).not.toContain("*");

    const claude = argv(new ClaudeRuntime(), { ...base, sandbox });
    expect(settingsArg(claude).sandbox.filesystem).toEqual({
      allowRead: [`${root}/versions/3.2.2`, `${root}/versions/3.3.0`, ...gems],
      allowWrite: gems,
      denyRead: [CONFIG_PATH, DB_PATH],
      denyWrite: [CONFIG_PATH, DB_PATH, ...plantableHookPaths(base.cwd)],
    });
    expect(humanAddDirs(claude)).toEqual(gems);
    expect(settingsArg(claude).permissions.deny).toEqual([
      ...[CONFIG_PATH, DB_PATH].flatMap((path) => [`Read(/${path})`, `Edit(/${path})`]),
      "Edit(//w/.grok/hooks/**)", "Edit(//w/.claude/settings.json)", "Edit(//w/.claude/settings.local.json)",
    ]);
  });
});

test("installer overrides replace defaults and project commands extend them", async () => {
  const config = await loadConfig(configFile(CONFIG(`agentSandbox: { unsandboxedCommands: ["bundle install"] }, projects: [{ name: "p", path: "/p", description: "P", agentSandbox: { unsandboxedCommands: ["bundle install", "npm ci"] } }]`)));
  expect(effectiveAgentSandbox(config, "p")?.unsandboxedCommands).toEqual(["bundle install", "npm ci"]);
  config.agentSandbox!.unsandboxedCommands = [];
  expect(effectiveAgentSandbox(config, "none")?.unsandboxedCommands).toEqual([]);
});

test("Claude expands only plain subcommands and retains all hard gates", () => {
  const empty = { allowedDomains: [], readPaths: [], writePaths: [] };
  expect(agentSandboxSettings({ ...empty, unsandboxedCommands: [] })).toEqual(agentSandboxSettings());
  const settings = agentSandboxSettings({ ...empty, unsandboxedCommands: ["bundle install", "bundle install *", "npm ci *"] }) as any;
  expect(settings.sandbox.excludedCommands).toEqual(["bundle install", "bundle install *", "npm ci *"]);
  expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
  expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
  for (const command of ["bin/rails generate", "bin/rails db:migrate", "bin/rails db:rollback"]) expect(DEFAULT_UNSANDBOXED_COMMANDS).toContain(command);
  const defaults = (agentSandboxSettings({ ...empty, unsandboxedCommands: DEFAULT_UNSANDBOXED_COMMANDS }) as any).sandbox.excludedCommands as string[];
  for (const command of ["bin/rails generate", "bin/rails db:migrate", "bin/rails db:rollback"]) expect(defaults).toContain(command);
  expect(defaults.every((c) => !/^(bundle exec|npm run|bun test|bun run)( |$)/.test(c) && c.includes(" "))).toBe(true);
});
