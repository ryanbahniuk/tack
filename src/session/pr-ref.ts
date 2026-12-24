import type { SessionPrRow } from "../db";
import { parseGithubPrUrl } from "../projects/prs";

/**
 * Resolves a supervisor tool's `pr` argument (`fix_pr`, `screenshot_pr`, `read_pr`) against
 * the session's PRs: an exact URL, or a number (`18`, `"18"`, `"#18"`, or a PR URL's trailing number when the URL itself
 * isn't recorded). Errors name the session's PRs so the supervisor can retry, and a
 * number shared by PRs in two repos is refused as ambiguous rather than guessed.
 */
export function resolveSessionPr(prs: SessionPrRow[], ref: number | string): SessionPrRow {
  const list = () =>
    prs.length ? prs.map((p) => `#${p.number ?? "?"} ${p.url}`).join("; ") : "(this session has no PRs)";
  const raw = typeof ref === "number" ? String(ref) : ref.trim();
  const byUrl = prs.find((p) => p.url.replace(/\/+$/, "") === raw.replace(/\/+$/, ""));
  if (byUrl) return byUrl;
  // A PR URL (sub-pages like `/files` included) narrows to its own repo, so a
  // number shared across repos still resolves when the URL names one.
  const parsed = parseGithubPrUrl(raw);
  const num = /^#?(\d+)$/.exec(raw)?.[1] ?? (parsed ? String(parsed.number) : undefined);
  const sameRepo = (p: SessionPrRow) => {
    const own = parsed && parseGithubPrUrl(p.url);
    return !own || `${own.owner}/${own.repo}`.toLowerCase() === `${parsed!.owner}/${parsed!.repo}`.toLowerCase();
  };
  const matches = num ? prs.filter((p) => p.number === Number(num) && sameRepo(p)) : [];
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1)
    throw new Error(`PR number ${num} is ambiguous in this session; pass its URL. Session PRs: ${list()}`);
  throw new Error(`"${raw}" isn't a PR in this session. Session PRs: ${list()}`);
}
