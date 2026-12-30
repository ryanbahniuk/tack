import { expect, test } from "bun:test";
import { compileTargets, targets } from "../scripts/compile-targets";

test("host builds retain the default output", () => {
  expect(compileTargets([])).toEqual([{ outfile: "dist/tack" }]);
});

test("all release targets map to their asset names", () => {
  expect(compileTargets(["--all"])).toEqual(targets.map(target => ({ target, outfile: `dist/tack-${target.slice(4)}` })));
});

test("repeated targets select unique builds and unknown targets fail", () => {
  expect(compileTargets(["--target", "bun-linux-x64", "--target", "bun-linux-x64"])).toEqual([{ target: "bun-linux-x64", outfile: "dist/tack-linux-x64" }]);
  expect(() => compileTargets(["--target", "invalid"])).toThrow("Unknown target: invalid");
});
