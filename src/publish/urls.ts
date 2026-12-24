import type { PublisherKind } from "./types";

export function parseArtifactUrl(text: string): string | undefined {
  const matches = text.match(/https:\/\/claude\.ai\/[A-Za-z0-9_\-/]*artifact\/[A-Za-z0-9_\-/?=&%#]+/gi);
  return matches?.at(-1);
}

export function ownsConfluenceUrl(url: string): boolean {
  return /^https:\/\/[a-z0-9-]+\.atlassian\.net\/wiki\/\S+$/i.test(url);
}

export function ownsGoogleDocUrl(url: string): boolean {
  return /^https:\/\/docs\.google\.com\/document\/d\/[A-Za-z0-9_-]+\S*$/.test(url);
}

const OWNS: Record<PublisherKind, (url: string) => boolean> = {
  "claude-artifact": (url) => parseArtifactUrl(url) === url,
  confluence: ownsConfluenceUrl,
  "google-doc": ownsGoogleDocUrl,
  local: (url) => url.startsWith("file://"),
};

export function kindOwnsUrl(kind: PublisherKind, url: string): boolean {
  return OWNS[kind](url);
}
