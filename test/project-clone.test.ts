import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { REPOS_DIR } from "../src/paths";
import {
  cloneDestination,
  defaultRunner,
  materializeRepo,
  parseGitHubRepo,
  sameGitHubRepo,
  type CommandRunner,
} from "../src/projects/clone";
import { addProjectsToConfig } from "../src/config/edit";
import { loadConfig } from "../src/config/load";

const dirs: string[] = [];
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-clone-")));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const REF = { owner: "acme", repo: "widgets", canonicalUrl: "https://github.com/acme/widgets" };

describe("parseGitHubRepo", () => {
  test.each([
    "https://github.com/acme/widgets",
    "https://github.com/acme/widgets.git",
    "https://github.com/acme/widgets/",
    "http://github.com/acme/widgets",
    "https://www.github.com/acme/widgets",
    "https://github.com/acme/widgets/tree/main/src/x",
    "https://github.com/acme/widgets?tab=readme",
    "github.com/acme/widgets",
    "git@github.com:acme/widgets",
    "git@github.com:acme/widgets.git",
    "ssh://git@github.com/acme/widgets",
    "ssh://git@github.com/acme/widgets.git",
    "  https://github.com/acme/widgets  ",
  ])("accepts %s", (input) => {
    expect(parseGitHubRepo(input)).toEqual(REF);
  });

  test.each([
    "./widgets",
    "~/Code/widgets",
    "/abs/widgets",
    "widgets",
    "acme/widgets",
    "https://gitlab.com/acme/widgets",
    "https://github.com/onlyowner",
    "https://github.com/onlyowner/",
    "https://github.com/acme/..",
    "git@gitlab.com:acme/widgets.git",
    "",
  ])("rejects %p", (input) => {
    expect(parseGitHubRepo(input)).toBeNull();
  });
});

describe("cloneDestination", () => {
  test("defaults to the Tack-managed repos dir by owner and repo", () => {
    expect(cloneDestination(REF)).toBe(join(REPOS_DIR, "acme", "widgets"));
  });

  test("uses <projectsDir>/<repo> when projectsDir is set, expanding ~", () => {
    expect(cloneDestination(REF, "/srv/code")).toBe("/srv/code/widgets");
    expect(cloneDestination(REF, "~/Code")).toBe(join(homedir(), "Code", "widgets"));
  });
});

describe("sameGitHubRepo", () => {
  test("matches https and ssh forms of the same repo, case-insensitively", () => {
    expect(sameGitHubRepo("git@github.com:acme/widgets.git", REF)).toBe(true);
    expect(sameGitHubRepo("https://github.com/ACME/Widgets", REF)).toBe(true);
    expect(sameGitHubRepo("ssh://git@github.com/acme/widgets", REF)).toBe(true);
  });

  test("does not match another repo or a non-GitHub remote", () => {
    expect(sameGitHubRepo("https://github.com/acme/gadgets", REF)).toBe(false);
    expect(sameGitHubRepo("https://github.com/other/widgets", REF)).toBe(false);
    expect(sameGitHubRepo("/local/bare/widgets.git", REF)).toBe(false);
  });
});

describe("materializeRepo", () => {
  function bareRepo(): string {
    const bare = join(tempDir(), "widgets.git");
    execFileSync("git", ["init", "--bare", "-q", bare]);
    return bare;
  }

  function recording(rewriteCloneTo?: string): { run: CommandRunner; calls: string[][] } {
    const calls: string[][] = [];
    const run: CommandRunner = (cmd, args, cwd) => {
      calls.push([cmd, ...args]);
      const real = rewriteCloneTo && args[0] === "clone" ? ["clone", rewriteCloneTo, ...args.slice(2)] : args;
      return defaultRunner(cmd, real, cwd);
    };
    return { run, calls };
  }

  test("clones into a nested destination that does not exist yet, passing the URL as given", () => {
    const { run, calls } = recording(bareRepo());
    const dest = join(tempDir(), "deep", "nested", "widgets");
    const result = materializeRepo("git@github.com:acme/widgets.git", REF, dest, run);
    expect(result).toEqual({ status: "cloned", path: dest });
    expect(existsSync(join(dest, ".git"))).toBe(true);
    expect(calls).toContainEqual(["git", "clone", "git@github.com:acme/widgets.git", dest]);
  });

  test("reuses an existing clone whose origin is the same GitHub repo without cloning again", () => {
    const dest = join(tempDir(), "widgets");
    execFileSync("git", ["clone", "-q", bareRepo(), dest], { stdio: "ignore" });
    execFileSync("git", ["remote", "set-url", "origin", "git@github.com:Acme/Widgets.git"], { cwd: dest });
    const { run, calls } = recording();
    expect(materializeRepo("https://github.com/acme/widgets", REF, dest, run)).toEqual({ status: "reused", path: dest });
    expect(calls.some((c) => c[1] === "clone")).toBe(false);
  });

  test("skips a destination that is a clone of another repo", () => {
    const dest = join(tempDir(), "widgets");
    execFileSync("git", ["clone", "-q", bareRepo(), dest], { stdio: "ignore" });
    execFileSync("git", ["remote", "set-url", "origin", "https://github.com/acme/gadgets"], { cwd: dest });
    const result = materializeRepo("https://github.com/acme/widgets", REF, dest);
    expect(result).toEqual({ status: "skipped", reason: `${dest} exists and is not a clone of acme/widgets` });
  });

  test("skips a plain directory, even one nested inside another repo", () => {
    const outer = join(tempDir(), "outer");
    execFileSync("git", ["clone", "-q", bareRepo(), outer], { stdio: "ignore" });
    execFileSync("git", ["remote", "set-url", "origin", "https://github.com/acme/widgets"], { cwd: outer });
    const dest = join(outer, "widgets");
    mkdirSync(dest);
    expect(materializeRepo("https://github.com/acme/widgets", REF, dest).status).toBe("skipped");
  });

  test("returns git's stderr when the clone fails and leaves no destination", () => {
    const dest = join(tempDir(), "widgets");
    const run: CommandRunner = () => ({ status: 128, stdout: "", stderr: "fatal: repository not found\n" });
    const result = materializeRepo("https://github.com/acme/widgets", REF, dest, run);
    expect(result).toEqual({ status: "skipped", reason: "git clone of acme/widgets failed: fatal: repository not found" });
    expect(existsSync(dest)).toBe(false);
  });
});

describe("project repo field in config", () => {
  test("addProjectsToConfig writes repo after path and leaves entries without it byte-identical", async () => {
    const existing = `{ name: "old", path: "/srv/old", description: "Old repo.", metadata: { language: "Go", frameworks: [] } }`;
    const path = join(tempDir(), "config.ts");
    writeFileSync(path, `export default {
  projects: [
    ${existing},
  ],
  models: [{ key: "m", provider: "p", name: "m", version: "1", runtime: "codex", id: "m" }],
  roles: { supervisor: "m", summary: "m" }, personas: [{ name: "builder", description: "Build", model: "m", runtime: "codex", permissions: {} }, { name: "monitor", description: "Monitor", model: "m", runtime: "codex", permissions: {} }, { name: "fixer", description: "Fix", model: "m", runtime: "codex", permissions: { access: "write" } }],
};
`);
    await addProjectsToConfig(path, [
      { name: "widgets", path: "/srv/widgets", repo: "https://github.com/acme/widgets", description: "Widgets." },
    ]);
    const src = readFileSync(path, "utf8");
    expect(src).toContain(`    ${existing},\n`);
    expect(src).toContain(`{ name: "widgets", path: "/srv/widgets", repo: "https://github.com/acme/widgets", description: "Widgets." }`);
    expect(src.match(/repo:/g)).toHaveLength(1);

    const config = await loadConfig(path);
    expect(config.projects.map((p) => p.repo)).toEqual([undefined, "https://github.com/acme/widgets"]);
  });

  test("projectsDir loads home-expanded", async () => {
    const path = join(tempDir(), "config.ts");
    writeFileSync(path, `export default {
  projectsDir: "~/Code",
  models: [{ key: "m", provider: "p", name: "m", version: "1", runtime: "codex", id: "m" }],
  roles: { supervisor: "m", summary: "m" }, personas: [{ name: "builder", description: "Build", model: "m", runtime: "codex", permissions: {} }, { name: "monitor", description: "Monitor", model: "m", runtime: "codex", permissions: {} }, { name: "fixer", description: "Fix", model: "m", runtime: "codex", permissions: { access: "write" } }],
};
`);
    expect((await loadConfig(path)).projectsDir).toBe(join(homedir(), "Code"));
  });
});
