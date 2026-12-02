import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as store from "../src/artifacts/store";
import { buildAgentContext } from "../src/context/build";
import { MAX_GLOB_MATCHES, resolveSandboxPaths } from "../src/config/sandbox-paths";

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

  test("a trailing ** collapses to its literal directory instead of listing nested dirs and files", () => {
    const root = tree(["a/b/c/", "a/x.txt"]);
    expect(resolveSandboxPaths(writes(`${root}/a/**`)).sandbox?.writePaths).toEqual([`${root}/a`]);
  });

  test("** and **/* on a literal prefix grant the directory itself without walking a tree far over the cap", () => {
    const files = Array.from({ length: MAX_GLOB_MATCHES * 2 }, (_, i) => `.rbenv/versions/3.3.0/lib/f${i}.rb`);
    const root = tree(files);
    for (const pattern of [`${root}/.rbenv/**/*`, `${root}/.rbenv/**`, `${root}/.rbenv/**/**`]) {
      expect(resolveSandboxPaths(writes(pattern))).toEqual({ sandbox: writes(`${root}/.rbenv`), unmatched: [], tooBroad: [], redundant: [] });
    }
  });

  test("a trailing ** on a missing literal prefix is unmatched", () => {
    expect(resolveSandboxPaths(writes("/definitely/not/here/**/*")).unmatched).toEqual(["/definitely/not/here/**/*"]);
  });

  test("dir/*/** grants each matching directory and skips files at that level", () => {
    const root = tree(["versions/3.2.2/lib/a.rb", "versions/3.3.0/lib/b.rb", "versions/README"]);
    expect(resolveSandboxPaths(writes(`${root}/versions/*/**`)).sandbox?.writePaths).toEqual([
      `${root}/versions/3.2.2`, `${root}/versions/3.3.0`,
    ]);
  });

  test("** does not follow symlinks while walking", () => {
    const root = tree(["a/b/deep/", "outside/deep/"]);
    symlinkSync(join(root, "outside"), join(root, "a/link"));
    expect(resolveSandboxPaths(writes(`${root}/a/**/deep`)).sandbox?.writePaths).toEqual([`${root}/a/b/deep`]);
  });

  test("an entry under another entry in the same list is dropped, comparing whole path segments", () => {
    const root = tree(["a/b/c/", "a/bc/", "a/b/d/"]);
    const { sandbox } = resolveSandboxPaths({
      allowedDomains: [],
      readPaths: [`${root}/a/b/c`, `${root}/a/bcd`],
      writePaths: [`${root}/a/b/c`, `${root}/a/bc`, `${root}/a/b/`, `${root}/a/b/*`, `${root}/a/b`],
    });
    expect(sandbox?.readPaths).toEqual([`${root}/a/bcd`]);
    expect(sandbox?.writePaths).toEqual([`${root}/a/bc`, `${root}/a/b/`]);
  });

  test("a readPaths entry nested under another readPaths entry is reported as redundant with its covering entry", () => {
    const sandbox = {
      allowedDomains: [],
      readPaths: ["/h/.rbenv", "/h/.rbenv/versions/3.4.10/lib/ruby/3.4.0/rubygems/ssl_certs", "/h/.rbenv"],
      writePaths: [],
    };
    const r = resolveSandboxPaths(sandbox);
    expect(r.sandbox?.readPaths).toEqual(["/h/.rbenv"]);
    expect(r.redundant).toEqual([{ entry: "/h/.rbenv/versions/3.4.10/lib/ruby/3.4.0/rubygems/ssl_certs", coveredBy: "/h/.rbenv" }]);
  });

  test("a writePaths entry nested under another writePaths entry is reported as redundant", () => {
    const r = resolveSandboxPaths(writes("/h/.bundle/cache", "/h/.bundle"));
    expect(r.sandbox?.writePaths).toEqual(["/h/.bundle"]);
    expect(r.redundant).toEqual([{ entry: "/h/.bundle/cache", coveredBy: "/h/.bundle" }]);
  });

  test("readPaths at or under a writePaths entry are pruned and reported, since writable paths are readable", () => {
    const r = resolveSandboxPaths({
      allowedDomains: [],
      readPaths: ["/h/.rbenv/versions/3.4.10/ssl_certs", "/h/.bundle", "/h/.config/gcloud"],
      writePaths: ["/h/.rbenv", "/h/.bundle/"],
    });
    expect(r.sandbox).toEqual({ allowedDomains: [], readPaths: ["/h/.config/gcloud"], writePaths: ["/h/.rbenv", "/h/.bundle/"] });
    expect(r.redundant).toEqual([
      { entry: "/h/.rbenv/versions/3.4.10/ssl_certs", coveredBy: "/h/.rbenv" },
      { entry: "/h/.bundle", coveredBy: "/h/.bundle/" },
    ]);
  });

  test("a writePaths entry under a readPaths entry stays, since read access doesn't grant writes", () => {
    const r = resolveSandboxPaths({ allowedDomains: [], readPaths: ["/h/.rbenv"], writePaths: ["/h/.rbenv/versions/3.3.0/gems"] });
    expect(r.sandbox).toEqual({ allowedDomains: [], readPaths: ["/h/.rbenv"], writePaths: ["/h/.rbenv/versions/3.3.0/gems"] });
    expect(r.redundant).toEqual([]);
  });

  test("plain duplicates and overlapping glob matches are de-duplicated without being reported as redundant", () => {
    const root = tree(["v/1/", "v/2/"]);
    expect(resolveSandboxPaths(writes(`${root}/v/2`, `${root}/v/*`, `${root}/v/2/`)).redundant).toEqual([]);
  });

  test("a walking glob over MAX_GLOB_MATCHES (counted after collapsing its own nested matches) grants nothing and is reported as too broad", () => {
    const many = Array.from({ length: MAX_GLOB_MATCHES + 1 }, (_, i) => `gems/g${i}/lib/x.rb`);
    const root = tree([...many, "keep/"]);
    const broad = `${root}/gems/*`;
    const { sandbox, unmatched, tooBroad } = resolveSandboxPaths(writes(broad, `${root}/keep`, broad));
    expect(sandbox?.writePaths).toEqual([`${root}/keep`]);
    expect(unmatched).toEqual([]);
    expect(tooBroad).toEqual([broad]);
  });

  test("nested matches of one glob collapse before the cap, so a glob listing a dir and its contents stays granted", () => {
    const nested = Array.from({ length: MAX_GLOB_MATCHES + 1 }, (_, i) => `a/sub/f${i}`);
    const root = tree(nested);
    expect(resolveSandboxPaths(writes(`${root}/a/**/s*`)).sandbox?.writePaths).toEqual([`${root}/a/sub`]);
  });

  test("{a,b} braces, ? and [...] classes are supported", () => {
    const root = tree(["n/v1/", "n/v2/", "n/v3/", "n/other/"]);
    expect(resolveSandboxPaths(writes(`${root}/n/{v1,v3}`)).sandbox?.writePaths).toEqual([`${root}/n/v1`, `${root}/n/v3`]);
    expect(resolveSandboxPaths(writes(`${root}/n/v?`)).sandbox?.writePaths).toEqual([`${root}/n/v1`, `${root}/n/v2`, `${root}/n/v3`]);
    expect(resolveSandboxPaths(writes(`${root}/n/v[12]`)).sandbox?.writePaths).toEqual([`${root}/n/v1`, `${root}/n/v2`]);
  });

  test("literal entries pass through unchanged even when missing", () => {
    const sandbox = { allowedDomains: ["*.jfrog.io"], readPaths: ["/does/not/exist", "rel/path"], writePaths: ["/nope"] };
    expect(resolveSandboxPaths(sandbox)).toEqual({ sandbox, unmatched: [], tooBroad: [], redundant: [] });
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
    expect(resolveSandboxPaths(writes("/definitely/not/here/*"))).toEqual({ sandbox: undefined, unmatched: ["/definitely/not/here/*"], tooBroad: [], redundant: [] });
    expect(resolveSandboxPaths(undefined)).toEqual({ sandbox: undefined, unmatched: [], tooBroad: [], redundant: [] });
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

  test("names too-broad patterns and tells the agent to use a directory instead", () => {
    const body = context({ sandbox: writes("/h/.bundle"), tooBroadSandboxPatterns: ["/h/.rbenv/**/*.rb", "/h/gems/*"] });
    expect(body).toContain(
      "These agentSandbox patterns matched too many paths and were not granted: /h/.rbenv/**/*.rb, /h/gems/*. Use a directory entry instead, since a directory grants its whole subtree.",
    );
  });

  test("omits the too-broad line when no pattern was too broad", () => {
    expect(context({ sandbox: writes("/h/.bundle"), tooBroadSandboxPatterns: [] })).not.toContain("too many paths");
  });
});
