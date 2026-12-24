import type { Connection, TackConfig } from "../config/schema";
import { publishTools, runPublishTurn, type PublishRunner } from "./connector";
import type { PagePublisher } from "./types";
import { kindOwnsUrl, parseArtifactUrl } from "./urls";

export { parseArtifactUrl } from "./urls";

export function claudeArtifactPublisher(config: TackConfig, runner?: PublishRunner, connection?: Connection): PagePublisher {
  return { kind: "claude-artifact", label: "Claude Artifact", format: "html", owns: (url) => kindOwnsUrl("claude-artifact", url), async publish(input) {
    const prompt = `Read the HTML file ${input.file}. ${input.existingUrl ? `First call Artifact with action: "read" on ${input.existingUrl}. Then publish using url: ${input.existingUrl} to retain the link.` : "Publish a new private artifact."} Use the Artifact tool with file_path: ${input.file}, icon: "book", title: ${input.title}, description: ${input.description ?? "Session summary"}. Finish with a final line ARTIFACT_URL: <url>.`;
    const url = parseArtifactUrl(await runPublishTurn(config, input.file, prompt, { allowTools: connection ? publishTools(connection, ["Artifact"]) : ["Read", "Artifact"], connection, runner, sessionId: input.sessionId, model: connection?.model }));
    if (!url) throw new Error(`Artifact publisher returned no valid URL; the local file remains at ${input.file}`);
    return { url };
  } };
}
