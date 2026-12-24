import type { TackConfig } from "../config/schema";
import { listSessionProjections } from "../db";
import { connectionFor, connectionOfKind, connectionOwning, defaultConnection, isPublisherKind, PUBLISHER_KINDS } from "../publish";

export const SESSION_README_DEPRECATION = "`tack session readme` is deprecated; use `tack projection`";

export interface SessionReadmeArgs { link?: string; unlink?: boolean; publish?: boolean; to?: string }

export type SessionReadmePlan =
  | { action: "link"; url: string; connection: string }
  | { action: "unlink"; projectionId: string | null }
  | { action: "create"; connection?: string }
  | { action: "refresh"; projectionId: string };

export function readmeArgsConflict(args: SessionReadmeArgs): string | undefined {
  if (args.to !== undefined && !isPublisherKind(args.to)) return `--to must be one of ${PUBLISHER_KINDS.join(", ")}`;
  if (args.to !== undefined && (args.link !== undefined || args.unlink || args.publish === false)) return "--to can't be combined with --link, --unlink or --no-publish";
  if ([args.link !== undefined, !!args.unlink, args.publish === false].filter(Boolean).length > 1) return "--link, --unlink and --no-publish are mutually exclusive";
  return undefined;
}

export function planSessionReadme(config: TackConfig, sessionId: string, args: SessionReadmeArgs): SessionReadmePlan {
  const latest = listSessionProjections(sessionId).at(-1);
  if (args.link !== undefined) return { action: "link", url: args.link, connection: (connectionOwning(config, args.link.trim()) ?? defaultConnection(config)).name };
  if (args.unlink) return { action: "unlink", projectionId: latest?.id ?? null };
  if (args.to !== undefined && isPublisherKind(args.to)) {
    const target = connectionOfKind(config, args.to);
    if (!target) throw new Error(`No ${args.to} connection is configured`);
    return latest && connectionFor(config, latest).name === target.name ? { action: "refresh", projectionId: latest.id } : { action: "create", connection: target.name };
  }
  return latest ? { action: "refresh", projectionId: latest.id } : { action: "create" };
}
