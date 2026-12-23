import type { SessionPrRow } from "../db";

export function sessionPrsSettled(prs: Pick<SessionPrRow, "state">[]): boolean {
  return prs.length > 0 && prs.every(pr => pr.state === "merged" || pr.state === "closed") && prs.some(pr => pr.state === "merged");
}
export function completionMarker(prs: Pick<SessionPrRow, "state" | "merged_at">[]): string | null {
  return prs.filter(pr => pr.state === "merged" && pr.merged_at).map(pr => pr.merged_at!).sort().at(-1) ?? null;
}
