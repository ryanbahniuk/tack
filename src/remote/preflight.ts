import { spawn } from "node:child_process";
import type { HostConfig } from "../config/schema";
import { INSTALL_LOG_LINE, manualCommands, sandboxPreflightScript } from "../sandbox/linux-bwrap";
import { remoteShellWord, SSH_OPTIONS } from "./client";
import { helloHost, type AgentTransportFactory } from "./health";

export interface SshResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
export type SshRunner = (args: string[], stdin: string) => Promise<SshResult>;

const PREFLIGHT_TIMEOUT_MS = 60_000;

export const runSsh: SshRunner = (args, stdin) =>
  new Promise((resolve) => {
    const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"], timeout: PREFLIGHT_TIMEOUT_MS });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, stdout, stderr });
    };
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (error) => { stderr += error.message; finish(null); });
    child.on("close", finish);
    // A ControlPersist master can hold the pipes open long after ssh itself exits.
    child.on("exit", (code) => setTimeout(() => finish(code), 500));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });

const MARK = "tack-preflight:";

/** POSIX sh, fed over stdin. Reads only, except the Ubuntu bwrap setup, which runs through `sudo -n` and only when the userns restriction needs it. */
export function preflightScript(host: HostConfig, options: { sandbox?: boolean } = {}): string {
  const bin = remoteShellWord(host.remoteTackBin ?? "tack");
  const home = host.remoteTackHome ? remoteShellWord(host.remoteTackHome) : `"\${TACK_HOME:-$HOME/.tack}"`;
  return `
bin=${bin}
home=${home}
say() { printf '${MARK}%s=%s\\n' "$1" "$2"; }
present() { command -v "$1" >/dev/null 2>&1; }
if present "$bin"; then say tack "$("$bin" --version 2>/dev/null </dev/null | head -n 1)"; say tack_found yes; fi
for tool in claude codex; do
  if present "$tool"; then say "$tool" yes; fi
  for managed in "$home/runtimes/$tool"/*/node_modules/.bin/"$tool"; do
    if [ -x "$managed" ]; then say "$tool" yes; fi
  done
done
if present git; then say git "$(git --version 2>/dev/null </dev/null)"; fi
if present gh; then
  say gh yes
  if gh auth status >/dev/null 2>&1 </dev/null; then say gh_auth yes; fi
fi
say home "$home"
${options.sandbox === false ? "" : sandboxPreflightScript()}if [ -e "$home" ]; then
  if [ -d "$home" ] && [ -w "$home" ]; then say home_state writable; else say home_state readonly; fi
else
  parent=$(dirname "$home")
  while [ ! -e "$parent" ]; do parent=$(dirname "$parent"); done
  if [ -d "$parent" ] && [ -w "$parent" ]; then say home_state creatable; else say home_state readonly; fi
fi
say done yes
`;
}

export interface PreflightCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export interface PreflightReport {
  ok: boolean;
  checks: PreflightCheck[];
}

const RUNTIME_LABELS = new Set(["claude", "codex", "grok"]);

/** The host readiness rule, shared by `tack host check` and `tack host serve`. One runtime is enough to run sessions. */
export const SANDBOX_LABEL = "claude sandbox";

/** Renders the claude sandbox state the host reported: ok for not needed, ready or just installed. */
export function sandboxCheck(state: string): PreflightCheck {
  if (state === "installed") return { label: SANDBOX_LABEL, ok: true, detail: `installed (${INSTALL_LOG_LINE})` };
  if (state === "ready") return { label: SANDBOX_LABEL, ok: true, detail: "ready (Tack's bubblewrap AppArmor profile is installed)" };
  if (state === "not-needed") return { label: SANDBOX_LABEL, ok: true, detail: "not needed" };
  const why = state === "failed" ? "setup failed; run once on the host" : "needs setup (passwordless sudo is unavailable); run once on the host";
  return { label: SANDBOX_LABEL, ok: false, detail: `${why}:\n${manualCommands().map((c) => `      ${c.replace(/\n/g, "\n      ")}`).join("\n")}` };
}

/** A failed claude sandbox only takes the claude runtime out, so it never blocks a host where codex works. */
export function preflightOk(checks: PreflightCheck[]): boolean {
  const claudeBroken = checks.some((c) => c.label === SANDBOX_LABEL && !c.ok);
  return checks.every((c) => c.ok || RUNTIME_LABELS.has(c.label) || c.label === SANDBOX_LABEL)
    && checks.some((c) => c.ok && RUNTIME_LABELS.has(c.label) && !(claudeBroken && c.label === "claude"));
}

export async function preflightHost(
  host: HostConfig,
  deps: { ssh?: SshRunner; transport?: AgentTransportFactory } = {},
): Promise<PreflightReport> {
  const result = await (deps.ssh ?? runSsh)([...SSH_OPTIONS, "--", host.ssh, "sh -s"], preflightScript(host));
  const values = new Map<string, string>();
  for (const raw of result.stdout.split("\n")) {
    if (!raw.startsWith(MARK)) continue;
    const pair = raw.slice(MARK.length).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
    const at = pair.indexOf("=");
    values.set(pair.slice(0, at), pair.slice(at + 1).trim());
  }
  if (values.get("done") !== "yes") {
    const detail = result.stderr.trim().split("\n").pop() || `ssh exited ${result.code ?? "abnormally"}`;
    return { ok: false, checks: [{ label: "ssh", ok: false, detail }] };
  }
  const has = (key: string) => values.get(key) === "yes";
  const homeState = values.get("home_state") ?? "readonly";
  const checks: PreflightCheck[] = [
    { label: "ssh", ok: true, detail: host.ssh },
    { label: "tack", ok: has("tack_found"), detail: has("tack_found") ? values.get("tack") || "version unknown" : `${host.remoteTackBin ?? "tack"} not found on the non-interactive PATH; install it using install.sh from a Tack GitHub release or set --remote-tack-bin` },
    { label: "claude", ok: has("claude"), detail: has("claude") ? "present" : "not found" },
    { label: "codex", ok: has("codex"), detail: has("codex") ? "present" : "not found" },
    { label: "git", ok: values.has("git"), detail: values.get("git") || "not found" },
    { label: "gh auth", ok: has("gh_auth"), detail: has("gh_auth") ? "logged in" : has("gh") ? "not logged in" : "gh not found" },
    { label: "TACK_HOME", ok: homeState !== "readonly", detail: `${values.get("home")} (${homeState === "creatable" ? "does not exist yet, can be created" : homeState === "writable" ? "writable" : "not writable"})` },
  ];
  const sandbox = values.get("claude_sandbox");
  if (sandbox) checks.push(sandboxCheck(sandbox));
  if (has("tack_found")) {
    try {
      const hello = await helloHost(host, deps.transport);
      checks.push({ label: "agent exec", ok: true, detail: `protocol ${hello.protocolVersion}` });
      for (const runtime of ["claude", "codex", "grok"] as const) {
        const check = checks.find(item => item.label === runtime);
        if (check) { check.ok = Boolean(hello.runtimes[runtime]); check.detail = hello.runtimes[runtime] ?? "not found"; }
        else checks.push({ label: runtime, ok: Boolean(hello.runtimes[runtime]), detail: hello.runtimes[runtime] ?? "not found" });
      }
    } catch (error) {
      checks.push({ label: "agent exec", ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ok: preflightOk(checks), checks };
}
