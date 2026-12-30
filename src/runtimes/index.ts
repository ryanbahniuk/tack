import type { RuntimeKind } from "../config/schema";
import { ClaudeRuntime } from "./claude";
import { CodexRuntime } from "./codex";
import { GrokRuntime } from "./grok";
import type { Runtime } from "./types";

export * from "./types";
export { costFromPricing } from "./pricing";
export { billingSource, MODEL_CATALOG, pickReplacement, pricingFillTargets, pricingFor, repairStaleClaudePricing, replacementFor } from "./catalog";
export { fetchPricingCatalog, pricingForModel, MODELS_DEV_URL } from "./pricing-sync";
export {
  resolveRuntime,
  resolveModelRuntime,
  runtimeBin,
  runtimeVersion,
  managedRuntimeBin,
  managedRuntimeDir,
  DEFAULT_VERSION_POLICY,
  type ResolvedRuntime,
} from "./resolve";
export {
  ensureRuntimeInstalled,
  installRuntime,
  installPlanFor,
  isVerifyOnlyRuntime,
  type EnsureResult,
  type EnsureAction,
  type InstallPlan,
} from "./install";
export { runtimeAuth, type AuthStatus } from "./auth";
export { syncRuntimePins, type RuntimeSyncResult } from "./sync";

/** Picks the runtime implementation for a runtime kind. */
export function selectRuntime(kind: RuntimeKind): Runtime {
  switch (kind) {
    case "claude":
      return new ClaudeRuntime();
    case "codex":
      return new CodexRuntime();
    case "grok":
      return new GrokRuntime();
  }
}

export { routedPricing, priceRoutedUsage } from "./routed-pricing";

export { QUIET_WARNINGS_ENV, quietWarnings, withoutQuietWarnings, warnUnlessQuiet } from "../util/quiet-warnings";
