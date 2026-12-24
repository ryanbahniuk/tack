import type { Connection, TackConfig } from "../config/schema";
import { claudeArtifactPublisher } from "./claude-artifact";
import { confluencePublisher } from "./confluence";
import type { PublishRunner } from "./connector";
import { googleDocPublisher } from "./google-doc";
import { localPublisher } from "./local";
import type { PagePublisher } from "./types";

export function publisherFor(config: TackConfig, connection: Connection, runner?: PublishRunner): PagePublisher {
  switch (connection.kind) {
    case "mcp": throw new Error(`Connection "${connection.name}" is not a publish destination.`);
    case "local": return localPublisher;
    case "confluence": return confluencePublisher(config, connection, runner);
    case "google-doc": return googleDocPublisher(config, connection, runner);
    case "claude-artifact": return claudeArtifactPublisher(config, runner, connection);
  }
}

export * from "./connections";
export { PUBLISHER_KINDS, isPublisherKind, type PagePublisher, type PublisherKind } from "./types";
