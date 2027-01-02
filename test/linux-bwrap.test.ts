import { describe, expect, test } from "bun:test";
import type { Model } from "../src/config/schema";
import { preflightHost, preflightOk, preflightScript, sandboxCheck, type PreflightCheck } from "../src/remote/preflight";
import { ClaudeRuntime } from "../src/runtimes/claude";
import {
  INSTALL_LOG_LINE, PROBE_ARGS, SYSTEM_BWRAP, TACK_BWRAP, TACK_BWRAP_DIR, TACK_BWRAP_PROFILE, TACK_BWRAP_PROFILE_PATH, USERNS_RESTRICT_SYSCTL,
  detect, ensure, ensureOnce, install, linuxBwrapDir, manualCommands, sandboxPreflightScript, type BwrapDeps, type ExecResult,
} from "../src/sandbox/linux-bwrap";
import { sandboxStateOf, serveReadiness, type ReadinessProbes } from "../src/serve";
import { fakeHello, host } from "./remote-fake";

interface FakeHost {
  platform?: string;
  restrict?: string | null;
  systemBwrap?: boolean;
  systemProbeOk?: boolean;
  systemHash?: string;
  copy?: { uid: number; mode: number; hash: string } | null;
  profile?: string | null;
  sudo?: boolean;
  failCommand?: string;
}

function fakeHost(initial: FakeHost = {}) {
  const state = { systemProbeOk: false, systemBwrap: true, restrict: "1\n" as string | null, systemHash: "h1", copy: null as FakeHost["copy"], profile: null as string | null, sudo: true, platform: "linux", ...initial };
  const calls: string[] = [];
  const logs: string[] = [];
  const deps: BwrapDeps = {
    platform: state.platform,
    readText: (path) => (path === USERNS_RESTRICT_SYSCTL ? state.restrict : path === TACK_BWRAP_PROFILE_PATH ? state.profile : null),
    stat: (path) => (path === SYSTEM_BWRAP ? (state.systemBwrap ? { uid: 0, mode: 0o100755 } : null) : path === TACK_BWRAP && state.copy ? { uid: state.copy.uid, mode: state.copy.mode } : null),
    sha256: (path) => (path === SYSTEM_BWRAP ? state.systemHash : path === TACK_BWRAP ? state.copy?.hash ?? null : null),
    exec: (command, args, input): ExecResult => {
      const line = [command, ...args].join(" ");
      calls.push(line);
      const ok = { status: 0, stdout: "", stderr: "" };
      if (command === SYSTEM_BWRAP) return { ...ok, status: state.systemProbeOk ? 0 : 1 };
      if (command === TACK_BWRAP) return { ...ok, status: state.copy && state.profile === TACK_BWRAP_PROFILE ? 0 : 1 };
      if (command !== "sudo") return ok;
      if (!state.sudo) return { status: 1, stdout: "", stderr: "sudo: a password is required" };
      if (state.failCommand && line.includes(state.failCommand)) return { status: 1, stdout: "", stderr: "boom" };
      if (args[1] === "install") state.copy = { uid: 0, mode: 0o100755, hash: state.systemHash };
      if (args[1] === "tee") state.profile = input ?? "";
      return ok;
    },
    log: (line) => logs.push(line),
  };
  return { state, calls, logs, deps };
}

describe("detect", () => {
  test("not needed off Linux", () => expect(detect(fakeHost({ platform: "darwin" }).deps)).toBe("not-needed"));
  test("not needed when the userns restriction sysctl is missing", () => expect(detect(fakeHost({ restrict: null }).deps)).toBe("not-needed"));
  test("not needed when the userns restriction sysctl reads 0", () => expect(detect(fakeHost({ restrict: "0\n" }).deps)).toBe("not-needed"));
  test("not needed without a system bwrap", () => expect(detect(fakeHost({ systemBwrap: false }).deps)).toBe("not-needed"));
  test("not needed when the nested userns probe already works in the system bwrap", () => expect(detect(fakeHost({ systemProbeOk: true }).deps)).toBe("not-needed"));
  test("needs setup when the probe fails and no Tack copy exists", () => expect(detect(fakeHost().deps)).toBe("needs-setup"));
  test("ready when the copy matches, is root-owned and the profile is loaded", () => {
    expect(detect(fakeHost({ copy: { uid: 0, mode: 0o100755, hash: "h1" }, profile: TACK_BWRAP_PROFILE }).deps)).toBe("ready");
  });
  test("needs setup when the system bwrap hash differs from the copy", () => {
    expect(detect(fakeHost({ copy: { uid: 0, mode: 0o100755, hash: "old" }, profile: TACK_BWRAP_PROFILE }).deps)).toBe("needs-setup");
  });
  test("needs setup when the copy is group-writable", () => {
    expect(detect(fakeHost({ copy: { uid: 0, mode: 0o100775, hash: "h1" }, profile: TACK_BWRAP_PROFILE }).deps)).toBe("needs-setup");
  });
  test("needs setup when the copy is not root-owned", () => {
    expect(detect(fakeHost({ copy: { uid: 1000, mode: 0o100755, hash: "h1" }, profile: TACK_BWRAP_PROFILE }).deps)).toBe("needs-setup");
  });
  test("needs setup when the profile is missing", () => {
    expect(detect(fakeHost({ copy: { uid: 0, mode: 0o100755, hash: "h1" } }).deps)).toBe("needs-setup");
  });
});

describe("install", () => {
  test("runs every step through sudo -n and logs one line", () => {
    const fake = fakeHost();
    const result = install(fake.deps);
    expect(result).toMatchObject({ ok: true, changed: true });
    expect(fake.calls.filter((c) => !c.startsWith("sudo -n"))).toEqual([]);
    expect(fake.calls).toEqual([
      "sudo -n true",
      `sudo -n mkdir -p ${TACK_BWRAP_DIR}`,
      `sudo -n install -o root -g root -m 0755 ${SYSTEM_BWRAP} ${TACK_BWRAP}.new`,
      `sudo -n mv -f ${TACK_BWRAP}.new ${TACK_BWRAP}`,
      `sudo -n tee ${TACK_BWRAP_PROFILE_PATH}`,
      `sudo -n apparmor_parser -r ${TACK_BWRAP_PROFILE_PATH}`,
    ]);
    expect(fake.logs).toEqual([INSTALL_LOG_LINE]);
  });

  test("writes exactly the narrow tack-bwrap profile under its own name", () => {
    const fake = fakeHost();
    install(fake.deps);
    expect(fake.state.profile).toBe(`abi <abi/4.0>,
include <tunables/global>
profile tack-bwrap /usr/local/libexec/tack/bwrap flags=(unconfined) {
  userns,
  include if exists <local/tack-bwrap>
}
`);
    expect(fake.state.profile).not.toContain("profile bwrap /usr/bin/bwrap");
    expect(fake.calls.join("\n")).not.toContain("bwrap-userns-restrict");
  });

  test("is idempotent: a second install changes and logs nothing", () => {
    const fake = fakeHost();
    install(fake.deps);
    fake.calls.length = 0;
    fake.logs.length = 0;
    expect(install(fake.deps)).toMatchObject({ ok: true, changed: false });
    expect(fake.calls).toEqual(["sudo -n true"]);
    expect(fake.logs).toEqual([]);
  });

  test("re-copies the binary and reloads the profile when the system bwrap hash changes", () => {
    const fake = fakeHost();
    install(fake.deps);
    fake.state.systemHash = "h2";
    fake.calls.length = 0;
    expect(install(fake.deps)).toMatchObject({ ok: true, changed: true });
    expect(fake.calls).toContain(`sudo -n install -o root -g root -m 0755 ${SYSTEM_BWRAP} ${TACK_BWRAP}.new`);
    expect(fake.calls).not.toContain(`sudo -n tee ${TACK_BWRAP_PROFILE_PATH}`);
    expect(fake.calls.at(-1)).toBe(`sudo -n apparmor_parser -r ${TACK_BWRAP_PROFILE_PATH}`);
    expect(fake.state.copy?.hash).toBe("h2");
  });

  test("without passwordless sudo it changes nothing and returns the one-time commands", () => {
    const fake = fakeHost({ sudo: false });
    const result = install(fake.deps);
    expect(result).toMatchObject({ ok: false, changed: false, sudo: false });
    expect(fake.calls).toEqual(["sudo -n true"]);
    expect(result.commands).toEqual(manualCommands());
    expect(result.commands.join("\n")).toContain(`sudo tee ${TACK_BWRAP_PROFILE_PATH}`);
    expect(result.commands.join("\n")).toContain(TACK_BWRAP_PROFILE);
    expect(fake.logs).toEqual([]);
  });

  test("reports the failing sudo step without logging success", () => {
    const fake = fakeHost({ failCommand: "apparmor_parser" });
    const result = install(fake.deps);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("apparmor_parser");
    expect(fake.logs).toEqual([]);
  });
});

describe("ensure", () => {
  test("installs then re-detects as ready", () => {
    const fake = fakeHost();
    expect(ensure(fake.deps)).toEqual({ state: "ready", installed: true });
  });
  test("does nothing where it is not needed", () => {
    const fake = fakeHost({ systemProbeOk: true });
    expect(ensure(fake.deps)).toEqual({ state: "not-needed", installed: false });
    expect(fake.calls).toEqual([`${SYSTEM_BWRAP} ${PROBE_ARGS.join(" ")}`]);
  });
  test("stays needs-setup with commands when sudo is unavailable", () => {
    const result = ensure(fakeHost({ sudo: false }).deps);
    expect(result.state).toBe("needs-setup");
    expect(result.commands).toEqual(manualCommands());
    expect(sandboxStateOf(result)).toBe("needs-setup");
  });
});

describe("sandboxPreflightScript", () => {
  test("only acts on Linux hosts with the restriction on and a failing probe, and always reports a state", () => {
    const script = sandboxPreflightScript();
    expect(script).toContain('uname -s');
    expect(script).toContain(USERNS_RESTRICT_SYSCTL);
    expect(script).toContain("! sb_probe");
    expect(script).toContain("sandbox=not-needed");
    expect(script).toContain('say claude_sandbox "$sandbox"');
  });
  test("installs only through sudo -n and embeds the same profile", () => {
    const script = sandboxPreflightScript();
    const lines = script.split("\n").filter((l) => /\b(mkdir|install|mv|tee|apparmor_parser)\b/.test(l) && l.includes("sudo"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.replace(/^\s*(elif \{ |&& )?/, "")).toMatch(/sudo -n |\| sudo -n /);
    for (const l of TACK_BWRAP_PROFILE.trimEnd().split("\n")) expect(script).toContain(l);
  });
});

describe("claude sandbox preflight check", () => {
  test("renders ok, installed and not needed states as passing", () => {
    expect(sandboxCheck("not-needed")).toEqual({ label: "claude sandbox", ok: true, detail: "not needed" });
    expect(sandboxCheck("ready").ok).toBe(true);
    expect(sandboxCheck("installed").detail).toContain(INSTALL_LOG_LINE);
  });
  test("renders needs setup with the exact commands", () => {
    const check = sandboxCheck("needs-setup");
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("needs setup");
    expect(check.detail).toContain(`sudo apparmor_parser -r ${TACK_BWRAP_PROFILE_PATH}`);
  });
  test("a broken sandbox fails the host only when claude is its sole runtime", () => {
    const base: PreflightCheck[] = [{ label: "git", ok: true, detail: "" }, { label: "claude sandbox", ok: false, detail: "" }];
    expect(preflightOk([...base, { label: "claude", ok: true, detail: "" }])).toBe(false);
    expect(preflightOk([...base, { label: "claude", ok: true, detail: "" }, { label: "codex", ok: true, detail: "" }])).toBe(true);
    expect(preflightOk([{ label: "git", ok: true, detail: "" }, { label: "claude sandbox", ok: true, detail: "" }, { label: "claude", ok: true, detail: "" }])).toBe(true);
  });
  test("preflightHost adds the claude sandbox check from the host's report", async () => {
    const values = { tack: "0", tack_found: "yes", claude: "yes", git: "git", gh: "yes", gh_auth: "yes", git_signing: "yes", home: "/h", home_state: "writable", claude_sandbox: "needs-setup", done: "yes" };
    const stdout = Object.entries(values).map(([k, v]) => `tack-preflight:${k}=${v}`).join("\n");
    const report = await preflightHost(host("devbox"), { ssh: async () => ({ code: 0, stdout, stderr: "" }), transport: fakeHello({ claude: true }) });
    expect(report.checks.find((c) => c.label === "claude sandbox")?.ok).toBe(false);
    expect(report.ok).toBe(false);
  });
  test("the preflight script includes the sandbox step unless disabled", () => {
    expect(preflightScript(host("x"))).toContain("claude_sandbox");
    expect(preflightScript(host("x"), { sandbox: false })).not.toContain("claude_sandbox");
  });
  test("serve readiness runs the sandbox probe and reports it", () => {
    const probes: ReadinessProbes = {
      hostname: () => "box", home: "/h", homeState: () => "writable", run: () => ({ ok: true, out: "x" }), runtime: (_c, kind) => (kind === "codex" ? "codex" : null),
      sandbox: () => ({ state: "ready", installed: true }),
    };
    const report = serveReadiness({ projects: [] } as never, probes);
    expect(report.checks.find((c) => c.label === "claude sandbox")?.detail).toContain("installed");
    expect(report.ok).toBe(true);
  });
});

describe("ClaudeRuntime PATH", () => {
  const model = { key: "t", provider: "anthropic", name: "T", version: "1", runtime: "claude", id: "claude-test" } as unknown as Model;
  const runOpts = (env?: Record<string, string>, baseEnv: Record<string, string> = { PATH: "/usr/bin:/bin" }) =>
    ({ prompt: "p", cwd: "/x", logPath: "/x/log", model, bin: "claude", sessionRef: "s", readOnly: false, baseEnv, ...(env ? { env } : {}) }) as never;
  const pathSeen = (bwrapDir: () => string | null, env?: Record<string, string>) =>
    new ClaudeRuntime(undefined, bwrapDir).bwrapPathEnv(runOpts(env)).PATH;
  test("prepends Tack's bwrap directory when the sandbox is ready", () => {
    expect(pathSeen(() => TACK_BWRAP_DIR)).toBe(`${TACK_BWRAP_DIR}:/usr/bin:/bin`);
  });
  test("prepends to a PATH supplied through the run env", () => {
    expect(pathSeen(() => TACK_BWRAP_DIR, { PATH: "/opt/bin" })).toBe(`${TACK_BWRAP_DIR}:/opt/bin`);
  });
  test("leaves PATH alone when Tack's bwrap is not in use", () => {
    expect(pathSeen(() => null)).toBeUndefined();
  });
});

describe("test setup keeps the suite off the host", () => {
  const explode: Partial<BwrapDeps> = {
    platform: "linux",
    readText: () => { throw new Error("read the real host"); },
    stat: () => { throw new Error("stat the real host"); },
    sha256: () => { throw new Error("hashed the real host"); },
    exec: () => { throw new Error("executed on the real host"); },
  };
  test("the default Claude runtime and serve paths resolve to not-needed without touching fs or exec", () => {
    expect(linuxBwrapDir(explode)).toBeNull();
    expect(ensureOnce(explode)).toEqual({ state: "not-needed", installed: false });
    expect(new ClaudeRuntime().bwrapPathEnv({ env: {} } as never)).toEqual({});
    const report = serveReadiness({ projects: [] } as never, { hostname: () => "h", home: "/h", homeState: () => "writable", run: () => ({ ok: true, out: "" }), runtime: () => null, sandbox: () => ensureOnce(explode) });
    expect(report.checks.find((c) => c.label === "claude sandbox")?.detail).toBe("not needed");
  });
});
