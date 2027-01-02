import { expect, test } from "bun:test";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addHostToConfig } from "../src/config/edit";
import { loadConfig } from "../src/config/load";
import { STARTER_CONFIG } from "../src/config/starter";
import { remoteShellWord, sshArgs } from "../src/remote/client";
import { preflightHost, preflightScript, type SshRunner } from "../src/remote/preflight";
import { fakeHello, host } from "./remote-fake";

const output = (values: Record<string, string>) =>
  Object.entries(values).map(([k, v]) => `tack-preflight:${k}=${v}`).join("\n");

const healthy = { tack: "0.0.0", tack_found: "yes", claude: "yes", git: "git version 2.4", gh: "yes", gh_auth: "yes", git_signing: "yes", home: "/h/.tack", home_state: "writable", done: "yes" };

test("preflight reports each check over an injected ssh, ignoring login noise", async () => {
  const seen: string[][] = [];
  const ssh: SshRunner = async (args) => {
    seen.push(args);
    return { code: 0, stdout: `Welcome to the box\n${output(healthy)}\n`, stderr: "" };
  };
  const report = await preflightHost(host("devbox"), { ssh, transport: fakeHello({ claude: true }) });
  expect(report.ok).toBe(true);
  expect(report.checks.map((c) => [c.label, c.ok])).toEqual([
    ["ssh", true], ["tack", true], ["claude", true], ["codex", false], ["git", true], ["gh auth", true], ["git signing", true], ["TACK_HOME", true], ["agent exec", true], ["grok", false],
  ]);
  expect(seen[0]!.slice(-3)).toEqual(["--", "devbox", "sh -s"]);
});

test("preflight reports ssh failures and incompatible versions", async () => {
  const down = await preflightHost(host("gone"), { ssh: async () => ({ code: 255, stdout: "", stderr: "ssh: connect timed out\n" }) });
  expect(down).toEqual({ ok: false, checks: [{ label: "ssh", ok: false, detail: "ssh: connect timed out" }] });

  const old = await preflightHost(host("old"), {
    ssh: async () => ({ code: 0, stdout: output(healthy), stderr: "" }),
    transport: fakeHello({ protocolVersion: 1, claude: true }),
  });
  expect(old.ok).toBe(false);
  expect(old.checks.at(-1)).toMatchObject({ label: "agent exec", ok: false, detail: "remote protocol 1, local 4" });
});

test("a host without a git signing key is not ready, since agents there could not push signed commits", async () => {
  const { git_signing: _omitted, ...unsigned } = healthy;
  const report = await preflightHost(host("devbox"), { ssh: async () => ({ code: 0, stdout: output(unsigned), stderr: "" }), transport: fakeHello({ claude: true }) });
  expect(report.checks.find(check => check.label === "git signing")?.ok).toBe(false);
  expect(report.ok).toBe(false);
});

test("missing remote tack suggests the release installer and explicit binary path", async () => {
  const report = await preflightHost(host("devbox"), {
    ssh: async () => ({ code: 0, stdout: output({ ...healthy, tack_found: "no" }), stderr: "" }),
  });
  expect(report.checks.find(check => check.label === "tack")?.detail).toContain("install.sh from a Tack GitHub release or set --remote-tack-bin");
});

test("the read-only preflight script creates nothing on the host", () => {
  const script = preflightScript({ ...host("x"), remoteTackBin: "no-such-tack", remoteTackHome: "/h/a/b" }, { sandbox: false });
  expect(script).toContain("tack-preflight:");
  expect(script).toContain("say home_state creatable");
  expect(script).toContain("say done yes");
  expect(script).not.toMatch(/\b(mkdir|touch|tee|sudo|rm)\b|>>|install -/);
});

test("remote words are quoted, with ~ meaning the remote home", () => {
  expect(remoteShellWord("~/.tack")).toBe(`"$HOME"'/.tack'`);
  expect(remoteShellWord("a'; rm -rf /")).toBe(`'a'\\''; rm -rf /'`);
  expect(sshArgs({ name: "n", ssh: "alias", remoteTackHome: "~/t", remoteTackBin: "/opt/tack" }).slice(-3))
    .toEqual(["--", "alias", `env TACK_HOME="$HOME"'/t' '/opt/tack' __agent-exec`]);
});

test("hosts config is added in place and rejects duplicates, option-like aliases and unknown keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-hosts-"));
  const path = join(dir, "config.ts");
  const starter = STARTER_CONFIG.replace(/^import .*$/m, "const defineConfig = (c: unknown) => c;");
  writeFileSync(path, starter);
  await addHostToConfig(path, { name: "one", ssh: "one" });
  await addHostToConfig(path, { name: "two", ssh: "box-two", remoteTackHome: "~/.tack" });
  expect((await loadConfig(path)).hosts).toEqual([{ name: "one", ssh: "one" }, { name: "two", ssh: "box-two", remoteTackHome: "~/.tack" }]);
  expect(readFileSync(path, "utf8")).toContain("prWatch");
  await expect(addHostToConfig(path, { name: "one", ssh: "x" })).rejects.toThrow("already configured");
  await expect(addHostToConfig(path, { name: "bad", ssh: "-oProxyCommand=x" })).rejects.toThrow();

  // A fresh directory per load: Bun caches directory listings, so a sibling written later isn't found.
  const load = (hosts: string) => {
    const target = join(mkdtempSync(join(tmpdir(), "tack-hosts-")), "config.ts");
    writeFileSync(target, starter.replace("autoOpenPrs: true,", `autoOpenPrs: true, hosts: ${hosts},`));
    return loadConfig(target);
  };
  await expect(load(`[{ name: "a", ssh: "a" }, { name: "a", ssh: "b" }]`)).rejects.toThrow('Duplicate host name "a"');
  await expect(load(`[{ name: "a", ssh: "a", password: "x" }]`)).rejects.toThrow("password");
});
