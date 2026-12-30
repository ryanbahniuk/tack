import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { TackConfig } from "../src/config/schema";
import { createSupervisorServer } from "../src/mcp/supervisor-server";
import { DIFF_PAGE_LINES, pageDiff, pathMatches, splitDiffByFile } from "../src/mcp/diff-pages";
import { createAgent, createSession, deleteSession, setAgentRefs, setAgentRoutedModel, setAgentCost, setAgentPlacement, setAgentStatus, setAgentError } from "../src/db";
import { writeAgentArtifact } from "../src/artifacts/store";

const READ_ONLY_TOOLS = [
  "list_projects",
  "list_personas",
  "sync_projects",
  "read_config",
  "search_past_sessions",
  "read_past_session",
  "check_agents",
  "wait_for_agents",
  "read_agent_output",
  "read_pr",
  "check_conflicts",
  "list_amendments",
  "list_documents",
];

async function listSupervisorTools() {
  const config = { projects: [], personas: [], autoOpenPrs: false } as unknown as TackConfig;
  const server = createSupervisorServer("ses_test", config, join(tmpdir(), "tack-missing-config.ts"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

test("every supervisor tool carries a human-readable title so the TUI can show what each call does", async () => {
  const tools = await listSupervisorTools();
  expect(tools.map((tool) => tool.name)).not.toContain("update_config");
  expect(tools.length).toBeGreaterThanOrEqual(27);
  const untitled = tools.filter((t) => !t.title?.trim()).map((t) => t.name);
  expect(untitled).toEqual([]);
  expect(tools.find((t) => t.name === "sync_projects")?.title).toBe("Sync project snapshots");
});

test("adding titles keeps readOnlyHint on read-only tools so plan mode doesn't prompt for them", async () => {
  const tools = await listSupervisorTools();
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
  expect(readOnly).toEqual([...READ_ONLY_TOOLS].sort());
  expect(tools.find((t) => t.name === "check_prs")?.annotations?.readOnlyHint).toBe(false);
});

function fileDiff(path: string, added: number, removed = 0) {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed} +1,${added} @@`,
    ...Array.from({ length: removed }, (_, i) => `-old ${i}`),
    ...Array.from({ length: added }, (_, i) => `+new ${i}`),
  ].join("\n");
}

describe("diff paging helpers", () => {
  const diff = `${fileDiff("app/models/user.rb", 2, 1)}\n${fileDiff("app/models_extra.rb", 1)}\n${fileDiff("README.md", 1, 1)}\n`;

  test("splitDiffByFile yields one section per file with hunk-only +/- counts", () => {
    expect(splitDiffByFile(diff).map(({ path, added, removed }) => ({ path, added, removed }))).toEqual([
      { path: "app/models/user.rb", added: 2, removed: 1 },
      { path: "app/models_extra.rb", added: 1, removed: 0 },
      { path: "README.md", added: 1, removed: 1 },
    ]);
  });

  test("hunk lines that look like +++/--- headers still count, real headers never do", () => {
    const d = ["diff --git a/x.sql b/x.sql", "--- a/x.sql", "+++ b/x.sql", "@@ -1 +1 @@", "--- old comment", "+++ new comment"].join("\n");
    expect(splitDiffByFile(d)[0]).toMatchObject({ added: 1, removed: 1 });
  });

  test("a rename lists its new path", () => {
    const d = ["diff --git a/old.ts b/new.ts", "similarity index 90%", "rename from old.ts", "rename to new.ts", "@@ -1 +1 @@", "-a", "+b"].join("\n");
    expect(splitDiffByFile(d)[0]).toMatchObject({ path: "new.ts", added: 1, removed: 1 });
  });

  test("path matches the exact file or a directory prefix, tolerating a trailing slash, but not a sibling name", () => {
    expect(pathMatches("app/models/foo.rb", "app/models")).toBe(true);
    expect(pathMatches("app/models/foo.rb", "app/models/")).toBe(true);
    expect(pathMatches("app/models/foo.rb", "app/models/foo.rb")).toBe(true);
    expect(pathMatches("app/models_extra.rb", "app/models")).toBe(false);
  });

  test("pageDiff slices a page and marks the rest with the offset to resume from", () => {
    const lines = Array.from({ length: 250 }, (_, i) => `line ${i}`).join("\n");
    const first = pageDiff(lines);
    expect(first).toMatchObject({ diffLines: 250, truncated: true, nextOffset: DIFF_PAGE_LINES });
    expect(first.diffPreview.split("\n").at(-1)).toBe("… 50 more lines; call read_agent_output again with offset=200");
    expect(pageDiff(lines, 200, "src")).toEqual({ diffPreview: lines.split("\n").slice(200).join("\n"), diffLines: 250, truncated: false });
    expect(pageDiff(lines, 0, "src").diffPreview).toEndWith("offset=200 and path=src");
  });
});

describe("read_agent_output paging", () => {
  const sessions: string[] = [];
  afterEach(() => { for (const id of sessions.splice(0)) deleteSession(id); });

  async function readOutput(diff: string) {
    const session = createSession({}); sessions.push(session.id);
    const agent = createAgent({ sessionId: session.id, projectName: "app", model: "a", runtime: "codex" });
    setAgentRefs(agent.id, { diffRef: writeAgentArtifact(session.id, agent.id, "diff", diff), outputRef: null });
    const config = { projects: [], personas: [], autoOpenPrs: false, prWatch: { enabled: false } } as unknown as TackConfig;
    const server = createSupervisorServer(session.id, config, join(tmpdir(), "tack-missing-config.ts"));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return async (args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name: "read_agent_output", arguments: { agentId: agent.id, ...args } });
      return JSON.parse((res.content as { text: string }[])[0]!.text);
    };
  }

  const big = `${fileDiff("src/big.ts", 250)}\n${fileDiff("docs/notes.md", 3, 2)}\n`;
  const bigLines = 5 + 250 + 5 + 5;

  test("a diff over 200 lines is truncated with a marker and a nextOffset", async () => {
    const out = await (await readOutput(big))();
    expect(out).toMatchObject({ diffLines: bigLines, truncated: true, nextOffset: 200 });
    expect(out.diffPreview.split("\n")).toHaveLength(201);
    expect(out.diffPreview).toEndWith(`… ${bigLines - 200} more lines; call read_agent_output again with offset=200`);
  });

  test("reading again from nextOffset returns the tail untruncated", async () => {
    const out = await (await readOutput(big))({ offset: 200 });
    expect(out).toMatchObject({ diffLines: bigLines, truncated: false });
    expect(out.nextOffset).toBeUndefined();
    expect(out.diffPreview).toEndWith("+new 2");
    expect(out.diffPreview).toContain("diff --git a/docs/notes.md b/docs/notes.md");
  });

  test("path returns only the matching file while diffFiles still lists every file", async () => {
    const out = await (await readOutput(big))({ path: "docs/" });
    expect(out.diffFiles).toEqual([
      { path: "src/big.ts", added: 250, removed: 0 },
      { path: "docs/notes.md", added: 3, removed: 2 },
    ]);
    expect(out).toMatchObject({ diffLines: 10, truncated: false });
    expect(out.diffPreview.startsWith("diff --git a/docs/notes.md")).toBe(true);
    expect(out.diffPreview).not.toContain("src/big.ts");
  });

  test("a truncated path read tells the supervisor to pass the path back", async () => {
    const out = await (await readOutput(big))({ path: "src" });
    expect(out).toMatchObject({ diffLines: 255, truncated: true, nextOffset: 200 });
    expect(out.diffPreview).toEndWith("offset=200 and path=src");
  });

  test("a path that matches nothing says so and still lists every file", async () => {
    const out = await (await readOutput(big))({ path: "lib" });
    expect(out).toMatchObject({ diffPreview: "(no changes under lib)", diffLines: 0, truncated: false });
    expect(out.diffFiles).toHaveLength(2);
  });

  test("an agent with no diff keeps the (no diff) preview", async () => {
    expect(await (await readOutput(""))()).toMatchObject({ diffPreview: "(no diff)", diffFiles: [], diffLines: 0, truncated: false });
  });
});


test("agent summaries and output include the routed model only when set", async () => {
  const session = createSession({});
  const agent = createAgent({ sessionId: session.id, projectName: "app", model: "gateway", runtime: "claude" });
  const config = { projects: [], personas: [], autoOpenPrs: false, prWatch: { enabled: false } } as unknown as TackConfig;
  const server = createSupervisorServer(session.id, config, join(tmpdir(), "tack-missing-config.ts"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      return JSON.parse((res.content as { text: string }[])[0]!.text);
    };
    setAgentCost(agent.id, 1.25, "routed");
    for (const model of [null, "provider/model", null]) {
      setAgentRoutedModel(agent.id, model);
      const summary = (await call("check_agents", {}))[0];
      const output = await call("read_agent_output", { agentId: agent.id });
      for (const result of [summary, output]) {
        expect(result.costSource).toBe("routed");
        expect(Object.hasOwn(result, "routedModel")).toBe(model !== null);
        if (model) expect(result.routedModel).toBe(model);
      }
    }
  } finally {
    await client.close();
    deleteSession(session.id);
  }
});

test("a failed builder's error reaches check_agents, wait_for_agents and read_agent_output; a clean agent has none", async () => {
  const session = createSession({});
  const failed = createAgent({ sessionId: session.id, projectName: "app", model: "gpt", runtime: "codex", persona: "builder" });
  const clean = createAgent({ sessionId: session.id, projectName: "app", model: "gpt", runtime: "codex", persona: "builder" });
  setAgentStatus(failed.id, "failed");
  setAgentError(failed.id, "codex exited with code 1: Error: Failed to load cloud config bundle");
  setAgentStatus(clean.id, "done");
  const config = { projects: [], personas: [], autoOpenPrs: false, prWatch: { enabled: false } } as unknown as TackConfig;
  const server = createSupervisorServer(session.id, config, join(tmpdir(), "tack-missing-config.ts"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args });
      return JSON.parse((res.content as { text: string }[])[0]!.text);
    };
    const reason = "codex exited with code 1: Error: Failed to load cloud config bundle";
    const byId = (list: { id: string }[], id: string) => list.find((a) => a.id === id)!;
    const checked = await call("check_agents");
    const waited = (await call("wait_for_agents", { timeoutSeconds: 5 })).agents;
    for (const list of [checked, waited]) {
      expect(byId(list, failed.id).error).toBe(reason);
      expect(Object.hasOwn(byId(list, clean.id), "error")).toBe(false);
    }
    expect((await call("read_agent_output", { agentId: failed.id })).error).toBe(reason);
    expect(Object.hasOwn(await call("read_agent_output", { agentId: clean.id }), "error")).toBe(false);
  } finally {
    await client.close();
    deleteSession(session.id);
  }
});

test("agent tools report placement and retain nulls for older agents", async () => {
  const session = createSession({});
  const agent = createAgent({ sessionId: session.id, projectName: "app", model: "model", runtime: "claude" });
  setAgentStatus(agent.id, "done");
  const config = { projects: [], personas: [], prWatch: { enabled: false } } as unknown as TackConfig;
  const server = createSupervisorServer(session.id, config, join(tmpdir(), "tack-missing-config.ts"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    };
    for (const placement of [null, { placement: "remote", placementHost: "devbox", placementReason: "selected" }]) {
      if (placement) setAgentPlacement(agent.id, "remote", "devbox", "selected");
      const expected = placement ?? { placement: null, placementHost: null, placementReason: null };
      expect((await call("check_agents", {}))[0]).toMatchObject(expected);
      expect((await call("wait_for_agents", { agentIds: [agent.id], timeoutSeconds: 5 })).agents[0]).toMatchObject(expected);
      expect(await call("read_agent_output", { agentId: agent.id })).toMatchObject(expected);
    }
  } finally { await client.close(); deleteSession(session.id); }
});
