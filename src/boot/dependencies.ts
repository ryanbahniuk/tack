import type { Project } from "../config/schema";

export class BootDependencyError extends Error {}

type Projects = { projects: Pick<Project, "name" | "boot">[] };

export function bootDependencies(config: Projects, project: string): string[] {
  const byName = new Map(config.projects.map((p) => [p.name, p]));
  const order: string[] = [];
  const done = new Set<string>();
  const visit = (name: string, path: string[]) => {
    if (path.includes(name)) throw new BootDependencyError(`Boot dependency cycle: ${[...path.slice(path.indexOf(name)), name].join(" → ")}`);
    if (done.has(name)) return;
    for (const dep of byName.get(name)?.boot?.dependsOn ?? []) visit(dep, [...path, name]);
    done.add(name);
    if (name !== project) order.push(name);
  };
  visit(project, []);
  return order;
}

export function validateBootDependencies(projects: Projects["projects"]): void {
  const byName = new Map(projects.map((p) => [p.name, p]));
  for (const project of projects) {
    for (const dep of project.boot?.dependsOn ?? []) {
      const where = `projects.${project.name}.boot.dependsOn`;
      if (dep === project.name) throw new Error(`${where} lists ${project.name} itself; a project can't depend on its own boot`);
      const target = byName.get(dep);
      if (!target) throw new Error(`${where}: "${dep}" is not a configured project. Known: ${[...byName.keys()].join(", ") || "(none)"}`);
      if (!target.boot) throw new Error(`${where}: "${dep}" has no boot configuration, so Tack can't start it; add boot to ${dep}`);
    }
  }
  for (const project of projects) {
    try { bootDependencies({ projects }, project.name); }
    catch (error) { throw new Error(`projects.${project.name}.boot.dependsOn: ${(error as Error).message}`); }
  }
}
