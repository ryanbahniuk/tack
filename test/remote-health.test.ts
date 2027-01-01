import { expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRemoteHosts } from "../src/db";
import { pingAgentHosts } from "../src/remote/health";
import { REMOTE_PROTOCOL_VERSION } from "../src/remote/protocol";
import { fakeHello, host } from "./remote-fake";

test("health hello records success and unreachable hosts", async () => {
  const hosts = [host("health-good"), host("health-down")];
  await pingAgentHosts(hosts, item => fakeHello({ claude: true, down: item.name === "health-down" })(item));
  const rows = listRemoteHosts();
  expect(rows.find(row => row.name === "health-good")).toMatchObject({ status: "ok", last_seen_at: expect.any(String) });
  expect(rows.find(row => row.name === "health-down")).toMatchObject({ status: "unreachable", sync_error: "offline" });
});

test("an incompatible hello marks the host unreachable", async () => {
  await pingAgentHosts([host("health-old")], fakeHello({ protocolVersion: 1 }));
  expect(listRemoteHosts().find(row => row.name === "health-old")).toMatchObject({ status: "unreachable", sync_error: `remote protocol 1, local ${REMOTE_PROTOCOL_VERSION}` });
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
