import { writeFileSync } from "node:fs";
import { readState } from "./state";

export function adoptDashboardClient(env: NodeJS.ProcessEnv = process.env): void {
  const reattach = env.TACK_DASHBOARD_REATTACH;
  if (!reattach) return;
  delete env.TACK_DASHBOARD_REATTACH;
  try { writeFileSync(reattach, ""); } catch {}
  const selected = readState().sessionId;
  if (!env.TACK_ATTACHED_SESSION && selected) env.TACK_ATTACHED_SESSION = selected;
}
