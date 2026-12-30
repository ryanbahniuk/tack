import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as connection from "../src/db/connection";
import { createSession, migrate } from "../src/db";
import { bootedFrontends } from "../src/boot";
import { loadConfig } from "../src/config/load";
import { serializeProjects } from "../src/config/edit";
import type { TackConfig } from "../src/config/schema";

test("frontend projects require an inline or recipe boot URL", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".frontend-test-"));
  try {
    const base = 'models: [{ key: "m", provider: "p", name: "m", version: "1", runtime: "codex", id: "m" }], roles: { supervisor: "m", summary: "m" }, personas: [{ name: "builder", description: "Build", model: "m", runtime: "codex", permissions: {} }, { name: "monitor", description: "Monitor", model: "m", runtime: "codex", permissions: {} }, { name: "fixer", description: "Fix", model: "m", runtime: "codex", permissions: { access: "write" } }]';
    const load = async (name: string, project: string, recipes = "{}") => {
      const file = join(dir, `${name}.ts`);
      writeFileSync(file, `export default { ${base}, bootRecipes: ${recipes}, projects: [{ name: "web", path: "/tmp", description: "web", ${project} }] }`);
      return loadConfig(file);
    };
    await expect(load("missing", "frontend: true")).rejects.toThrow("projects.web.frontend is true but it has no boot url; set boot.url (or a url on its boot recipe) to the address the app serves");
    expect((await load("inline", 'frontend: true, boot: { url: "http://localhost:3001" }')).projects[0]?.frontend).toBe(true);
    expect((await load("recipe", 'frontend: true, boot: { recipe: "dev" }', '{ dev: { url: "http://localhost:3001" } }')).projects[0]?.frontend).toBe(true);
    await load("absent", "");
    await load("false", "frontend: false");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("booted frontends use readable stored URLs and sort by project", () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-frontend-plans-"));
  const db = new Database(":memory:"); migrate(db);
  const mock = spyOn(connection, "getDb").mockReturnValue(db);
  try {
    const session = createSession({});
    const rows = [["z", "running", "http://localhost/z"], ["a", "booted", "http://localhost/a"], ["backend", "running", "http://localhost/backend"], ["starting", "booting", "http://localhost/starting"], ["failed", "failed", "http://localhost/failed"], ["empty", "running", ""], ["missing", "running", null]] as const;
    for (const [name, status, url] of rows) {
      const path = join(dir, `${name}.json`);
      if (url !== null) writeFileSync(path, JSON.stringify({ url }));
      db.query("INSERT INTO boot_links (lock, session_id, project_name, status, plan_path, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(name, session.id, name, status, path, new Date().toISOString());
    }
    const config = { projects: rows.map(([name]) => ({ name, frontend: name !== "backend" })) } as TackConfig;
    expect(bootedFrontends(config, session.id)).toEqual([{ project: "a", url: "http://localhost/a" }, { project: "z", url: "http://localhost/z" }]);
  } finally { mock.mockRestore(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("project rewrites preserve the frontend flag", () => {
  expect(serializeProjects([{ name: "web", path: "/tmp", description: "web", frontend: true }], "")).toContain("frontend: true");
});
