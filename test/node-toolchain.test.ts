import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { unreadablePathDirs } from "../src/config/path-access";
import { prependPath, resolveNvmNodeBin } from "../src/agent/node-toolchain";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "tack-nvm-"));
  dirs.push(home);
  const worktree = join(home, "worktree");
  const nvm = join(home, ".nvm");
  mkdirSync(worktree);
  const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  const install = (version: string) => { const bin = join(nvm, "versions/node", version, "bin"); mkdirSync(bin, { recursive: true }); return { version, bin }; };
  return { home, worktree, nvm, write, install, resolve: () => resolveNvmNodeBin(worktree, {}, home) };
}

for (const [spec, version] of [["24", "v24.10.2"], ["v24", "v24.10.2"], ["24.1", "v24.1.9"], ["v24.1.0", "v24.1.0"]]) {
  test(`.nvmrc ${spec} picks the highest installed matching numeric segments`, () => {
    const f = fixture();
    for (const v of ["v24.1.0", "v24.1.9", "v24.10.2", "v22.9.0", "v25.0.0"]) f.install(v);
    f.write(join(f.worktree, ".nvmrc"), `  ${spec} # project Node\n22`);
    f.write(join(f.worktree, ".node-version"), "22");
    expect(f.resolve()).toEqual({ version, bin: join(f.nvm, "versions/node", version!, "bin") });
  });
}

test(".node-version is used when .nvmrc is missing", () => {
  const f = fixture(); const expected = f.install("v24.1.0");
  f.write(join(f.worktree, ".node-version"), "24.1\n");
  expect(f.resolve()).toEqual(expected);
});

test("default alias is used when neither project version file exists", () => {
  const f = fixture(); const expected = f.install("v24.1.0");
  f.write(join(f.nvm, "alias/default"), "24 # default\n22");
  expect(f.resolve()).toEqual(expected);
});

test("lts wildcard aliases follow lts/iron and custom aliases to a version", () => {
  const f = fixture(); const expected = f.install("v24.1.0");
  f.write(join(f.worktree, ".nvmrc"), "lts/*");
  f.write(join(f.nvm, "alias/lts/*"), "lts/iron");
  f.write(join(f.nvm, "alias/lts/iron"), "custom");
  f.write(join(f.nvm, "alias/custom"), "24");
  expect(f.resolve()).toEqual(expected);
});

for (const spec of ["node", "stable"]) test(`${spec} selects the highest installed version`, () => {
  const f = fixture(); f.install("v9.9.9"); const expected = f.install("v24.10.0");
  f.write(join(f.worktree, ".nvmrc"), spec);
  expect(f.resolve()).toEqual(expected);
});

for (const spec of ["23", "lts/unknown", "", "default"]) test(`${JSON.stringify(spec)} without a matching version or alias returns null`, () => {
  const f = fixture(); f.install("v24.1.0"); f.write(join(f.worktree, ".nvmrc"), spec);
  expect(f.resolve()).toBeNull();
});

test("NVM_DIR overrides the home-directory installation", () => {
  const f = fixture(); const expected = f.install("v24.1.0");
  f.write(join(f.worktree, ".nvmrc"), "24");
  expect(resolveNvmNodeBin(f.worktree, { NVM_DIR: f.nvm }, "/missing-home")).toEqual(expected);
});

test("a missing nvm installation returns null", () => { expect(fixture().resolve()).toBeNull(); });

test("a matching version without a bin directory returns null", () => {
  const f = fixture(); f.install("v24.1.0");
  mkdirSync(join(f.nvm, "versions/node/v24.2.0"));
  f.write(join(f.worktree, ".nvmrc"), "24");
  expect(f.resolve()).toBeNull();
});

test("alias cycles stop after five hops and five-hop chains resolve", () => {
  const f = fixture(); const expected = f.install("v24.1.0");
  f.write(join(f.worktree, ".nvmrc"), "a0");
  for (let i = 0; i < 5; i++) f.write(join(f.nvm, `alias/a${i}`), i === 4 ? "24" : `a${i + 1}`);
  expect(f.resolve()).toEqual(expected);
  f.write(join(f.nvm, "alias/a4"), "a0");
  expect(f.resolve()).toBeNull();
});

test("prependPath preserves the environment, removes duplicates and handles absent PATH", () => {
  const env = { PATH: ["/bin", "/node", "/usr/bin", "/node"].join(delimiter), TOKEN: "inherited" };
  expect(prependPath(env, "/node")).toEqual({ ...env, PATH: ["/node", "/bin", "/usr/bin"].join(delimiter) });
  expect(env.PATH).toEndWith("/node");
  expect(prependPath({}, "/node")).toEqual({ PATH: "/node" });
});

test("the resolved nvm bin is reported as unreadable until nvm read access is granted", () => {
  const f = fixture(); const { bin } = f.install("v24.1.0");
  f.write(join(f.worktree, ".nvmrc"), "24");
  const env = prependPath({ PATH: "/usr/bin" }, f.resolve()!.bin);
  expect(unreadablePathDirs([], env, f.home)).toEqual([bin]);
  expect(unreadablePathDirs([f.nvm], env, f.home)).toEqual([]);
});
