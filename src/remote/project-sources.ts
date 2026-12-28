import type { TackConfig } from "../config/schema";
import type { ProjectSource } from "./protocol";

export function projectSources(config: Pick<TackConfig, "projects">): ProjectSource[] {
  return config.projects.flatMap((p) =>
    p.repo
      ? [{
          name: p.name,
          repo: p.repo,
          description: p.description.slice(0, 4000),
          ...(p.metadata ? { metadata: p.metadata } : {}),
          ...(p.frontend !== undefined ? { frontend: p.frontend } : {}),
          ...(p.prWatch ? { prWatch: p.prWatch } : {}),
        }]
      : [],
  );
}
