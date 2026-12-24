import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { ProjectionRow } from "../db";

export function contentHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function hasLocalContent(row: Pick<ProjectionRow, "source_ref">): boolean {
  return !!row.source_ref && existsSync(row.source_ref);
}

export function editedOutOfBand(row: Pick<ProjectionRow, "source_ref" | "content_hash">): boolean {
  return !!row.content_hash && hasLocalContent(row) && contentHash(row.source_ref!) !== row.content_hash;
}

export function hasHandEdits(row: Pick<ProjectionRow, "source_ref" | "content_hash" | "hand_edited">): boolean {
  return !!row.hand_edited || editedOutOfBand(row);
}
