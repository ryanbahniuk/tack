import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userGuidanceSection } from "../src/context/user-guidance";
import * as store from "../src/artifacts/store";
import { buildAgentContext } from "../src/context/build";
import { CREDENTIAL_DENY } from "../src/runtimes/grok";

test("personal guidance is last for every agent kind and absent when missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-agent-guidance-"));
  const path = join(dir, "AGENTS.md");
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => {
    written = body;
    return "/dev/null";
  });
  try {
    for (const kind of ["agent", "pr_fix", "review"] as const) {
      const parts = { sessionId: "test", agentId: "test", projectName: "test", kind };
      buildAgentContext(parts, path);
      expect(written).not.toContain("## Your personal guidance");
      writeFileSync(path, "Personal preference");
      buildAgentContext(parts, path);
      expect(written.endsWith(userGuidanceSection(path) + "\n")).toBe(true);
      expect(written.indexOf("## Finishing up")).toBeLessThan(written.indexOf("## Your personal guidance"));
      rmSync(path);
    }
  } finally {
    writer.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("working agents must never bypass signing; reviewers do not commit", () => {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try {
    for (const kind of ["agent", "pr_fix", "review"] as const) {
      buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", review: kind === "review", prFix: kind === "pr_fix" });
      if (kind === "review") expect(written).not.toContain("never bypass");
      else for (const rule of ["never bypass", "--no-gpg-sign", "commit.gpgsign=false", "gpg.format=…", "git config", "GIT_CONFIG_*", "in-progress merge"]) expect(written).toContain(rule);
    }
  } finally { writer.mockRestore(); }
});

test("every agent kind sees the default sandbox between coordination and finishing", () => {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try {
    for (const kind of ["agent", "pr_fix", "review"] as const) {
      buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", review: kind === "review", prFix: kind === "pr_fix" });
      expect(written).toContain("no network access");
      expect(written).toContain("Only your worktree is writable");
      expect(written.indexOf("## Coordination")).toBeLessThan(written.indexOf("## Sandbox"));
      expect(written.indexOf("## Sandbox")).toBeLessThan(written.indexOf("## Finishing up"));
    }
  } finally { writer.mockRestore(); }
});

test("configured boot reserves running the app for humans and screenshots for every agent kind", () => {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try {
    for (const kind of ["agent", "pr_fix", "review"] as const) {
      const parts = { sessionId: "test", agentId: "test", projectName: "test", kind };
      buildAgentContext({ ...parts, bootConfigured: true });
      const configured = written;
      expect(configured.indexOf("## Sandbox")).toBeLessThan(configured.indexOf("## Running the app"));
      expect(configured.indexOf("## Running the app")).toBeLessThan(configured.indexOf("## Finishing up"));
      for (const phrase of ["manual testing", "screenshot sessions", "Don't start the app", "dev servers", "app servers", "background workers", "`docker compose up`", "boot commands", "Don't open it in a browser", "Don't stop, restart or call it", "tests, type checks and linters", "final message", "screenshots"]) expect(configured).toContain(phrase);
      buildAgentContext({ ...parts, bootConfigured: false });
      const disabled = written;
      expect(disabled).not.toContain("## Running the app");
      buildAgentContext(parts);
      expect(written).toBe(disabled);
      expect(configured.replace(/\n\n## Running the app[\s\S]*?(?=\n\n## Finishing up)/, "")).toBe(disabled);
    }
  } finally { writer.mockRestore(); }
});

test("Claude lists allowed hosts, writable paths and readable paths (reads plus writes) with subtree coverage", () => {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try {
    buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", runtime: "claude", sandbox: {
      allowedDomains: ["registry.example", "gems.example"], readPaths: ["/h/.rbenv"], writePaths: ["/gem/cache"],
    }, gitPaths: { readPaths: ["/repo/.git"], writePaths: ["/repo/.git/objects"] } });
    expect(written).toContain("registry.example, gems.example");
    expect(written).toContain("Writable outside your worktree: /gem/cache.");
    expect(written).toContain("Readable outside your worktree: /h/.rbenv, /gem/cache. A directory grants its whole subtree");
    expect(written).toContain("git metadata is writable");
    expect(written).not.toContain("/repo/.git");
    expect(written).toContain("blocked by the Tack agent sandbox");
  } finally { writer.mockRestore(); }
});

function sandboxSection(parts: Partial<Parameters<typeof buildAgentContext>[0]>): string {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try {
    buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", ...parts });
  } finally { writer.mockRestore(); }
  return written.split("## Sandbox")[1]!.split("\n## ")[0]!;
}

const managedDeny = { pattern: "/**/*.pem", source: "/Library/Application Support/ClaudeCode/managed-settings.json" };

test("Claude lists Claude Code read denies with sources and says readPaths can't lift them", () => {
  const section = sandboxSection({ runtime: "claude", claudeReadDenies: [managedDeny, { pattern: "/h/.aws", source: "/h/.claude/settings.json" }] });
  expect(section).toContain("Claude Code settings outside Tack and override `agentSandbox`");
  expect(section).toContain("- `/**/*.pem` (/Library/Application Support/ClaudeCode/managed-settings.json)");
  expect(section).toContain("- `/h/.aws` (/h/.claude/settings.json)");
  expect(section).toContain("can't be fixed with `readPaths`");
  expect(section).toContain("name the rule and the path it blocked");
  expect(section).toContain("do not ask for a `readPaths` entry");
});

test("Claude without any read denies gets no deny list", () => {
  expect(sandboxSection({ runtime: "claude", claudeReadDenies: [] })).not.toContain("Claude Code read deny rules");
});

test("Grok lists Tack's own credential denies, not Claude Code's", () => {
  const section = sandboxSection({ runtime: "grok", platform: "linux", claudeReadDenies: [managedDeny] });
  for (const p of CREDENTIAL_DENY) expect(section).toContain(`- \`${p}\``);
  expect(section).toContain("can't be fixed with `readPaths`");
  expect(section).not.toContain("managed-settings.json");
});

test("Codex gets no deny list", () => {
  const section = sandboxSection({ runtime: "codex", claudeReadDenies: [managedDeny] });
  expect(section).not.toContain("Claude Code read deny rules");
  expect(section).not.toContain("~/.ssh");
});

test("Codex enables network access for all hosts when a domain is allowed", () => {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try {
    buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", runtime: "codex", sandbox: {
      allowedDomains: ["registry.example"], readPaths: [], writePaths: [],
    } });
    expect(written).toContain("Network access is on for all hosts");
  } finally { writer.mockRestore(); }
});

test("Grok on macOS always has network, since grok can't restrict it there", () => {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try {
    buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", runtime: "grok", platform: "darwin" });
    expect(written).toContain("Network access is on for all hosts");
    expect(written).not.toContain("There is no network access");
  } finally { writer.mockRestore(); }
});

test("Grok on Linux has no network without allowed domains and all hosts with any", () => {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try {
    buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", runtime: "grok", platform: "linux" });
    expect(written).toContain("There is no network access");
    buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", runtime: "grok", platform: "linux", sandbox: {
      allowedDomains: ["registry.example"], readPaths: [], writePaths: [],
    } });
    expect(written).toContain("Network access is on for all hosts");
    expect(written).not.toContain("registry.example");
  } finally { writer.mockRestore(); }
});

test("Claude context identifies installers, blocked TLS and readable working directories", () => {
  const section = sandboxSection({ runtime: "claude", sandbox: { allowedDomains: [], readPaths: ["/certs"], writePaths: [], unsandboxedCommands: ["bundle install"] }, tlsTrustBlocked: [{ envVar: "SSL_CERT_FILE", path: "/certs/ca.pem", pattern: "**/*.pem", source: "policy" }] });
  expect(section).toContain("`bundle install`");
  expect(section).toContain("no other way out");
  for (const phrase of ["Readable paths are working directories", "visible to Read/Grep/Glob", "nameable in Bash", "Read-only paths reject writes", "writePaths also allow writes from the edit tools", "Read-only roots containing writePaths keep sandbox allowRead only"]) expect(section).toContain(phrase);
  expect(section).not.toContain("Read/Grep/Glob only see the worktree");
  expect(section).toContain("SSL_CERT_FILE: /certs/ca.pem, rule **/*.pem (policy)");
  expect(section).toContain("Do not retry");
  expect(section).toContain("Never copy or rename");
  expect(sandboxSection({ runtime: "codex", tlsTrustBlocked: [{ envVar: "SSL_CERT_FILE", path: "/certs/ca.pem", pattern: "**/*.pem", source: "policy" }] })).not.toContain("SSL_CERT_FILE");
});

test("Claude sandbox explains run_task, Bun and unreadable PATH tools", () => {
  const sandbox = { allowedDomains: [], readPaths: [], writePaths: [], unsandboxedCommands: ["bundle update"] };
  const section = sandboxSection({ runtime: "claude", sandbox, pathUnreadable: ["/home/me/.nvm/bin"] });
  for (const phrase of ["`run_task`", "plain command", "exact command and output", "CouldntReadCurrentDirectory", "Do not retry", "/home/me/.nvm/bin"]) expect(section).toContain(phrase);
  const noInstallers = sandboxSection({ runtime: "claude", sandbox: { ...sandbox, unsandboxedCommands: [] } });
  expect(noInstallers).not.toContain("`tack` tool `run_task`");
  expect(noInstallers).toContain("CouldntReadCurrentDirectory");
  const codex = sandboxSection({ runtime: "codex", sandbox, pathUnreadable: ["/home/me/.nvm/bin"] });
  for (const phrase of ["one bare command", "CouldntReadCurrentDirectory", "/home/me/.nvm/bin"]) expect(codex).not.toContain(phrase);
});


test("every runtime and working agent kind uses run_task for dependency resolution", () => {
  for (const runtime of ["claude", "codex", "grok"] as const) {
    for (const kind of ["agent", "pr_fix", "review"] as const) {
      const section = sandboxSection({ runtime, kind, sandbox: { allowedDomains: [], readPaths: [], writePaths: [], unsandboxedCommands: ["bundle update"] } });
      for (const phrase of ["`bundle update`", "`tack` tool `run_task`", "plain command", "Don't run them through Bash", "exact command and output"]) expect(section).toContain(phrase);
      expect(section).not.toContain("one bare command");
    }
  }
});

test("Rails read-deny guidance is Claude-only", () => {
  const claude = sandboxSection({ runtime: "claude" });
  for (const phrase of ["/**/credentials/**", "bin/rails generate migration", "bin/rails db:migrate", "Never hand-write", "unsandboxedCommands"]) expect(claude).toContain(phrase);
  expect(sandboxSection({ runtime: "codex" })).not.toContain("Frameworks such as Rails");
});

function contextFor(parts: Partial<Parameters<typeof buildAgentContext>[0]>): string {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try { buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", ...parts }); } finally { writer.mockRestore(); }
  return written;
}

test("sandbox says where checks run depending on listed run_task commands", () => {
  const empty = "`run_task` has no allowed commands in this project, so run tests, typecheck and lint in your own shell.";
  const sandbox = { allowedDomains: [], readPaths: [], writePaths: [] };
  for (const runtime of ["claude", "codex"] as const) {
    for (const unsandboxedCommands of [undefined, []]) {
      expect(sandboxSection({ runtime, sandbox: { ...sandbox, ...(unsandboxedCommands ? { unsandboxedCommands } : {}) } })).toContain(empty);
    }
    const listed = sandboxSection({ runtime, sandbox: { ...sandbox, unsandboxedCommands: ["bundle update"] } });
    expect(listed).toContain("Commands not listed run in your own shell.");
    expect(listed).not.toContain("has no allowed commands");
  }
});

test("finishing up forbids discarding work for workers and PR fixes but not reviews", () => {
  const rule = "Never revert, delete or stash work you've written to leave a clean tree.";
  expect(contextFor({})).toContain(rule);
  expect(contextFor({})).toContain("what couldn't be verified");
  expect(contextFor({ prFix: true })).toContain(rule);
  expect(contextFor({ review: true, persona: { name: "reviewer", description: "Reviews." }, reviewedAgent: { id: "agt_x", branch: "b", base: "main" } })).not.toContain(rule);
});

test("fixer context includes the configured persona description", () => {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try {
    buildAgentContext({ sessionId: "s", agentId: "a", projectName: "p", prFix: true, persona: { name: "fixer", description: "Resolve feedback carefully." } });
    expect(written).toContain("## Your persona\n\nResolve feedback carefully.");
  } finally { writer.mockRestore(); }
});
