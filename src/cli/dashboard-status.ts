export type StatusKind = "busy" | "ok" | "error" | "info";

export interface RowStatus {
  kind: StatusKind;
  text: string;
  at: number;
}

export const SPINNER_FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export const STATUS_TTL_MS: Record<StatusKind, number> = {
  busy: Number.POSITIVE_INFINITY,
  ok: 10_000,
  info: 10_000,
  error: 30_000,
};

export function statusExpired(status: RowStatus, now: number): boolean {
  return now - status.at >= STATUS_TTL_MS[status.kind];
}

export function setStatus(statuses: ReadonlyMap<string, RowStatus>, id: string, status: RowStatus): Map<string, RowStatus> {
  const next = new Map(statuses);
  next.set(id, status);
  return next;
}

export function clearStatus(statuses: ReadonlyMap<string, RowStatus>, id: string): ReadonlyMap<string, RowStatus> {
  if (!statuses.has(id)) return statuses;
  const next = new Map(statuses);
  next.delete(id);
  return next;
}

/** Returns the same map when nothing expired, so a React state update bails out. */
export function clearExpired(statuses: ReadonlyMap<string, RowStatus>, now: number): ReadonlyMap<string, RowStatus> {
  let next: Map<string, RowStatus> | null = null;
  for (const [id, status] of statuses) {
    if (!statusExpired(status, now)) continue;
    next ??= new Map(statuses);
    next.delete(id);
  }
  return next ?? statuses;
}

export function hasBusyStatus(statuses: ReadonlyMap<string, RowStatus>, global: RowStatus | null): boolean {
  return global?.kind === "busy" || [...statuses.values()].some((s) => s.kind === "busy");
}

export interface StatusDisplay {
  glyph: string;
  color: "cyan" | "green" | "red" | "yellow";
}

export function renderStatus(status: Pick<RowStatus, "kind">, frame: number): StatusDisplay {
  switch (status.kind) {
    case "busy": return { glyph: SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!, color: "cyan" };
    case "ok": return { glyph: "✔", color: "green" };
    case "error": return { glyph: "✖", color: "red" };
    case "info": return { glyph: "", color: "yellow" };
  }
}

export function statusLabel(status: RowStatus, frame: number): string {
  const { glyph } = renderStatus(status, frame);
  return glyph ? `${glyph} ${status.text}` : status.text;
}
