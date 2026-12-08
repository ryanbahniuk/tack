/** Only the session's own booted apps: http(s) on a loopback host, any port. The
 * attended session drives the human's real Chrome, so it must not become a way to
 * reach the wider network or the human's signed-in sites. */
export function isAllowedBrowserUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

export function screenshotSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "screenshot";
}

export const CHROME_MCP_PREFIX = "mcp__claude-in-chrome__";
/** Claude in Chrome tools that take the browser somewhere new. */
export const CHROME_NAVIGATION_TOOLS = [`${CHROME_MCP_PREFIX}navigate`, `${CHROME_MCP_PREFIX}tabs_create_mcp`] as const;

/** Claude in Chrome's `navigate` takes these in place of a URL to move through the
 * tab's own history. */
const HISTORY_MOVES = new Set(["back", "forward"]);

function urlInputs(value: unknown, key = ""): string[] {
  if (typeof value === "string") return /url/i.test(key) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((v) => urlInputs(v, key));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => urlInputs(v, k));
  return [];
}

/** `navigate` defaults a scheme-less URL to https, so check what it will open. */
function withScheme(raw: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
}

/**
 * The PreToolUse decision for a screenshot session's Claude in Chrome navigation
 * (`tack __screenshot-url-guard`). Denies any url-bearing input that isn't http(s)
 * on a loopback host. Returns null to leave the call to Claude Code's and the
 * extension's own permission prompts (never an allow, which would skip them).
 * Unreadable hook input denies.
 */
export function screenshotUrlGuardDecision(raw: string): { permissionDecision: "deny"; permissionDecisionReason: string } | null {
  let input: { tool_name?: unknown; tool_input?: unknown };
  try { input = JSON.parse(raw) as typeof input; }
  catch { return { permissionDecision: "deny", permissionDecisionReason: "Tack could not read this navigation request, so it was blocked." }; }
  if (typeof input?.tool_name !== "string" || !(CHROME_NAVIGATION_TOOLS as readonly string[]).includes(input.tool_name)) return null;
  for (const url of urlInputs(input.tool_input)) {
    const trimmed = url.trim();
    if (HISTORY_MOVES.has(trimmed.toLowerCase())) continue;
    if (!isAllowedBrowserUrl(withScheme(trimmed)))
      return {
        permissionDecision: "deny",
        permissionDecisionReason: `Screenshot sessions may only open http(s) pages on localhost, 127.0.0.1 or [::1]; ${JSON.stringify(trimmed)} was blocked. Open the url boot_app returned.`,
      };
  }
  return null;
}
