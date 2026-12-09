import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bootEnvFiles, parseEnvFile } from "../src/boot/env-file";

test("dotenv parses quotes and escapes without interpolation", () => {
  expect(parseEnvFile(`# comment\nexport A= plain \nB='single value'\nC="line\\nquote\\"slash\\\\"\nEMPTY=\nLITERAL=\${HOME}\n`, "/env"))
    .toEqual({ A: "plain", B: "single value", C: 'line\nquote"slash\\', EMPTY: "", LITERAL: "${HOME}" });
  expect(() => parseEnvFile("A=ok\nnot-a-line secret-value", "/env")).toThrow("/env:2: expected KEY=value");
  try { parseEnvFile("bad-key=secret-value", "/env"); throw new Error("expected failure"); }
  catch (error) { expect(String(error)).toContain("/env:1: invalid key"); expect(String(error)).not.toContain("secret-value"); }
});

test("dotenv files merge, tolerate absence, and warn about permissions", () => {
  const home = mkdtempSync(join(tmpdir(), "tack-env-"));
  try {
    expect(bootEnvFiles("web", { home })).toEqual({});
    mkdirSync(join(home, "boot"));
    writeFileSync(join(home, "boot.env"), "A=shared\nB=shared", { mode: 0o600 });
    const file = join(home, "boot", "web.env");
    writeFileSync(file, "B=project", { mode: 0o600 });
    const warnings: string[] = [];
    expect(bootEnvFiles("web", { home, onWarning: w => warnings.push(w) })).toEqual({ A: "shared", B: "project" });
    expect(warnings).toEqual([]);
    chmodSync(file, 0o644);
    bootEnvFiles("web", { home, onWarning: w => warnings.push(w) });
    expect(warnings).toEqual([`Warning: ${file} is accessible by group or others; run chmod 600 ${file}`]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("all boot spawns read current files and stored plans omit file values", () => {
  const home = mkdtempSync(join(tmpdir(), "tack-env-spawn-"));
  try {
    mkdirSync(join(home, "boot"));
    writeFileSync(join(home, "boot.env"), "SECRET=shared-secret\nORDER=shared", { mode: 0o600 });
    writeFileSync(join(home, "boot", "web.env"), "SECRET=project-secret\nORDER=project", { mode: 0o600 });
    const script = join(home, "check.ts");
    writeFileSync(script, `
      import { buildPlan } from ${JSON.stringify(resolve("src/boot/recipe.ts"))};
      import { runSteps, startRun, probe } from ${JSON.stringify(resolve("src/boot/exec.ts"))};
      import { writeBootPlan } from ${JSON.stringify(resolve("src/artifacts/store.ts"))};
      import { writeFileSync, readFileSync } from "node:fs";
      import { join } from "node:path";
      const home = process.env.TACK_HOME!;
      const plan = buildPlan({ env: { ORDER: "config" }, up: ['printf "%s %s" "$SECRET" "$ORDER" > up'], run: 'printf "%s" "$SECRET" > run', workers: { job: 'printf "%s" "$SECRET" > worker' }, status: 'printf "%s" "$SECRET" > status', down: ['printf "%s" "$SECRET" > down'] }, { project: "web", path: home, session: "s", agent: "a", branch: "b" });
      const path = writeBootPlan("s", "web", JSON.stringify(plan));
      if (readFileSync(path, "utf8").includes("project-secret")) throw Error("secret in plan");
      const log = join(home, "log");
      runSteps(plan, plan.up, log);
      startRun(plan, plan.run!, log); startRun(plan, plan.workers![0]!.run, log);
      for (let i = 0; i < 100 && (!Bun.file(join(home, "run")).size || !Bun.file(join(home, "worker")).size); i++) await Bun.sleep(10);
      if (!probe(plan, log)) throw Error("probe failed");
      writeFileSync(join(home, "boot", "web.env"), "SECRET=updated-secret\\nORDER=project");
      runSteps(JSON.parse(readFileSync(path, "utf8")), plan.down, log);
    `);
    const result = Bun.spawnSync([process.execPath, script], { env: { ...process.env, TACK_HOME: home, ORDER: "process" }, stderr: "pipe" });
    expect(result.stderr.toString()).toBe(""); expect(result.exitCode).toBe(0);
    for (const name of ["run", "worker", "status"]) expect(readFileSync(join(home, name), "utf8")).toBe("project-secret");
    expect(readFileSync(join(home, "up"), "utf8")).toBe("project-secret config");
    expect(readFileSync(join(home, "down"), "utf8")).toBe("updated-secret");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
