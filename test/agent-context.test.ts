import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userGuidanceSection } from "../src/context/user-guidance";
import * as store from "../src/artifacts/store";
import { buildAgentContext } from "../src/context/build";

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
      buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", kind });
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
      buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", kind });
      expect(written).toContain("no network access");
      expect(written).toContain("Only your worktree is writable");
      expect(written.indexOf("## Coordination")).toBeLessThan(written.indexOf("## Sandbox"));
      expect(written.indexOf("## Sandbox")).toBeLessThan(written.indexOf("## Finishing up"));
    }
  } finally { writer.mockRestore(); }
});

test("Claude lists allowed hosts and writable paths without exposing read paths", () => {
  let written = "";
  const writer = spyOn(store, "writeContextFile").mockImplementation((_sessionId, _name, body) => { written = body; return "/dev/null"; });
  try {
    buildAgentContext({ sessionId: "test", agentId: "test", projectName: "test", runtime: "claude", sandbox: {
      allowedDomains: ["registry.example", "gems.example"], readPaths: ["/secret/credentials"], writePaths: ["/gem/cache"],
    }, gitPaths: { readPaths: ["/repo/.git"], writePaths: ["/repo/.git/objects"] } });
    expect(written).toContain("registry.example, gems.example");
    expect(written).toContain("Writable outside your worktree: /gem/cache.");
    expect(written).toContain("git metadata is writable");
    expect(written).not.toContain("/repo/.git/objects");
    expect(written).not.toContain("/secret/credentials");
    expect(written).toContain("blocked by the Tack agent sandbox");
  } finally { writer.mockRestore(); }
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
