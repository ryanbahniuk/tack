import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { unreadablePathDirs } from "../src/config/path-access";

test("PATH directories preserve order, deduplicate, respect home and readable boundaries, and must exist", () => {
  const root = mkdtempSync(join(tmpdir(), "tack-path-access-"));
  try {
    const home = join(root, "home");
    const dirs = ["b", "a", "covered/bin", "covereding", "file"].map(p => join(home, p));
    for (const dir of dirs.slice(0, 4)) mkdirSync(dir, { recursive: true });
    writeFileSync(dirs[4]!, "x");
    const path = [dirs[0], dirs[1], dirs[0], join(root, "outside"), dirs[2], dirs[3], join(home, "missing"), dirs[4]].join(delimiter);
    mkdirSync(join(root, "outside"));
    expect(unreadablePathDirs([join(home, "covered")], { PATH: path }, home)).toEqual([dirs[0], dirs[1], dirs[3]]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("unreadable PATH directories are capped at twenty", () => {
  const home = mkdtempSync(join(tmpdir(), "tack-path-cap-"));
  try {
    const dirs = Array.from({ length: 25 }, (_, i) => join(home, String(i)));
    for (const dir of dirs) mkdirSync(dir);
    expect(unreadablePathDirs([], { PATH: dirs.join(delimiter) }, home)).toEqual(dirs.slice(0, 20));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
