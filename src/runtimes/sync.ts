import { setRuntimeVersionsInConfig } from "../config/edit";
import type { RuntimeKind, TackConfig } from "../config/schema";
import { runtimeBin, runtimeVersion } from "./resolve";

export type RuntimeSyncResult =
  | { kind: RuntimeKind; status: "unpinned" }
  | { kind: RuntimeKind; status: "unavailable"; error: string }
  | { kind: RuntimeKind; status: "pinned" | "already"; version: string };

export async function syncRuntimePins(config: TackConfig, configPath: string, kinds: readonly RuntimeKind[]): Promise<{ results: RuntimeSyncResult[]; changed: boolean }> {
  const results: RuntimeSyncResult[] = [];
  const versions = new Map<RuntimeKind, string>();
  for (const kind of kinds) {
    if (!config.runtimes[kind]?.version) {
      results.push({ kind, status: "unpinned" });
      continue;
    }
    try {
      versions.set(kind, runtimeVersion(runtimeBin(config, kind), kind));
    } catch (err) {
      results.push({ kind, status: "unavailable", error: (err as Error).message });
    }
  }
  const changed = await setRuntimeVersionsInConfig(configPath, versions);
  for (const [kind, version] of versions) {
    results.push({ kind, status: changed.includes(kind) ? "pinned" : "already", version });
  }
  return { results, changed: changed.length > 0 };
}
