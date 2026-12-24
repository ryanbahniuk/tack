import type { Connection, TackConfig } from "../config/schema";
import { PUBLISHER_KINDS, type PublisherKind } from "./types";
import { kindOwnsUrl } from "./urls";

type Configured = Partial<Pick<TackConfig, "connections" | "projections">>;

/** Declared connections first, then a built-in for each kind nothing declares. */
export function withBuiltInConnections(declared: Connection[]): Connection[] {
  const builtIns = PUBLISHER_KINDS
    .filter((kind) => !declared.some((c) => c.kind === kind || c.name === kind))
    .map((kind) => ({ name: kind, kind }));
  return [...declared, ...builtIns];
}

export function connectionsOf(config: Configured): Connection[] {
  return (config.connections ?? withBuiltInConnections([])).filter(c => c.kind !== "mcp");
}

export function findConnection(config: Configured, name: string): Connection {
  const found = connectionsOf(config).find((c) => c.name === name);
  if (!found) throw new Error(`Unknown connection "${name}". Known: ${connectionsOf(config).map((c) => c.name).join(", ")}`);
  return found;
}

export function connectionOfKind(config: Configured, kind: PublisherKind): Connection | undefined {
  const all = connectionsOf(config);
  return all.find((c) => c.name === kind && c.kind === kind) ?? all.find((c) => c.kind === kind);
}

export function defaultConnection(config: Configured): Connection {
  const name = config.projections?.defaultConnection;
  if (name) return findConnection(config, name);
  const found = connectionOfKind(config, "claude-artifact") ?? connectionsOf(config)[0];
  if (!found) throw new Error("No publish connection is configured. Add a publish destination to connections.");
  return found;
}

export function connectionOwning(config: Configured, url: string): Connection | undefined {
  return connectionsOf(config).find((c) => c.kind !== "mcp" && kindOwnsUrl(c.kind, url));
}

export function connectionFor(config: Configured, projection: { id: string; connection: string; kind: PublisherKind }): Connection {
  const found = connectionsOf(config).find((c) => c.name === projection.connection && c.kind !== "mcp") ?? connectionOfKind(config, projection.kind);
  if (!found) throw new Error(`Projection ${projection.id} uses connection "${projection.connection}", which is not configured, and no ${projection.kind} connection exists. Add one to connections in your config.`);
  return found;
}
