import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

export const SYSTEM_BWRAP = "/usr/bin/bwrap";
export const TACK_BWRAP_DIR = "/usr/local/libexec/tack";
export const TACK_BWRAP = `${TACK_BWRAP_DIR}/bwrap`;
export const TACK_BWRAP_PROFILE_PATH = "/etc/apparmor.d/tack-bwrap";
export const USERNS_RESTRICT_SYSCTL = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

export const TACK_BWRAP_PROFILE = `abi <abi/4.0>,
include <tunables/global>
profile tack-bwrap ${TACK_BWRAP} flags=(unconfined) {
  userns,
  include if exists <local/tack-bwrap>
}
`;

export const PROBE_ARGS = ["--unshare-user", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "unshare", "-Ur", "true"];

export const INSTALL_LOG_LINE = "Installed Tack's bubblewrap AppArmor profile so Claude's sandbox can run (Ubuntu userns restriction)";

export type SandboxState = "not-needed" | "ready" | "needs-setup";

export interface ExecResult { status: number | null; stdout: string; stderr: string }
export interface BwrapDeps {
  platform: string;
  readText: (path: string) => string | null;
  stat: (path: string) => { uid: number; mode: number } | null;
  sha256: (path: string) => string | null;
  exec: (command: string, args: string[], input?: string) => ExecResult;
  log: (line: string) => void;
}

export const realBwrapDeps: BwrapDeps = {
  platform: process.platform,
  readText: (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } },
  stat: (path) => { try { const s = statSync(path); return { uid: s.uid, mode: s.mode }; } catch { return null; } },
  sha256: (path) => { try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return null; } },
  exec: (command, args, input) => {
    const r = spawnSync(command, args, { encoding: "utf8", timeout: 30_000, input: input ?? "", stdio: ["pipe", "pipe", "pipe"] });
    return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  },
  log: (line) => console.error(line),
};

const withDeps = (deps?: Partial<BwrapDeps>): BwrapDeps => ({ ...realBwrapDeps, ...deps });

const probes = (d: BwrapDeps, bwrap: string) => d.exec(bwrap, PROBE_ARGS).status === 0;

function copyIsCurrent(d: BwrapDeps): boolean {
  const stat = d.stat(TACK_BWRAP);
  const system = d.sha256(SYSTEM_BWRAP);
  return stat !== null && stat.uid === 0 && (stat.mode & 0o022) === 0 && system !== null && d.sha256(TACK_BWRAP) === system;
}

const profileIsCurrent = (d: BwrapDeps) => d.readText(TACK_BWRAP_PROFILE_PATH) === TACK_BWRAP_PROFILE;

export function detect(deps?: Partial<BwrapDeps>): SandboxState {
  const d = withDeps(deps);
  if (d.platform !== "linux") return "not-needed";
  if (d.readText(USERNS_RESTRICT_SYSCTL)?.trim() !== "1") return "not-needed";
  if (!d.stat(SYSTEM_BWRAP)) return "not-needed";
  if (probes(d, SYSTEM_BWRAP)) return "not-needed";
  return copyIsCurrent(d) && profileIsCurrent(d) && probes(d, TACK_BWRAP) ? "ready" : "needs-setup";
}

/** The one-time commands for a host where `sudo -n` is unavailable. */
export function manualCommands(): string[] {
  return [
    `sudo mkdir -p ${TACK_BWRAP_DIR}`,
    `sudo install -o root -g root -m 0755 ${SYSTEM_BWRAP} ${TACK_BWRAP}.new && sudo mv -f ${TACK_BWRAP}.new ${TACK_BWRAP}`,
    `sudo tee ${TACK_BWRAP_PROFILE_PATH} >/dev/null <<'EOF'\n${TACK_BWRAP_PROFILE}EOF`,
    `sudo apparmor_parser -r ${TACK_BWRAP_PROFILE_PATH}`,
  ];
}

export interface InstallResult {
  ok: boolean;
  changed: boolean;
  sudo: boolean;
  error?: string;
  commands: string[];
}

export function install(deps?: Partial<BwrapDeps>): InstallResult {
  const d = withDeps(deps);
  const commands = manualCommands();
  if (d.exec("sudo", ["-n", "true"]).status !== 0) return { ok: false, changed: false, sudo: false, commands };
  const sudo = (args: string[], input?: string) => {
    const r = d.exec("sudo", ["-n", ...args], input);
    if (r.status !== 0) throw new Error(`sudo -n ${args.join(" ")} failed${r.stderr.trim() ? `: ${r.stderr.trim()}` : ""}`);
  };
  let changed = false;
  try {
    const copyCurrent = copyIsCurrent(d);
    const profileCurrent = profileIsCurrent(d);
    if (!copyCurrent) {
      sudo(["mkdir", "-p", TACK_BWRAP_DIR]);
      sudo(["install", "-o", "root", "-g", "root", "-m", "0755", SYSTEM_BWRAP, `${TACK_BWRAP}.new`]);
      sudo(["mv", "-f", `${TACK_BWRAP}.new`, TACK_BWRAP]);
      changed = true;
    }
    if (!profileCurrent) {
      sudo(["tee", TACK_BWRAP_PROFILE_PATH], TACK_BWRAP_PROFILE);
      changed = true;
    }
    if (changed) sudo(["apparmor_parser", "-r", TACK_BWRAP_PROFILE_PATH]);
  } catch (error) {
    return { ok: false, changed, sudo: true, error: (error as Error).message, commands };
  }
  if (changed) d.log(INSTALL_LOG_LINE);
  return { ok: true, changed, sudo: true, commands };
}

export interface EnsureResult {
  state: SandboxState;
  installed: boolean;
  error?: string;
  commands?: string[];
}

export function ensure(deps?: Partial<BwrapDeps>): EnsureResult {
  const before = detect(deps);
  if (before !== "needs-setup") return { state: before, installed: false };
  const result = install(deps);
  if (!result.ok) {
    const error = result.sudo ? result.error : "passwordless sudo (sudo -n) is not available";
    return { state: "needs-setup", installed: false, error, commands: result.commands };
  }
  const after = detect(deps);
  if (after === "needs-setup") return { state: after, installed: result.changed, error: "installed, but the nested user namespace probe still fails", commands: result.commands };
  return { state: after, installed: result.changed };
}

export function setupAdvice(result: EnsureResult): string {
  return `Claude's sandbox cannot run on this host (Ubuntu's AppArmor userns restriction)${result.error ? `: ${result.error}` : ""}. Run once:\n${(result.commands ?? manualCommands()).join("\n")}`;
}

let cached: EnsureResult | undefined;

/** Ensures at most once per process; every production entry point goes through this so a primed cache is never bypassed. */
export function ensureOnce(deps?: Partial<BwrapDeps>): EnsureResult {
  if (!cached) {
    cached = ensure(deps);
    if (cached.state === "needs-setup") withDeps(deps).log(setupAdvice(cached));
  }
  return cached;
}

/** The directory to prepend to PATH when Tack's bwrap is in use. */
export function linuxBwrapDir(deps?: Partial<BwrapDeps>): string | null {
  return ensureOnce(deps).state === "ready" ? TACK_BWRAP_DIR : null;
}

/** Fixes the per-process result without probing or installing; the test preload uses it to keep the suite off the host. */
export function primeLinuxBwrap(result: EnsureResult): void {
  cached = result;
}

export function resetLinuxBwrapCache(): void {
  cached = undefined;
}

const sq = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** POSIX sh fragment for the ssh preflight: prints `claude_sandbox` via the caller's `say`. Installs only through `sudo -n`. */
export function sandboxPreflightScript(): string {
  const probe = PROBE_ARGS.map(sq).join(" ");
  return `
sandbox=not-needed
sb_probe() { "$1" ${probe} >/dev/null 2>&1 </dev/null; }
sb_ready() {
  [ -x ${sq(TACK_BWRAP)} ] && [ -f ${sq(TACK_BWRAP_PROFILE_PATH)} ] &&
    [ "$(stat -c %u ${sq(TACK_BWRAP)} 2>/dev/null)" = 0 ] &&
    [ -z "$(find ${sq(TACK_BWRAP)} -perm /022 2>/dev/null)" ] &&
    cmp -s ${sq(SYSTEM_BWRAP)} ${sq(TACK_BWRAP)} &&
    printf '%s\\n' ${sq(TACK_BWRAP_PROFILE.trimEnd())} | cmp -s - ${sq(TACK_BWRAP_PROFILE_PATH)} &&
    sb_probe ${sq(TACK_BWRAP)}
}
if [ "$(uname -s 2>/dev/null)" = Linux ] && [ "$(cat ${sq(USERNS_RESTRICT_SYSCTL)} 2>/dev/null)" = 1 ] && [ -x ${sq(SYSTEM_BWRAP)} ] && ! sb_probe ${sq(SYSTEM_BWRAP)}; then
  if sb_ready; then sandbox=ready
  elif ! sudo -n true >/dev/null 2>&1 </dev/null; then sandbox=needs-setup
  elif { sudo -n mkdir -p ${sq(TACK_BWRAP_DIR)} &&
    sudo -n install -o root -g root -m 0755 ${sq(SYSTEM_BWRAP)} ${sq(TACK_BWRAP + ".new")} &&
    sudo -n mv -f ${sq(TACK_BWRAP + ".new")} ${sq(TACK_BWRAP)} &&
    printf '%s\\n' ${sq(TACK_BWRAP_PROFILE.trimEnd())} | sudo -n tee ${sq(TACK_BWRAP_PROFILE_PATH)} >/dev/null &&
    sudo -n apparmor_parser -r ${sq(TACK_BWRAP_PROFILE_PATH)}; } </dev/null >/dev/null 2>&1 && sb_ready; then sandbox=installed
  else sandbox=failed
  fi
fi
say claude_sandbox "$sandbox"
`;
}
