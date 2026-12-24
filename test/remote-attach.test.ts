import { expect, test, mock } from "bun:test";
import type { spawnSync } from "node:child_process";
import { attachRemote, remoteAttachCommand } from "../src/remote/attach";
import { dashboardLaunchCommand } from "../src/cli/dashboard";
import { host } from "./remote-fake";

test("attach quotes remote home and binary and forwards the nested tmux marker", () => {
  expect(remoteAttachCommand({ ...host("alpha"), remoteTackHome: "~/my home's tack", remoteTackBin: "/opt/tack's bin" }, "ses_a123bcde", true))
    .toBe(`env TACK_HOME="$HOME"'/my home'\\''s tack' TACK_OUTER_TMUX=1 '/opt/tack'\\''s bin' session resume 'ses_a123bcde'`);
  expect(remoteAttachCommand(host("alpha"), "ses_a123bcde", false)).toBe("'tack' session resume 'ses_a123bcde'");
});

test("attach rejects untrusted session ids before spawning", () => {
  const spawn = mock(() => ({ status: 0 }));
  for (const id of ["ses_123", "ses_12345678\n", "ses_12345678; touch x", "ses_ABCDEF12", "agt_12345678"]) {
    expect(() => attachRemote(host("alpha"), id, spawn as unknown as typeof spawnSync)).toThrow("Invalid remote session id");
  }
  expect(spawn).not.toHaveBeenCalled();
});

test("attach inherits the terminal and environment and reports ssh and remote failures", () => {
  const spawn = mock(() => ({ status: 255, error: undefined, signal: null }));
  expect(() => attachRemote(host("alpha"), "ses_12345678", spawn as unknown as typeof spawnSync)).toThrow("SSH failed for alpha; run tack host check alpha");
  const [command, args, options] = spawn.mock.calls[0] as unknown as [string, string[], { stdio: string; env: NodeJS.ProcessEnv }];
  expect(command).toBe("ssh");
  expect(args.slice(0, 6)).toEqual(["-t", "-o", "ConnectTimeout=15", "--", host("alpha").ssh, remoteAttachCommand(host("alpha"), "ses_12345678")]);
  expect(options.stdio).toBe("inherit");
  expect(options.env).toEqual(process.env);
  spawn.mockImplementation(() => ({ status: 7, error: undefined, signal: null }));
  expect(() => attachRemote(host("alpha"), "ses_12345678", spawn as unknown as typeof spawnSync)).toThrow("status 7");
  spawn.mockImplementation(() => ({ status: 0, error: undefined, signal: null }));
  const log = mock(() => {}); const old = console.log; console.log = log;
  try { attachRemote(host("alpha"), "ses_12345678", spawn as unknown as typeof spawnSync); } finally { console.log = old; }
  expect(log).toHaveBeenCalledWith("Rejoin with tack session resume ses_12345678 --host alpha");
});

test("dashboard launches remote resume and create through the CLI", () => {
  expect(dashboardLaunchCommand({ kind: "resume", id: "ses_12345678", host: "alpha" }).args.slice(-5)).toEqual(["session", "resume", "ses_12345678", "--host", "alpha"]);
  expect(dashboardLaunchCommand({ kind: "create", host: "alpha" }).args.slice(-4)).toEqual(["session", "create", "--host", "alpha"]);
});

test("CLI remote resume validates the host and id without a local session", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { STARTER_CONFIG } = await import("../src/config/starter");
  const home = mkdtempSync(join(tmpdir(), "tack-remote-cli-"));
  try {
    writeFileSync(join(home, "config.ts"), STARTER_CONFIG.replace("export default ({", 'export default ({ hosts: [{ name: "alpha", ssh: "alpha" }],'));
    for (const [id, name, message] of [["ses_12345678", "missing", "Unknown remote host missing"], ["bad", "alpha", "Invalid remote session id"]]) {
      const proc = Bun.spawn([process.execPath, "run", "./bin/tack.ts", "session", "resume", id!, "--host", name!], { env: { ...process.env, TACK_HOME: home }, stdout: "pipe", stderr: "pipe" });
      const error = await new Response(proc.stderr).text();
      expect(await proc.exited).not.toBe(0);
      expect(error).toContain(message!);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
