import { expect, test } from "bun:test";
import { listRemoteHosts } from "../src/db";
import { cachedHostRows, formatHostTable, hostListExitCode, probeHosts, relativeAge } from "../src/remote/host-list";
import { pingAgentHosts } from "../src/remote/health";
import type { AgentTransportFactory } from "../src/remote/health";
import { REMOTE_PROTOCOL_VERSION, TACK_VERSION } from "../src/remote/protocol";
import { fakeHello, host } from "./remote-fake";

const errorFrame: AgentTransportFactory = () => ({ send: () => {}, next: async () => ({ type: "error", message: "tack not found", stage: "hello" }), close: () => {} });

test("an ok host reports versions and runtimes and is persisted", async () => {
  const [row] = await probeHosts([host("hl-ok")], { transport: fakeHello({ claude: true, codex: true }) });
  expect(row).toMatchObject({ name: "hl-ok", status: "ok", tackVersion: TACK_VERSION, protocolVersion: REMOTE_PROTOCOL_VERSION, hostName: "box", runtimes: ["claude", "codex"], error: null });
  expect(listRemoteHosts().find(r => r.name === "hl-ok")).toMatchObject({ status: "ok", last_seen_at: row!.lastSeenAt });
  expect(hostListExitCode([row!])).toBe(0);
});

test("a hello with a different protocol is a version-mismatch with the remote versions and message", async () => {
  const [row] = await probeHosts([host("hl-old")], { transport: fakeHello({ protocolVersion: 1 }) });
  expect(row).toMatchObject({ status: "version-mismatch", protocolVersion: 1, error: `remote protocol 1, local ${REMOTE_PROTOCOL_VERSION}` });
  expect(listRemoteHosts().find(r => r.name === "hl-old")).toMatchObject({ status: "version-mismatch", protocol_version: 1 });
  expect(hostListExitCode([row!])).toBe(1);
});

test("a thrown transport and an error frame are both unreachable with the message", async () => {
  const rows = await probeHosts([host("hl-down"), host("hl-err")], { transport: item => item.name === "hl-down" ? fakeHello({ down: true })(item) : errorFrame(item) });
  expect(rows.map(r => [r.status, r.error])).toEqual([["unreachable", "offline"], ["unreachable", "tack not found"]]);
  expect(listRemoteHosts().find(r => r.name === "hl-err")).toMatchObject({ status: "unreachable", sync_error: "tack not found" });
});

test("hosts are probed concurrently", async () => {
  let open = 0, peak = 0;
  const transport: AgentTransportFactory = () => ({
    send: () => {},
    next: async () => { open++; peak = Math.max(peak, open); await Bun.sleep(20); open--; return { type: "hello", protocolVersion: REMOTE_PROTOCOL_VERSION, tackVersion: TACK_VERSION, hostName: "box", runtimes: {} }; },
    close: () => {},
  });
  await probeHosts([host("hl-p1"), host("hl-p2"), host("hl-p3")], { transport });
  expect(peak).toBe(3);
});

test("a failed probe keeps the last seen time from an earlier success", async () => {
  const [ok] = await probeHosts([host("hl-flap")], { transport: fakeHello() });
  const [down] = await probeHosts([host("hl-flap")], { transport: fakeHello({ down: true }) });
  expect(down).toMatchObject({ status: "unreachable", lastSeenAt: ok!.lastSeenAt, tackVersion: TACK_VERSION });
});

test("cached rows come from recorded state, with unknown for a host that has no row and stale rows skipped", async () => {
  await probeHosts([host("hl-cached"), host("hl-removed")], { transport: fakeHello({ claude: true }) });
  const rows = cachedHostRows([host("hl-cached"), host("hl-never")], "hl-cached");
  expect(rows.map(r => r.name)).toEqual(["hl-cached", "hl-never"]);
  expect(rows[0]).toMatchObject({ status: "ok", agentHost: true, tackVersion: TACK_VERSION, runtimes: null });
  expect(rows[1]).toMatchObject({ status: "unknown", agentHost: false, lastSeenAt: null, tackVersion: null, error: null });
});

test("the json shape has exactly the documented keys", async () => {
  const [row] = await probeHosts([host("hl-json")], { agentHost: "hl-json", transport: fakeHello() });
  expect(Object.keys(row!).sort()).toEqual(["agentHost", "error", "hostName", "lastSeenAt", "name", "protocolVersion", "runtimes", "ssh", "status", "tackVersion"]);
  expect(row!.agentHost).toBe(true);
});

test("the table marks the agent host and shows never for unseen hosts", () => {
  const table = formatHostTable(cachedHostRows([host("hl-t-a"), host("hl-t-b")], "hl-t-b"));
  expect(table).toContain("hl-t-b (agent host)");
  expect(table.split("\n")[0]).toContain("LAST SEEN");
  expect(table).toContain("never");
  expect(table).toContain("unknown");
});

test("relative age buckets", () => {
  const now = Date.parse("2026-01-10T00:00:00Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();
  expect([null, ago(5_000), ago(5 * 60_000), ago(2 * 3_600_000), ago(3 * 86_400_000)].map(v => relativeAge(v, now))).toEqual(["never", "just now", "5m ago", "2h ago", "3d ago"]);
});

test("pingAgentHosts still resolves for an incompatible host", async () => {
  await pingAgentHosts([host("hl-ping")], fakeHello({ protocolVersion: 1 }));
  expect(listRemoteHosts().find(r => r.name === "hl-ping")?.status).toBe("unreachable");
});
