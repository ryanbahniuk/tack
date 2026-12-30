import { runtimeServesRole, type Model, type Pricing, type RuntimeKind } from "../config/schema";

const rates = (inputPer1M: number, outputPer1M: number, cacheReadPer1M: number, cacheWritePer1M: number): Pricing => ({
  inputPer1M,
  outputPer1M,
  cacheReadPer1M,
  cacheWritePer1M,
});

/**
 * Anthropic list prices (USD per 1M tokens, cache write at the 5-minute rate) by
 * Claude model id. Covers ids that `models sync` does not seed into configs, so a
 * model pinned by hand still gets a cost estimate.
 */
export const CLAUDE_PRICING: Record<string, Pricing> = {
  "claude-opus-5-6": rates(4, 20, 0.2, 5),
  "claude-opus-5-5": rates(4, 20, 0.2, 5),
  "claude-opus-5": rates(5, 25, 0.5, 6.25),
  "claude-opus-4-8": rates(5, 25, 0.5, 6.25),
  "claude-sonnet-5-6": rates(2, 10, 0.1, 2.5),
  "claude-sonnet-5-5": rates(2, 10, 0.1, 2.5),
  "claude-sonnet-5": rates(2, 10, 0.2, 2.5),
  "claude-haiku-4-5": rates(1, 5, 0.1, 1.25),
  "claude-fable-5": rates(10, 50, 1, 12.5),
  "claude-fable-5-2": rates(8, 40, 0.2, 10),
};

const claudePrice = (id: string): Pricing => CLAUDE_PRICING[id]!;

export type BillingSource = RuntimeKind | "openrouter";

/** Who bills a model's tokens: its gateway when it has one, else its runtime. */
export const billingSource = (model: Pick<Model, "runtime" | "gateway">): BillingSource => model.gateway ?? model.runtime;

/** Current list prices by billing source. Only claude has a table; other sources price from their catalog entries. */
export const CURRENT_PRICING: Partial<Record<BillingSource, Record<string, Pricing>>> = { claude: CLAUDE_PRICING };

const STALE_OPUS = rates(15, 75, 1.5, 18.75);
const STALE_SMALL = rates(3, 15, 0.3, 3.75);
/** The pricing earlier Tack versions seeded into configs, by billing source and model id. */
export const STALE_PRICING: Partial<Record<BillingSource, Record<string, Pricing>>> = {
  claude: {
    "claude-opus-5-5": STALE_OPUS,
    "claude-opus-5": STALE_OPUS,
    "claude-opus-4-8": STALE_OPUS,
    "claude-sonnet-5": STALE_SMALL,
    "claude-fable-5": STALE_SMALL,
  },
};

const samePricing = (a: Pricing, b: Pricing) =>
  a.inputPer1M === b.inputPer1M &&
  a.outputPer1M === b.outputPer1M &&
  a.cacheReadPer1M === b.cacheReadPer1M &&
  a.cacheWritePer1M === b.cacheWritePer1M;

/** Corrected pricing by model key, for models whose configured pricing exactly equals a stale value Tack shipped for their own billing source. */
export function repairStaleClaudePricing(models: Model[]): Map<string, Pricing> {
  const repairs = new Map<string, Pricing>();
  for (const m of models) {
    if (!m.pricing) continue;
    const source = billingSource(m);
    const stale = STALE_PRICING[source]?.[m.id];
    const fixed = CURRENT_PRICING[source]?.[m.id];
    if (stale && fixed && samePricing(m.pricing, stale)) repairs.set(m.key, fixed);
  }
  return repairs;
}

/** Models to price from models.dev: those missing pricing, or all of them with `all`. Claude models only join with `all`, and never when behind a gateway. */
export function pricingFillTargets(models: Model[], all: boolean): Model[] {
  return models.filter((m) => (m.runtime === "claude" ? all && !m.gateway : all || !m.pricing));
}

/**
 * The models each runtime CLI offers, keyed by runtime. When a runtime can list its
 * own models for the signed-in account (`Runtime.listModels` — codex can, claude
 * can't), `tack models sync` uses that live list and only borrows a catalog entry's
 * curated fields (effort, pricing) for ids it recognizes. Otherwise sync seeds the
 * config from this catalog for whichever runtimes are actually connected (resolve
 * to a working binary). Keep it current as the CLIs gain models; a model here is
 * just a starting point the user can edit in place.
 *
 * `key` is the stable handle roles pin to, and is version-qualified (e.g.
 * `opus-5`) so multiple versions of the same model coexist as distinct keys. `id`
 * is the model's full versioned name (`claude-opus-5`), NOT a floating alias like
 * `opus` — an alias resolves to whatever the CLI currently calls latest (today
 * `opus` is Opus 4.8, not 5), which would defeat a version-pinned key.
 *
 * Codex reports tokens only, so its entries MUST carry `pricing` (USD per 1M
 * tokens) to yield a cost (SPEC §5) — `tack models sync` can fill these from
 * models.dev instead of hand-maintaining them. Claude headless reports `total_cost_usd`
 * directly, so pricing is not needed there — but interactive claude sessions emit
 * no cost, so we carry ESTIMATED pricing here purely as the fallback used to
 * recover an interactive session's cost from its transcript tokens. They come from
 * CLAUDE_PRICING and don't affect headless cost.
 */
export const MODEL_CATALOG: Record<RuntimeKind, Model[]> = {
  claude: [
    { key: "opus-5.5", provider: "anthropic", name: "Opus", version: "5.5", runtime: "claude", id: "claude-opus-5-5", effort: "high", pricing: claudePrice("claude-opus-5-5") },
    { key: "opus-5", provider: "anthropic", name: "Opus", version: "5", runtime: "claude", id: "claude-opus-5", effort: "high", pricing: claudePrice("claude-opus-5") },
    { key: "opus-4.8", provider: "anthropic", name: "Opus", version: "4.8", runtime: "claude", id: "claude-opus-4-8", effort: "high", pricing: claudePrice("claude-opus-4-8") },
    { key: "sonnet-5", provider: "anthropic", name: "Sonnet", version: "5", runtime: "claude", id: "claude-sonnet-5", pricing: claudePrice("claude-sonnet-5") },
    { key: "haiku-4.5", provider: "anthropic", name: "Haiku", version: "4.5", runtime: "claude", id: "claude-haiku-4-5", pricing: claudePrice("claude-haiku-4-5") },
    { key: "fable-5", provider: "anthropic", name: "Fable", version: "5", runtime: "claude", id: "claude-fable-5", pricing: claudePrice("claude-fable-5") },
  ],
  codex: [
    // Only IDs confirmed usable are listed. `codex debug models` (codex-cli 0.163.0)
    // shows the binary's bundled catalog, but being listed there doesn't mean a
    // ChatGPT account can use the model: `gpt-5.6-sol` is in it and was rejected
    // with `model_not_found`. `gpt-6.1-sol` is the model a ChatGPT-account
    // `codex exec` actually defaults to.
    {
      key: "gpt-6.1-sol",
      provider: "openai",
      name: "GPT-6.1 Sol",
      version: "6.1",
      runtime: "codex",
      id: "gpt-6.1-sol",
      effort: "medium",
      // UNVERIFIED placeholder rates — run `tack models sync` to fill from models.dev
      pricing: { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.4, cacheWritePer1M: 5 },
    },
  ],
  grok: [
    {
      key: "grok-4.7",
      provider: "xai",
      name: "Grok",
      version: "4.7",
      runtime: "grok",
      id: "grok-4.7",
      effort: "high",
      // Standard-tier Grok Build overage rates from docs.grok.com (models-and-pricing);
      // not cross-checked against models.dev. Long-context and Fast tiers cost more.
      pricing: { inputPer1M: 2, outputPer1M: 6, cacheReadPer1M: 0.5 },
    },
  ],
};

/**
 * Pricing for a model, preferring what the user configured and falling back to the
 * catalog entry (matched by runtime + id), then the Claude price table. Used to cost interactive sessions from
 * recovered tokens even when a model row (e.g. an older `tack models sync` that
 * predates claude pricing) carries none.
 */
export function pricingFor(model: Model): Pricing | undefined {
  if (model.pricing) return model.pricing;
  const seeded = MODEL_CATALOG[model.runtime].find((m) => m.id === model.id)?.pricing;
  if (seeded) return seeded;
  return model.runtime === "claude" ? CLAUDE_PRICING[model.id] : undefined;
}

/** An id token that is a bare version number (`5`, `6.1`), not part of the name. */
const VERSION_TOKEN = /^\d+(\.\d+)*$/;

/**
 * The version embedded in a model id (`gpt-6.1-sol` → `6.1`), for runtimes that
 * list models by id alone. Falls back to the id itself for unversioned names so the
 * config's required `version` is never empty.
 */
export function versionFromId(id: string): string {
  return id.split("-").find((t) => VERSION_TOKEN.test(t)) ?? id;
}

/**
 * A model's family: its id with version tokens dropped, so successive releases of
 * one tier compare equal (`gpt-5.6-sol` and `gpt-6.1-sol` → `gpt-sol`,
 * `claude-opus-4-8` → `claude-opus`).
 */
export function modelFamily(id: string): string {
  return id
    .toLowerCase()
    .split("-")
    .filter((t) => !VERSION_TOKEN.test(t))
    .join("-");
}

/** Numeric comparison of dotted versions (`6.1` > `6` > `5.6`); non-numeric parts count as 0. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number(n) || 0);
  const pb = b.split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The model a role should move to when the one it's pinned to is no longer offered.
 * Prefers the newest version of the same family — so `gpt-5.6-sol` upgrades to
 * `gpt-6.1-sol` rather than jumping tiers, keeping the cost/capability trade-off the
 * user picked — else the first of `pool`, which callers rank best-first. `pool`
 * should already exclude stale models and be narrowed to the stale model's provider.
 */
export function pickReplacement(stale: Model, pool: Model[]): Model | undefined {
  const family = modelFamily(stale.id);
  const sameFamily = pool.filter((m) => modelFamily(m.id) === family);
  if (sameFamily.length > 0) {
    return sameFamily.reduce((best, m) => (compareVersions(m.version, best.version) > 0 ? m : best));
  }
  return pool[0];
}

/**
 * The model a role pinned to the stale model `stale` moves to during `tack models
 * sync`. `candidates` are the configured models still offered, and `rank` orders
 * them best-first. The pool is the stale model's provider, on its own runtime when
 * any such model is configured, else on another runtime. Provider alone isn't enough
 * now that grok hosts anthropic/openai/google models: a stale claude pin must not
 * drift onto grok's `claude-opus-5-5` while a claude model is available. A runtime
 * that can't serve the role (grok on `supervisor` / `projection`) is never picked.
 */
export function replacementFor(
  stale: Model,
  role: string,
  candidates: Model[],
  rank: (m: Model) => number = () => 0,
): Model | undefined {
  const eligible = candidates
    .filter((m) => m.key !== stale.key && m.provider === stale.provider && runtimeServesRole(m, role))
    .sort((a, b) => rank(a) - rank(b));
  const sameRuntime = eligible.filter((m) => m.runtime === stale.runtime);
  return pickReplacement(stale, sameRuntime.length ? sameRuntime : eligible);
}
