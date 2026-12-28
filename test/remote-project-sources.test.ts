import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureStarterConfig } from "../src/config/ensure";
import { loadConfig } from "../src/config/load";
import type { TackConfig } from "../src/config/schema";
import { STARTER_CONFIG } from "../src/config/starter";
import { acquireDutiesLock, releaseDutiesLock } from "../src/duties/lock";
import { createSession, deleteSession } from "../src/db";
import { createSupervisorServer } from "../src/mcp/supervisor-server";
import { materializeProject, materializeWithin, type AsyncRunner } from "../src/remote/materialize";
import { createRemoteServer } from "../src/remote/mcp-server";
import { mergePending, pendingSources, readPending, writePending } from "../src/remote/pending";
import { projectSources } from "../src/remote/project-sources";
import { CreateSessionInputSchema, ProjectSourceSchema } from "../src/remote/protocol";
import * as worktrees from "../src/worktree/worktree";

const dirs: string[] = [];
const sessions: string[] = [];
const clients: Client[] = [];
const mocks: Array<{ mockRestore(): void }> = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const m of mocks.splice(0)) m.mockRestore();
  for (const id of sessions.splice(0)) { deleteSession(id); writePending(id, []); }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = () => { const d = mkdtempSync(join(tmpdir(), "tack-sources-")); dirs.push(d); return d; };
const source = (name: string, repo = `https://github.com/acme/${name}`) => ({ name, repo, description: `The ${name} repo` });

function scratch() {
  const home = tmp();
  const configPath = join(home, "config.ts");
  writeFileSync(configPath, STARTER_CONFIG);
  const projectsDir = join(home, "code");
  mkdirSync(projectsDir);
  const calls: string[][] = [];
  const clone: AsyncRunner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "gh" && args[1] === "clone") mkdirSync(args[3]!, { recursive: true });
    return { status: 0, stdout: "", stderr: "" };
  };
  const deps = { pendingDir: join(home, "pending"), lockDir: join(home, "locks"), dutiesLockPath: join(home, "duties.lock"), configPath, run: clone };
  const pending = (id: string, names: string[]) =>
    writePending(id, pendingSources({ projects: [], projectsDir }, names.map((n) => source(n))), deps.pendingDir);
  return { home, projectsDir, calls, deps, pending, configPath };
}

test("ProjectSource is strict, github-only and limited to 500 per create_session", () => {
  expect(ProjectSourceSchema.safeParse(source("app")).success).toBe(true);
  expect(ProjectSourceSchema.safeParse({ ...source("app"), path: "/etc" }).success).toBe(false);
  expect(ProjectSourceSchema.safeParse({ ...source("app"), boot: {} }).success).toBe(false);
  expect(ProjectSourceSchema.safeParse(source("app", "https://gitlab.com/acme/app")).success).toBe(false);
  expect(ProjectSourceSchema.safeParse(source("../app")).success).toBe(false);
  expect(ProjectSourceSchema.safeParse({ ...source("app"), description: "" }).success).toBe(false);
  expect(ProjectSourceSchema.safeParse({ ...source("app"), description: "x".repeat(4001) }).success).toBe(false);
  const base = { problem: "p", client_request_id: "c" };
  const many = (n: number) => Array.from({ length: n }, (_, i) => source(`p${i}`));
  expect(CreateSessionInputSchema.safeParse({ ...base, project_sources: many(500) }).success).toBe(true);
  expect(CreateSessionInputSchema.safeParse({ ...base, project_sources: many(501) }).success).toBe(false);
  expect(CreateSessionInputSchema.safeParse(base).success).toBe(true);
});

test("projectSources skips projects without repo and never includes boot, agentSandbox or path", () => {
  const sources = projectSources({
    projects: [
      { name: "local", path: "/x/local", description: "no repo" },
      { name: "app", path: "/x/app", repo: "https://github.com/acme/app", description: "App", frontend: true,
        metadata: { language: "TS", frameworks: [] }, boot: { recipe: "r" }, agentSandbox: { allowedDomains: ["a"] } },
    ],
  } as unknown as TackConfig);
  expect(sources.map((s) => s.name)).toEqual(["app"]);
  expect(Object.keys(sources[0]!).sort()).toEqual(["description", "frontend", "metadata", "name", "repo"]);
  expect(ProjectSourceSchema.safeParse(sources[0]).success).toBe(true);
});

test("pending sources skip same name, same repo under another name, and keep the rest with a clone path", () => {
  const box = { projectsDir: "/srv/code", projects: [
    { name: "app", path: "/a", repo: "https://github.com/acme/app", description: "d" },
    { name: "web", path: "/w", description: "no repo on host" },
    { name: "tools", path: "/t", repo: "https://github.com/Acme/Tools", description: "d" },
  ] };
  const pending = pendingSources(box, [
    source("app"), source("web"), source("renamed-tools", "https://github.com/acme/tools"),
    source("app-other", "https://github.com/acme/app"), source("api"),
  ]);
  expect(pending.map((p) => [p.name, p.path])).toEqual([["api", "/srv/code/api"]]);
  expect(mergePending(box as never, pending).projects.at(-1)!.description).toBe("The api repo (cloned on first sync)");
});

const rpcConfig = (projects: unknown[] = []) =>
  ({ remoteWrites: true, projects, models: [{ key: "m", runtime: "claude" }], roles: { supervisor: ["m"] } }) as unknown as TackConfig;

async function remote(config: TackConfig) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  let starts = 0;
  const startedWith: TackConfig[] = [];
  await createRemoteServer({ config, startTitler: () => {}, startSession: async (o) => { starts++; startedWith.push(o.config); return { code: 0, detached: true }; } }).connect(b);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(a);
  clients.push(client);
  const call = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: "create_session", arguments: args });
    const text = (r.content as Array<{ text: string }>)[0]!.text;
    return r.isError ? { error: text } : JSON.parse(text);
  };
  return { call, starts: () => starts, startedWith };
}

test("create_session on an empty box stores pending sources once per client_request_id and lists them in the session config", async () => {
  const { call, startedWith } = await remote(rpcConfig());
  const args = { problem: "p", client_request_id: crypto.randomUUID(), project_sources: [source("alpha-src")] };
  const first = await call(args);
  sessions.push(first.id);
  expect(readPending(first.id).map((p) => p.name)).toEqual(["alpha-src"]);
  expect(startedWith[0]!.projects.map((p) => p.description)).toEqual(["The alpha-src repo (cloned on first sync)"]);
  writePending(first.id, []);
  const replay = await call({ ...args, project_sources: [source("beta-src")] });
  expect(replay.id).toBe(first.id);
  expect(readPending(first.id)).toEqual([]);
});

test("create_session drops sources whose name exists on the host and skips ones whose repo exists", async () => {
  const host = [
    { name: "app", path: "/a", repo: "https://github.com/acme/app", description: "host app" },
    { name: "web", path: "/w", description: "host web" },
  ];
  const { call } = await remote(rpcConfig(host));
  const created = await call({
    problem: "p", client_request_id: crypto.randomUUID(),
    project_sources: [source("app"), source("web", "https://github.com/acme/other"), source("again", "https://github.com/ACME/app"), source("fresh-one")],
  });
  sessions.push(created.id);
  expect(readPending(created.id).map((p) => p.name)).toEqual(["fresh-one"]);
});

test("pending projects are visible only to their own session in list_projects", async () => {
  const s = scratch();
  const mine = createSession({}); const theirs = createSession({});
  sessions.push(mine.id, theirs.id);
  s.pending(mine.id, ["mine-only"]);
  const config = await loadConfig(s.configPath);
  const list = async (id: string) => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([createSupervisorServer(id, config, s.configPath, { materialize: s.deps }).connect(b), client.connect(a)]);
    clients.push(client);
    const r = await client.callTool({ name: "list_projects", arguments: {} });
    return JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as Array<{ name: string; description: string }>;
  };
  expect((await list(mine.id)).map((p) => [p.name, p.description])).toEqual([["mine-only", "The mine-only repo (cloned on first sync)"]]);
  expect(await list(theirs.id)).toEqual([]);
});

async function supervisorClient(id: string, s: ReturnType<typeof scratch>, materializeDeps = {}) {
  const config = await loadConfig(s.configPath);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([createSupervisorServer(id, config, s.configPath, { materialize: { ...s.deps, ...materializeDeps } }).connect(b), client.connect(a)]);
  clients.push(client);
  return async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    const body = (r.content as Array<{ text: string }>)[0]!.text;
    return r.isError ? { error: body } : JSON.parse(body);
  };
}

test("sync_projects clones a pending project on first use and adds it to the config", async () => {
  const s = scratch();
  const session = createSession({}); sessions.push(session.id);
  s.pending(session.id, ["fresh"]);
  mocks.push(spyOn(worktrees, "syncSnapshot").mockResolvedValue({ path: "/snap", ref: "origin/main", fetched: true } as never));
  const call = await supervisorClient(session.id, s);
  const result = await call("sync_projects", { projects: ["fresh"] });
  expect(result[0].project).toBe("fresh");
  expect(s.calls).toEqual([["gh", "repo", "clone", "acme/fresh", join(s.projectsDir, "fresh")]]);
  const config = await loadConfig(s.configPath);
  expect(config.projects.map((p) => [p.name, p.description, p.repo])).toEqual([["fresh", "The fresh repo", "https://github.com/acme/fresh"]]);
  expect(readPending(session.id, s.deps.pendingDir)).toEqual([]);
});

test("sync_projects returns status cloning for a slow clone and reports the finished result on the next call", async () => {
  const s = scratch();
  const session = createSession({}); sessions.push(session.id);
  s.pending(session.id, ["slow"]);
  mocks.push(spyOn(worktrees, "syncSnapshot").mockResolvedValue({ path: "/snap", ref: "origin/main", fetched: true } as never));
  let finish!: () => void;
  const gate = new Promise<void>((r) => { finish = r; });
  const run: AsyncRunner = async (cmd, args) => {
    if (cmd === "gh") { await gate; mkdirSync(args[3]!, { recursive: true }); }
    return { status: 0, stdout: "", stderr: "" };
  };
  const call = await supervisorClient(session.id, s, { run, waitMs: 20 });
  const first = await call("sync_projects", { projects: ["slow"] });
  expect(first[0]).toMatchObject({ project: "slow", status: "cloning" });
  expect(first[0].note).toContain("sync_projects again");
  finish();
  await materializeWithin(session.id, "slow", { ...s.deps, run, waitMs: 2000 });
  const second = await call("sync_projects", { projects: ["slow"] });
  expect(second[0].project).toBe("slow");
  expect(second[0].status).not.toBe("cloning");
});

test("sync_projects reports a clone failure as a per-project error", async () => {
  const s = scratch();
  const session = createSession({}); sessions.push(session.id);
  s.pending(session.id, ["broken"]);
  const run: AsyncRunner = async () => ({ status: 1, stdout: "", stderr: "repository not found" });
  const call = await supervisorClient(session.id, s, { run });
  const result = await call("sync_projects", { projects: ["broken"] });
  expect(result[0]).toMatchObject({ project: "broken", status: "error" });
  expect(result[0].error).toContain("repository not found");
});

test("spawn_agent materializes a pending project before resolving it", async () => {
  const s = scratch();
  const session = createSession({}); sessions.push(session.id);
  s.pending(session.id, ["spawnable"]);
  const call = await supervisorClient(session.id, s);
  const result = await call("spawn_agent", { project: "spawnable", prompt: "do it" });
  expect(result.error).toContain("Plan not approved");
  expect(s.calls.length).toBe(1);
  expect((await loadConfig(s.configPath)).projects.map((p) => p.name)).toEqual(["spawnable"]);
});

test("materialize falls back to git clone when gh is missing", async () => {
  const s = scratch();
  s.pending("ses_fallback", ["fb"]);
  const calls: string[][] = [];
  const run: AsyncRunner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "gh") return { status: null, stdout: "", stderr: "spawn gh ENOENT" };
    mkdirSync(args[2]!, { recursive: true });
    return { status: 0, stdout: "", stderr: "" };
  };
  expect(await materializeProject("ses_fallback", "fb", { ...s.deps, run })).toBe("added");
  expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["gh repo", "git clone"]);
  expect(calls[1]![2]).toBe("https://github.com/acme/fb");
});

test("materialize refuses a destination holding something else and never clones over it", async () => {
  const s = scratch();
  s.pending("ses_refuse", ["taken"]);
  mkdirSync(join(s.projectsDir, "taken"));
  const run: AsyncRunner = async (_cmd, _args) => ({ status: 128, stdout: "", stderr: "not a git repository" });
  await expect(materializeProject("ses_refuse", "taken", { ...s.deps, run })).rejects.toThrow("is not a clone of acme/taken");
  expect((await loadConfig(s.configPath)).projects).toEqual([]);
});

test("materialize reuses an existing clone of the same repo", async () => {
  const s = scratch();
  s.pending("ses_reuse", ["there"]);
  const dest = join(s.projectsDir, "there");
  mkdirSync(dest);
  const run: AsyncRunner = async (_cmd, args) =>
    args[0] === "rev-parse" ? { status: 0, stdout: dest, stderr: "" } : { status: 0, stdout: "git@github.com:acme/there.git\n", stderr: "" };
  expect(await materializeProject("ses_reuse", "there", { ...s.deps, run })).toBe("added");
  expect((await loadConfig(s.configPath)).projects.map((p) => p.name)).toEqual(["there"]);
});

test("materialize sends SIGHUP only to a live serve holder", async () => {
  const run = async (kind: "serve" | "dashboard", alive: boolean, name: string) => {
    const s = scratch();
    const id = `ses_${name}`;
    s.pending(id, [name]);
    acquireDutiesLock(kind, { path: s.deps.dutiesLockPath, pid: 4242 });
    const sent: Array<[number, string]> = [];
    await materializeProject(id, name, { ...s.deps, alive: () => alive, signal: (pid, sig) => { sent.push([pid, sig]); } });
    releaseDutiesLock({ path: s.deps.dutiesLockPath, pid: 4242 });
    return sent;
  };
  expect(await run("serve", true, "one")).toEqual([[4242, "SIGHUP"]]);
  expect(await run("serve", false, "two")).toEqual([]);
  expect(await run("dashboard", true, "three")).toEqual([]);
});

test("ensureStarterConfig scaffolds a missing config once and leaves an existing one alone", () => {
  const path = join(tmp(), "nested", "config.ts");
  expect(ensureStarterConfig(path)).toBe(true);
  expect(readFileSync(path, "utf8")).toBe(STARTER_CONFIG);
  writeFileSync(path, "// mine");
  expect(ensureStarterConfig(path)).toBe(false);
  expect(readFileSync(path, "utf8")).toBe("// mine");
  expect(existsSync(path)).toBe(true);
});
