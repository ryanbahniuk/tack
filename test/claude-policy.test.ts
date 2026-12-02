import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeReadDenies, managedSettingsDir } from "../src/config/claude-policy";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, unknown>): { managedDir: string; home: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tack-claude-policy-")));
  dirs.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), typeof body === "string" ? body : JSON.stringify(body));
  }
  return { managedDir: join(root, "managed"), home: join(root, "home") };
}

describe("claudeReadDenies", () => {
  test("collects Read denies and sandbox denyRead from managed, managed-settings.d (sorted), then user settings", () => {
    const { managedDir, home } = fixture({
      "managed/managed-settings.json": { permissions: { deny: ["Read(//**/*.pem)", "Read(//**/.env)"] } },
      "managed/managed-settings.d/20-b.json": { sandbox: { filesystem: { denyRead: ["//secrets/b"] } } },
      "managed/managed-settings.d/10-a.json": { permissions: { deny: ["Read(~/.aws/**)"] } },
      "managed/managed-settings.d/notes.txt": "Read(//ignored)",
      "home/.claude/settings.json": { permissions: { deny: ["Read(**/*.key)"] } },
    });
    expect(claudeReadDenies({ managedDir, home })).toEqual([
      { pattern: "/**/*.pem", source: join(managedDir, "managed-settings.json") },
      { pattern: "/**/.env", source: join(managedDir, "managed-settings.json") },
      { pattern: `${home}/.aws/**`, source: join(managedDir, "managed-settings.d", "10-a.json") },
      { pattern: "/secrets/b", source: join(managedDir, "managed-settings.d", "20-b.json") },
      { pattern: "**/*.key", source: join(home, ".claude", "settings.json") },
    ]);
  });

  test("non-Read denies, allow rules and non-string entries are ignored", () => {
    const { managedDir, home } = fixture({
      "managed/managed-settings.json": {
        permissions: { deny: ["Bash(curl:*)", "WebFetch", "Edit(//etc/**)", "Read", 42, "Read(//x)"], allow: ["Read(//y)"] },
        sandbox: { filesystem: { denyRead: "not-an-array", allowRead: ["//z"] } },
      },
    });
    expect(claudeReadDenies({ managedDir, home }).map((d) => d.pattern)).toEqual(["/x"]);
  });

  test("missing, malformed and wrongly shaped files are skipped without throwing", () => {
    const { managedDir, home } = fixture({
      "managed/managed-settings.json": "{ not json",
      "managed/managed-settings.d/a.json": "[]",
      "managed/managed-settings.d/b.json": "null",
      "managed/managed-settings.d/c.json": { permissions: { deny: ["Read(//ok)"] } },
    });
    expect(claudeReadDenies({ managedDir, home })).toEqual([{ pattern: "/ok", source: join(managedDir, "managed-settings.d", "c.json") }]);
    expect(claudeReadDenies({ managedDir: "/definitely/not/here", home: "/nor/here" })).toEqual([]);
  });

  test("secrets elsewhere in the settings never appear in the output", () => {
    const { managedDir, home } = fixture({
      "managed/managed-settings.json": {
        env: { ANTHROPIC_API_KEY: "sk-managed-secret" },
        apiKeyHelper: "echo sk-helper-secret",
        mcpServers: { x: { headers: { Authorization: "Bearer hdr-secret" } } },
        permissions: { deny: ["Read(//**/*.pem)"] },
      },
      "home/.claude/settings.json": { env: { TOKEN: "user-secret" }, permissions: { deny: ["Read(~/.ssh)"] } },
    });
    const out = JSON.stringify(claudeReadDenies({ managedDir, home }));
    for (const secret of ["sk-managed-secret", "sk-helper-secret", "hdr-secret", "user-secret", "ANTHROPIC_API_KEY", "TOKEN"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("/**/*.pem");
  });

  test("the managed dir follows the platform", () => {
    expect(managedSettingsDir("darwin")).toBe("/Library/Application Support/ClaudeCode");
    expect(managedSettingsDir("linux")).toBe("/etc/claude-code");
    expect(managedSettingsDir("win32")).toBeUndefined();
  });

  test("an injected platform without a managed dir still reads the user's settings", () => {
    const { home } = fixture({ "home/.claude/settings.json": { permissions: { deny: ["Read(//only/user)"] } } });
    expect(claudeReadDenies({ platform: "win32", home })).toEqual([{ pattern: "/only/user", source: join(home, ".claude", "settings.json") }]);
  });
});
