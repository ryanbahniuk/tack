import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as store from "../src/artifacts/store";
import { buildAgentContext } from "../src/context/build";
import { resolveSandboxPaths } from "../src/config/sandbox-paths";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(paths: string[]): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tack-globs-")));
  dirs.push(root);
  for (const p of paths) {
    if (p.endsWith("/")) mkdirSync(join(root, p), { recursive: true });
    else { mkdirSync(join(root, p, ".."), { recursive: true }); writeFileSync(join(root, p), ""); }
  }
  return root;
}

const writes = (...writePaths: string[]) => ({ allowedDomains: [], readPaths: [], writePaths });

describe("resolveSandboxPaths", () => {
  test("* expands to every installed version dir, sorted", () => {
    const root = tree(["versions/3.3.0/lib/ruby/gems/3.3.0/", "versions/3.2.2/lib/ruby/gems/3.2.0/", "versions/3.4.1/"]);
    const { sandbox, unmatched } = resolveSandboxPaths(writes(`${root}/versions/*/lib/ruby/gems/*`));
    expect(sandbox?.writePaths).toEqual([
      `${root}/versions/3.2.2/lib/ruby/gems/3.2.0`,
      `${root}/versions/3.3.0/lib/ruby/gems/3.3.0`,
    ]);
    expect(unmatched).toEqual([]);
  });

  test("** matches nested dirs and files at any depth", () => {
    const root = tree(["a/b/c/", "a/x.txt"]);
    expect(resolveSandboxPaths(writes(`${root}/a/**`)).sandbox?.writePaths).toEqual([
      `${root}/a/b`, `${root}/a/b/c`, `${root}/a/x.txt`,
    ]);
  });

  test("** does not follow symlinks while walking", () => {
    const root = tree(["a/b/", "outside/deep/"]);
    symlinkSync(join(root, "outside"), join(root, "a/link"));
    expect(resolveSandboxPaths(writes(`${root}/a/**`)).sandbox?.writePaths).toEqual([`${root}/a/b`, `${root}/a/link`]);
  });

  test("{a,b} braces, ? and [...] classes are supported", () => {
    const root = tree(["n/v1/", "n/v2/", "n/v3/", "n/other/"]);
    expect(resolveSandboxPaths(writes(`${root}/n/{v1,v3}`)).sandbox?.writePaths).toEqual([`${root}/n/v1`, `${root}/n/v3`]);
    expect(resolveSandboxPaths(writes(`${root}/n/v?`)).sandbox?.writePaths).toEqual([`${root}/n/v1`, `${root}/n/v2`, `${root}/n/v3`]);
    expect(resolveSandboxPaths(writes(`${root}/n/v[12]`)).sandbox?.writePaths).toEqual([`${root}/n/v1`, `${root}/n/v2`]);
  });

  test("literal entries pass through unchanged even when missing", () => {
    const sandbox = { allowedDomains: ["*.jfrog.io"], readPaths: ["/does/not/exist", "rel/path"], writePaths: ["/nope"] };
    expect(resolveSandboxPaths(sandbox)).toEqual({ sandbox, unmatched: [] });
  });

  test("an unmatched glob is dropped, never passed literally, and reported once", () => {
    const root = tree(["x/"]);
    const missingPrefix = `${root}/missing/*/gems`;
    const noMatch = `${root}/x/*.gem`;
    const { sandbox, unmatched } = resolveSandboxPaths({
      allowedDomains: [], readPaths: [noMatch], writePaths: [missingPrefix, noMatch, `${root}/keep`],
    });
    expect(sandbox).toEqual({ allowedDomains: [], readPaths: [], writePaths: [`${root}/keep`] });
    expect(unmatched).toEqual([noMatch, missingPrefix]);
  });

  test("all globs unmatched with no other allowances yields no sandbox, keeping the default argv", () => {
    expect(resolveSandboxPaths(writes("/definitely/not/here/*"))).toEqual({ sandbox: undefined, unmatched: ["/definitely/not/here/*"] });
    expect(resolveSandboxPaths(undefined)).toEqual({ sandbox: undefined, unmatched: [] });
  });

  test("a static prefix that is a file yields zero matches, not an error", () => {
    const root = tree(["file"]);
    expect(resolveSandboxPaths(writes(`${root}/file/*`)).unmatched).toEqual([`${root}/file/*`]);
  });

  test("matches are de-duplicated against literals and other globs, in config order", () => {
    const root = tree(["v/1/", "v/2/"]);
    const { sandbox } = resolveSandboxPaths(writes(`${root}/v/2`, `${root}/v/*`, `${root}/v/{1,2}`, `${root}/v/1`));
    expect(sandbox?.writePaths).toEqual([`${root}/v/2`, `${root}/v/1`]);
  });

  test("allowedDomains wildcards are left untouched", () => {
    const sandbox = { allowedDomains: ["*.rubygems.org"], readPaths: [], writePaths: [] };
    expect(resolveSandboxPaths(sandbox).sandbox).toEqual(sandbox);
  });

  test("a ~/ glob expands under the home directory", () => {
    const home = tree([".rbenv/versions/3.3.0/lib/ruby/gems/3.3.0/", ".rbenv/versions/3.2.2/lib/ruby/gems/3.2.0/"]);
    const code =
      `const { expandHome } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/paths.ts"))});` +
      `const { resolveSandboxPaths } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/config/sandbox-paths.ts"))});` +
      `const r = resolveSandboxPaths({ allowedDomains: [], readPaths: [], writePaths: [expandHome("~/.rbenv/versions/*/lib/ruby/gems/*")] });` +
      `console.log(JSON.stringify(r.sandbox.writePaths));`;
    const r = Bun.spawnSync([process.execPath, "-e", code], { env: { ...process.env, HOME: home }, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    expect(JSON.parse(r.stdout.toString())).toEqual([
      `${home}/.rbenv/versions/3.2.2/lib/ruby/gems/3.2.0`,
      `${home}/.rbenv/versions/3.3.0/lib/ruby/gems/3.3.0`,
    ]);
  });
});

describe("agent context sandbox section", () => {
  function context(parts: Partial<Parameters<typeof buildAgentContext>[0]>): string {
    let written = "";
    const writer = spyOn(store, "writeContextFile").mockImplementation((_s, _n, body) => { written = body; return "/dev/null"; });
    try {
      buildAgentContext({ sessionId: "s", agentId: "a", projectName: "p", ...parts }, "/nonexistent/guidance.md");
    } finally {
      writer.mockRestore();
    }
    return written;
  }

  test("names unmatched patterns so the agent can report them", () => {
    const body = context({ sandbox: writes("/h/.bundle"), unmatchedSandboxPatterns: ["/h/.rbenv/versions/*/gems", "/h/.nodenv/*"] });
    expect(body).toContain("Writable outside your worktree: /h/.bundle.");
    expect(body).toContain("These agentSandbox patterns matched nothing on disk: /h/.rbenv/versions/*/gems, /h/.nodenv/*.");
  });

  test("omits the unmatched line when every pattern matched", () => {
    expect(context({ sandbox: writes("/h/.bundle"), unmatchedSandboxPatterns: [] })).not.toContain("matched nothing");
  });
});
