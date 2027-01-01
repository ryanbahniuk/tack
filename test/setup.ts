import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { primeLinuxBwrap } from "../src/sandbox/linux-bwrap";
import { installRuntimeGuard } from "./guard-real-runtimes";

// Preloaded before every test file (see bunfig.toml). `src/paths` reads TACK_HOME
// once, at first import, and test files share one module cache — so the scratch
// home has to be set here, before ANY test imports Tack code, or a test could read
// or write the developer's real `~/.tack`.
// Lifecycle hooks never start real session monitors; monitor tests opt back in.
process.env.TACK_MONITOR_DISABLED = "1";
process.env.TACK_HOME = join(realpathSync(mkdtempSync(join(tmpdir(), "tack-test-home-"))), "tack");

// Tests must never probe the host or `sudo -n` install the AppArmor profile (CI runners have the
// userns restriction and passwordless sudo). The default runtime and serve paths read this cache.
primeLinuxBwrap({ state: "not-needed", installed: false });

// The suite must never start a real claude, codex or grok; runs go through an in-test fake `bin`.
installRuntimeGuard();

// A developer's or agent's own TACK_* settings (quiet warnings, runner preflight, ...) must not leak into tests.
for (const name of Object.keys(process.env)) if (name.startsWith("TACK_") && name !== "TACK_HOME" && name !== "TACK_MONITOR_DISABLED") delete process.env[name];
