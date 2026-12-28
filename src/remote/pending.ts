import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Project, TackConfig } from "../config/schema";
import { cloneDestination, parseGitHubRepo } from "../projects/clone";
import { TACK_HOME } from "../paths";
import type { ProjectSource } from "./protocol";

export const PENDING_SUFFIX = " (cloned on first sync)";
export const PENDING_DIR = join(TACK_HOME, "pending-projects");

export interface PendingProject extends ProjectSource {
  path: string;
}

const repoKey = (repo: string | undefined): string | null => {
  const ref = repo ? parseGitHubRepo(repo) : null;
  return ref ? `${ref.owner}/${ref.repo}`.toLowerCase() : null;
};

export const sameRepo = (a: string | undefined, b: string | undefined): boolean => {
  const key = repoKey(a);
  return key !== null && key === repoKey(b);
};

export function pendingSources(box: Pick<TackConfig, "projects" | "projectsDir">, sources: ProjectSource[]): PendingProject[] {
  const pending: PendingProject[] = [];
  for (const source of sources) {
    const ref = parseGitHubRepo(source.repo);
    if (!ref) continue;
    const sameName = box.projects.find((p) => p.name === source.name);
    if (sameName) continue;
    if (box.projects.some((p) => sameRepo(p.repo, source.repo))) continue;
    if (pending.some((p) => p.name === source.name || sameRepo(p.repo, source.repo))) continue;
    pending.push({ ...source, path: cloneDestination(ref, box.projectsDir) });
  }
  return pending;
}

const fileFor = (sessionId: string, dir: string) => join(dir, `${sessionId}.json`);

export function readPending(sessionId: string, dir = PENDING_DIR): PendingProject[] {
  try {
    const raw = JSON.parse(readFileSync(fileFor(sessionId, dir), "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function writePending(sessionId: string, pending: PendingProject[], dir = PENDING_DIR): void {
  const file = fileFor(sessionId, dir);
  if (!pending.length) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dir, { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(pending));
  renameSync(temp, file);
}

export function removePending(sessionId: string, name: string, dir = PENDING_DIR): void {
  writePending(sessionId, readPending(sessionId, dir).filter((p) => p.name !== name), dir);
}

export function mergePending<C extends Pick<TackConfig, "projects">>(config: C, pending: PendingProject[]): C {
  const extra = pending
    .filter((p) => !config.projects.some((c) => c.name === p.name))
    .map(({ name, path, repo, description, metadata, frontend, prWatch }): Project => ({
      name,
      path,
      repo,
      description: description + PENDING_SUFFIX,
      ...(metadata ? { metadata } : {}),
      ...(frontend !== undefined ? { frontend } : {}),
      ...(prWatch ? { prWatch } : {}),
    }));
  return extra.length ? { ...config, projects: [...config.projects, ...extra] } : config;
}
