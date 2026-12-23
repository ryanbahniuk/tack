import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { streamJson } from "./proc";

test("streamJson uses the supplied base environment and layers overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-proc-env-"));
  try {
    const lines = [];
    for await (const line of streamJson([process.execPath, "-e", 'console.log(JSON.stringify({ home: process.env.HOME, own: process.env.OWN, override: process.env.OVERRIDE }))'], {
      cwd: dir, logPath: join(dir, "log"), baseEnv: { OWN: "yes", OVERRIDE: "old" }, env: { OVERRIDE: "new" },
    })) lines.push(line);
    expect(lines).toEqual([{ own: "yes", override: "new" }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
