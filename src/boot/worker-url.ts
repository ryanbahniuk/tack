export function bootWorkerUrl(metaUrl = import.meta.url): string | URL {
  // Bun standalone builds embed additional entrypoints under /$bunfs/root/.
  return metaUrl.startsWith("file:///$bunfs/") ? "/$bunfs/root/src/boot/worker.js" : new URL("./worker.ts", metaUrl);
}
