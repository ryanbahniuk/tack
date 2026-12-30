import { expect, test } from "bun:test";
import { listRemoteHosts } from "../src/db";
import { pingAgentHosts } from "../src/remote/health";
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
  expect(listRemoteHosts().find(row => row.name === "health-old")).toMatchObject({ status: "unreachable", sync_error: "remote protocol 1, local 3" });
});
