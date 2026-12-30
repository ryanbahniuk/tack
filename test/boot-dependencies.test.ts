import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as connection from "../src/db/connection";
import { createAgent, createSession, getBootLink, listBootLinks, migrate, setAgentWorktree } from "../src/db";
import { bootSession, listSessionServers, restartServers, unbootSession } from "../src/boot";
import { bootDependencies } from "../src/boot/dependencies";
import { loadConfig } from "../src/config/load";
import type { TackConfig } from "../src/config/schema";
import { dependencyCheckoutPath } from "../src/worktree/worktree";

const MODEL = `models: [{ key: "m", provider: "p", name: "m", version: "1", runtime: "codex", id: "m" }], roles: { supervisor: "m", summary: "m" }, personas: [{ name: "builder", description: "Build", model: "m", runtime: "codex", permissions: {} }, { name: "monitor", description: "Monitor", model: "m", runtime: "codex", permissions: {} }, { name: "fixer", description: "Fix", model: "m", runtime: "codex", permissions: { access: "write" } }]`;
async function loadProjects(projects: object[]) {
  const dir = mkdtempSync(join(tmpdir(), "tack-deps-config-"));
  const file = join(dir, "config.ts");
  writeFileSync(file, `export default { ${MODEL}, projects: ${JSON.stringify(projects.map((p) => ({ path: dir, description: "d", ...p })))} }`);
  try { return await loadConfig(file); } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("boot.dependsOn config validation", () => {
  test("accepts dependencies on configured, bootable projects", async () => {
    const config = await loadProjects([{ name: "client", boot: { run: "dev", dependsOn: ["service"] } }, { name: "service", boot: { run: "rails s" } }]);
    expect(config.projects[0]!.boot?.dependsOn).toEqual(["service"]);
  });
  test("rejects an unknown project", async () => {
    await expect(loadProjects([{ name: "client", boot: { run: "dev", dependsOn: ["nope"] } }])).rejects.toThrow('projects.client.boot.dependsOn: "nope" is not a configured project');
  });
  test("rejects a dependency without boot", async () => {
    await expect(loadProjects([{ name: "client", boot: { run: "dev", dependsOn: ["lib"] } }, { name: "lib" }])).rejects.toThrow('"lib" has no boot configuration');
  });
  test("rejects a self reference", async () => {
    await expect(loadProjects([{ name: "client", boot: { run: "dev", dependsOn: ["client"] } }])).rejects.toThrow("lists client itself");
  });
  test("rejects a cycle and reports its path", async () => {
    await expect(loadProjects([
      { name: "a", boot: { run: "x", dependsOn: ["b"] } }, { name: "b", boot: { run: "x", dependsOn: ["c"] } }, { name: "c", boot: { run: "x", dependsOn: ["a"] } },
    ])).rejects.toThrow("a → b → c → a");
  });
});

describe("bootDependencies", () => {
  const projects = (deps: Record<string, string[]>) => ({ projects: Object.entries(deps).map(([name, dependsOn]) => ({ name, boot: { dependsOn } })) });
  test("returns the transitive closure with dependencies first, each once", () => {
    const order = bootDependencies(projects({ web: ["api", "auth"], api: ["db", "auth"], auth: ["db"], db: [] }), "web");
    expect(order).toEqual(["db", "auth", "api"]);
  });
  test("a project without dependencies has none", () => {
    expect(bootDependencies(projects({ web: [] }), "web")).toEqual([]);
  });
  test("throws on a cycle even when validation was bypassed", () => {
    expect(() => bootDependencies(projects({ web: ["api"], api: ["web"] }), "web")).toThrow("Boot dependency cycle: web → api → web");
  });
});

function git(args: string[], cwd: string) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

describe("bootSession with dependencies", () => {
  let root: string; let db: Database; let mock: ReturnType<typeof spyOn>;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tack-boot-deps-"));
    db = new Database(":memory:"); migrate(db);
    mock = spyOn(connection, "getDb").mockReturnValue(db);
  });
  afterEach(() => {
    for (const row of db.query("SELECT DISTINCT session_id FROM boot_links").all() as { session_id: string }[]) unbootSession(null, row.session_id);
    mock.mockRestore(); db.close(); rmSync(root, { recursive: true, force: true });
  });
  const events = () => readFileSync(join(root, "events"), "utf8").trim().split("\n");
  const recipe = (name: string, dependsOn?: string[]) => ({ up: [`echo ${name}:{agent}:{branch} >> ${join(root, "events")}`], down: [`echo down-${name} >> ${join(root, "events")}`], ...(dependsOn ? { dependsOn } : {}) });
  const worktree = (sessionId: string, project: string) => { const a = createAgent({ sessionId, projectName: project }); setAgentWorktree(a.id, root, `b-${a.id}`); return a; };

  test("boots dependencies first, once per call, and reports which project pulled them in", () => {
    const config = { bootRecipes: {}, projects: [
      { name: "web", path: root, boot: recipe("web", ["api", "db"]) }, { name: "admin", path: root, boot: recipe("admin", ["api"]) },
      { name: "api", path: root, boot: recipe("api", ["db"]) }, { name: "db", path: root, boot: recipe("db") },
    ] } as unknown as TackConfig;
    const session = createSession({});
    const agents = Object.fromEntries(["web", "admin", "api", "db"].map((p) => [p, worktree(session.id, p).id]));
    const outcomes = bootSession(config, session.id, { projects: ["web", "admin"] });
    expect(outcomes.map((o) => [o.project, o.status, o.dependencyOf])).toEqual([["db", "booted", "web"], ["api", "booted", "web"], ["web", "booted", undefined], ["admin", "booted", undefined]]);
    expect(events()).toEqual([`db:${agents.db}:b-${agents.db}`, `api:${agents.api}:b-${agents.api}`, `web:${agents.web}:b-${agents.web}`, `admin:${agents.admin}:b-${agents.admin}`]);
  });

  test("a dependency already running in the session is left alone unless requested", () => {
    const config = { bootRecipes: {}, projects: [{ name: "web", path: root, boot: recipe("web", ["api"]) }, { name: "api", path: root, boot: recipe("api") }] } as unknown as TackConfig;
    const session = createSession({}); worktree(session.id, "web"); worktree(session.id, "api");
    bootSession(config, session.id, { projects: ["api"] });
    expect(bootSession(config, session.id, { projects: ["web"] }).map((o) => o.project)).toEqual(["web"]);
    expect(events().filter((e) => e.startsWith("api")).length).toBe(1);
  });

  test("a locked dependency surfaces as locked, the dependent still boots, and steal takes it over", () => {
    const config = { bootRecipes: {}, projects: [{ name: "web", path: root, boot: recipe("web", ["api"]) }, { name: "api", path: root, boot: recipe("api") }] } as unknown as TackConfig;
    const other = createSession({}); worktree(other.id, "api");
    const session = createSession({}); worktree(session.id, "web"); worktree(session.id, "api");
    bootSession(config, other.id, { projects: ["api"] });
    const outcomes = bootSession(config, session.id, { projects: ["web"] });
    expect(outcomes).toMatchObject([{ project: "api", status: "locked", holder: other.id, dependencyOf: "web" }, { project: "web", status: "booted" }]);
    const stolen = bootSession(config, session.id, { projects: ["web"], steal: true });
    expect(stolen[0]).toMatchObject({ project: "api", status: "booted", dependencyOf: "web", displaced: { sessionId: other.id } });
    expect(getBootLink("api")?.session_id).toBe(session.id);
  });

  test("a failed dependency carries its error and does not stop the dependent", () => {
    const config = { bootRecipes: {}, projects: [{ name: "web", path: root, boot: recipe("web", ["api"]) }, { name: "api", path: root, boot: { up: ["false"] } }] } as unknown as TackConfig;
    const session = createSession({}); worktree(session.id, "web"); worktree(session.id, "api");
    const outcomes = bootSession(config, session.id, { projects: ["web"] });
    expect(outcomes[0]).toMatchObject({ project: "api", status: "failed", dependencyOf: "web" });
    expect(outcomes[0]!.error).toContain("Command failed");
    expect(outcomes[1]).toMatchObject({ project: "web", status: "booted" });
  });

  test("unbooting one project leaves its dependencies running", () => {
    const config = { bootRecipes: {}, projects: [{ name: "web", path: root, boot: recipe("web", ["api"]) }, { name: "api", path: root, boot: recipe("api") }] } as unknown as TackConfig;
    const session = createSession({}); worktree(session.id, "web"); worktree(session.id, "api");
    bootSession(config, session.id, { projects: ["web"] });
    unbootSession(config, session.id, { projects: ["web"] });
    expect(listBootLinks(session.id).map((r) => r.project_name)).toEqual(["api"]);
  });

  describe("dependency checkouts", () => {
    let repo: string;
    let head: string;
    beforeEach(() => {
      const origin = join(root, "origin");
      git(["init", "-q", "-b", "main", origin], root);
      git(["config", "commit.gpgsign", "false"], origin);
      writeFileSync(join(origin, "README"), "hi"); git(["add", "."], origin); git(["commit", "-qm", "init"], origin);
      head = git(["rev-parse", "HEAD"], origin);
      repo = join(root, "api-repo");
      git(["clone", "-q", origin, repo], root);
      git(["checkout", "-qb", "local-work"], repo);
    });
    const config = () => ({ bootRecipes: {}, projects: [{ name: "web", path: root, boot: recipe("web", ["api"]) }, { name: "api", path: repo, boot: recipe("api") }] } as unknown as TackConfig);

    test("with no session worktree a dependency boots from a detached checkout of the default branch", () => {
      const session = createSession({}); worktree(session.id, "web");
      expect(bootSession(config(), session.id, { projects: ["web"] })[0]).toMatchObject({ project: "api", status: "booted", dependencyOf: "web", defaultBranch: "main" });
      const path = dependencyCheckoutPath(session.id, "api");
      expect(git(["rev-parse", "HEAD"], path)).toBe(head);
      expect(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: path }).status).not.toBe(0);
      expect(events()[0]).toBe("api::main");
      expect(getBootLink("api")).toMatchObject({ agent_id: null, worktree_path: path });
      expect(listSessionServers(config(), session.id).find((s) => s.project === "api")).toMatchObject({ agentId: null, dependencyCheckout: true });
    });

    test("the checkout is created once and reused on the next boot", () => {
      const session = createSession({}); worktree(session.id, "web");
      bootSession(config(), session.id, { projects: ["web"] });
      const path = dependencyCheckoutPath(session.id, "api");
      writeFileSync(join(path, "marker"), "kept");
      unbootSession(config(), session.id);
      bootSession(config(), session.id, { projects: ["web"] });
      expect(readFileSync(join(path, "marker"), "utf8")).toBe("kept");
      expect(getBootLink("api")?.worktree_path).toBe(path);
    });

    test("several distinct worktrees require a choice while the dependent boots", () => {
      const session = createSession({}); worktree(session.id, "web"); const first = worktree(session.id, "api");
      const second = createAgent({ sessionId: session.id, projectName: "api" }); setAgentWorktree(second.id, repo, "second");
      const outcomes = bootSession(config(), session.id, { projects: ["web"] });
      expect(outcomes[0]).toMatchObject({ project: "api", status: "failed", dependencyOf: "web", choices: [{ agentId: first.id }, { agentId: second.id }] });
      expect(outcomes[1]).toMatchObject({ project: "web", status: "booted" });
      expect(getBootLink("api")).toBeNull();
      expect(bootSession(config(), session.id, { projects: ["api"], agents: { api: second.id } })[0]).toMatchObject({ status: "booted" });
      expect(getBootLink("api")?.worktree_path).toBe(repo);
    });

    test("an explicit boot prefers a new session worktree over an earlier checkout", () => {
      const session = createSession({});
      expect(bootSession(config(), session.id, { projects: ["api"] })[0]).toMatchObject({ status: "booted", defaultBranch: "main" });
      unbootSession(config(), session.id, { projects: ["api"] });
      const agent = worktree(session.id, "api");
      expect(bootSession(config(), session.id, { projects: ["api"] })[0]).toMatchObject({ status: "booted" });
      expect(getBootLink("api")?.agent_id).toBe(agent.id);
    });

    test("restarting an agentless dependency row restarts it from its checkout", () => {
      const session = createSession({}); worktree(session.id, "web");
      bootSession(config(), session.id, { projects: ["web"] });
      worktree(session.id, "api");
      expect(restartServers(config(), session.id, { projects: ["api"] })[0]).toMatchObject({ project: "api", status: "booted" });
      expect(getBootLink("api")).toMatchObject({ agent_id: null, worktree_path: dependencyCheckoutPath(session.id, "api") });
    });
  });
});
