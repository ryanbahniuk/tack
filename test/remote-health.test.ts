import { expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRemoteHosts } from "../src/db";
import { SSH_OPTIONS, type SshResult } from "../src/remote/client";
import { pingAgentHosts } from "../src/remote/health";
import { host } from "./remote-fake";

const ok: SshResult = { code: 0, stdout: "", stderr: "" };
const row = (name: string) => listRemoteHosts().find(r => r.name === name);

test("a host whose ssh exits zero is recorded ok", async () => {
  const calls: string[][] = [];
  await pingAgentHosts([host("health-good")], async args => { calls.push(args); return ok; });
  expect(row("health-good")).toMatchObject({ status: "ok", sync_error: null, last_seen_at: expect.any(String) });
  expect(calls[0]).toEqual([...SSH_OPTIONS, "--", host("health-good").ssh, "true"]);
});

test("a non-zero ssh exit records the last stderr line as the error", async () => {
  const stderr = "warning: something\nhost@devbox: Permission denied (publickey).\n\n";
  await pingAgentHosts([host("health-denied")], async () => ({ code: 255, stdout: "", stderr }));
  expect(row("health-denied")).toMatchObject({ status: "unreachable", sync_error: "host@devbox: Permission denied (publickey)." });
});

test("a non-zero ssh exit without stderr reports the exit code", async () => {
  await pingAgentHosts([host("health-silent")], async () => ({ code: 3, stdout: "", stderr: "" }));
  expect(row("health-silent")).toMatchObject({ status: "unreachable", sync_error: "ssh exited with code 3" });
});

test("a timed out ssh records a timeout error", async () => {
  await pingAgentHosts([host("health-slow")], async () => ({ code: null, stdout: "", stderr: "" }));
  expect(row("health-slow")).toMatchObject({ status: "unreachable", sync_error: "timed out" });
});

test("a host recovers to ok after an unreachable ping", async () => {
  await pingAgentHosts([host("health-flaky")], async () => ({ code: 255, stdout: "", stderr: "Connection refused" }));
  expect(row("health-flaky")?.status).toBe("unreachable");
  await pingAgentHosts([host("health-flaky")], async () => ok);
  expect(row("health-flaky")).toMatchObject({ status: "ok", sync_error: null });
});

test("the default background ping stays quiet when ssh writes to stderr", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-fake-ssh-"));
  writeFileSync(join(dir, "ssh"), "#!/bin/sh\necho 'bind [127.0.0.1]:38100: Address already in use' >&2\nexit 255\n");
  chmodSync(join(dir, "ssh"), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  const raw = spyOn(process.stderr, "write");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await pingAgentHosts([host("health-quiet")]);
  } finally {
    process.env.PATH = originalPath;
  }
  expect(raw).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  expect(listRemoteHosts().find(row => row.name === "health-quiet")?.status).toBe("unreachable");
  raw.mockRestore();
  warn.mockRestore();
});
