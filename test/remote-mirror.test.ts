import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { listMirrorAgents, listMirrorSessions, listRemoteHosts, listSessions } from "../src/db";
import { migrate } from "../src/db/migrate";
import { BACKOFF_BASE_MS, BACKOFF_MAX_MS, HostClient } from "../src/remote/client";
import { RemoteMirror } from "../src/remote/mirror";
import { box, clearMirror, fakeTransport, host } from "./remote-fake";

afterEach(clearMirror);

const session = (title: string, extra = {}) => ({ id: "ses_same", title, agents: ["agt_same"], ...extra });
const mirrored = () => listMirrorSessions().map((s) => [s.origin_host, s.id, s.title]).sort();
const status = (name: string) => listRemoteHosts().find((h) => h.name === name)!;

test("two hosts with overlapping session and agent ids mirror without collision", async () => {
  const local = listSessions(true).length;
  const boxes = { alpha: box([session("on alpha")]), beta: box([session("on beta")]) };
  const mirror = new RemoteMirror([host("alpha"), host("beta")], { transport: fakeTransport(boxes) });
  await mirror.poll();
  await mirror.poll();
  expect(mirrored()).toEqual([["alpha", "ses_same", "on alpha"], ["beta", "ses_same", "on beta"]]);
  expect(listMirrorAgents("alpha", "ses_same").map((a) => a.id)).toEqual(["agt_same"]);
  expect(listMirrorAgents("beta", "ses_same").map((a) => a.id)).toEqual(["agt_same"]);
  expect(listMirrorSessions().every((s) => s.mirror === 1)).toBe(true);
  expect(listSessions(true)).toHaveLength(local);
  expect(boxes.alpha.connects).toBe(1);
  await mirror.close();
});

test("a version mismatch refuses only that host", async () => {
  const boxes = {
    good: box([session("fine")]),
    old: box([session("never")], { protocolVersion: 1 }),
    newer: box([session("never")], { tackVersion: "9.0.0" }),
  };
  const mirror = new RemoteMirror([host("good"), host("old"), host("newer")], { transport: fakeTransport(boxes) });
  await mirror.poll();
  expect(mirrored()).toEqual([["good", "ses_same", "fine"]]);
  expect(status("good").status).toBe("ok");
  expect(status("old")).toMatchObject({ status: "version-mismatch", sync_error: "upgrade remote tack to protocol 2" });
  expect(status("newer").status).toBe("version-mismatch");
  expect(boxes.old.calls).toEqual(["get_server_info"]);
  await mirror.close();
});

test("unreachable backoff grows, caps, and resets on success", async () => {
  let now = 0;
  const state = box([], { down: true });
  const client = new HostClient(host("flaky"), { transport: fakeTransport({ flaky: state }), now: () => now });
  const delays: number[] = [];
  for (let i = 0; i < 9; i++) {
    expect(await client.connect()).toBe(false);
    delays.push(client.nextAttemptAt - now);
    now = client.nextAttemptAt - 1;
    await client.connect();
    now += 1;
  }
  expect(state.connects).toBe(9);
  expect(delays.slice(0, 3)).toEqual([BACKOFF_BASE_MS, BACKOFF_BASE_MS * 2, BACKOFF_BASE_MS * 4]);
  expect(delays.at(-1)).toBe(BACKOFF_MAX_MS);
  expect(client.status).toBe("unreachable");

  state.down = false;
  expect(await client.connect()).toBe(true);
  client.succeeded();
  expect(client.failures).toBe(0);
  await client.failed(new Error("dropped"));
  expect(client.nextAttemptAt - now).toBe(BACKOFF_BASE_MS);
  await client.close();
});

test("a host that goes down keeps its last-known rows and last-seen time, without blocking others", async () => {
  let now = 0;
  const boxes = { up: box([session("up")]), dies: box([session("remembered")]) };
  const mirror = new RemoteMirror([host("up"), host("dies")], { transport: fakeTransport(boxes), now: () => now });
  await mirror.poll();
  const seen = status("dies").last_seen_at;
  expect(seen).not.toBeNull();

  boxes.dies.down = true;
  await mirror.clients[1]!.close();
  boxes.up.sessions[0]!.title = "renamed";
  await mirror.poll();
  expect(status("dies")).toMatchObject({ status: "unreachable", last_seen_at: seen });
  expect(mirrored()).toEqual([["dies", "ses_same", "remembered"], ["up", "ses_same", "renamed"]]);
  expect(listMirrorSessions().find((s) => s.origin_host === "dies")!.sync_error).toContain("Connection closed");

  boxes.dies.down = false;
  now = BACKOFF_MAX_MS;
  await mirror.poll();
  expect(status("dies")).toMatchObject({ status: "ok", sync_error: null });
  await mirror.close();
});

test("sessions missing from a rebuilt box are orphaned, never deleted", async () => {
  const boxes = { rebuilt: box([session("before")]) };
  const mirror = new RemoteMirror([host("rebuilt")], { transport: fakeTransport(boxes) });
  await mirror.poll();
  boxes.rebuilt.sessions = [];
  await mirror.poll();
  expect(listMirrorSessions()).toHaveLength(1);
  expect(listMirrorSessions()[0]!.orphaned_at).not.toBeNull();
  expect(listMirrorAgents("rebuilt", "ses_same")).toHaveLength(1);

  boxes.rebuilt.sessions = [session("back")];
  await mirror.poll();
  expect(listMirrorSessions()[0]!.orphaned_at).toBeNull();
  await mirror.close();
});

test("a failing session does not fail its host, and unchanged archived sessions are not refetched", async () => {
  const boxes = { mixed: box([session("broken"), { id: "ses_old", title: "old", status: "archived", agents: ["agt_1"] }], { broken: ["ses_same"] }) };
  const mirror = new RemoteMirror([host("mixed")], { transport: fakeTransport(boxes) });
  await mirror.poll();
  expect(status("mixed").status).toBe("ok");
  expect(listMirrorSessions().find((s) => s.id === "ses_same")!.sync_error).toContain("boom");
  boxes.mixed.calls.length = 0;
  await mirror.poll();
  expect(boxes.mixed.calls.filter((c) => c === "list_agents")).toHaveLength(1);
  expect(listMirrorAgents("mixed", "ses_old")).toHaveLength(1);
  await mirror.close();
});

test("a database that applied the mirror migration as 44 still gains the supervisor routed model", () => {
  const db = new Database(":memory:");
  try {
    migrate(db);
    db.exec(`ALTER TABLE sessions DROP COLUMN supervisor_routed_model;
      DELETE FROM _migrations WHERE version >= 44;
      INSERT INTO _migrations (version, name, applied_at) VALUES (44, 'remote_mirror', 't');`);
    migrate(db);
    expect(db.query("SELECT supervisor_routed_model FROM sessions").all()).toEqual([]);
    expect(db.query("SELECT version, name FROM _migrations WHERE version >= 44 ORDER BY version").all()).toEqual([
      { version: 44, name: "session_supervisor_routed_model" }, { version: 45, name: "remote_mirror" }, { version: 46, name: "remote_request_ids" }, { version: 47, name: "agent_persona_records" }, { version: 48, name: "agent_fix_target" }, { version: 49, name: "run_flags" }, { version: 50, name: "drop_agent_kind" }, { version: 51, name: "session_events" },
    ]);
  } finally { db.close(); }
});


test("writes stay on the owning host and create immediately reconciles after a timeout", async () => {
  const boxes = { alpha: box([{ id: "ses_a", title: "alpha", agents: ["agt_a"] }], { delayCreate: true }), beta: box([{ id: "ses_b", title: "beta" }]) };
  const mirror = new RemoteMirror([host("alpha"), host("beta")], { transport: fakeTransport(boxes), callTimeoutMs: 35 });
  await mirror.poll();
  for (const tool of ["stop_session", "stop_agent", "continue_agent"] as const) {
    await expect(mirror.write("beta", tool, { session_id: "ses_a", agent_id: "agt_a" })).rejects.toThrow("not owned");
  }
  expect(boxes.beta.calls).not.toContain("stop_session");
  const request = { problem: "new work", client_request_id: "request-1" };
  await mirror.write("alpha", "create_session", request);
  expect(boxes.alpha.requestIds).toEqual(["request-1", "request-1"]);
  expect(boxes.alpha.sessions.filter((s) => s.id === "request-1")).toHaveLength(1);
  expect(listMirrorSessions().some((s) => s.origin_host === "alpha" && s.id === "request-1")).toBe(true);
  expect(boxes.beta.calls).not.toContain("create_session");
  await mirror.close();
});
