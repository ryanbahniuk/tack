export const DIFF_PAGE_LINES = 200;

export interface DiffFileSection {
  path: string;
  added: number;
  removed: number;
  text: string;
}

export interface DiffPage {
  diffPreview: string;
  diffLines: number;
  truncated: boolean;
  nextOffset?: number;
}

const HEADER = /^diff --git a\/(.*) b\/(.*)$/;

function sectionPath(lines: string[]): string {
  const rename = lines.find((l) => l.startsWith("rename to "));
  if (rename) return rename.slice("rename to ".length);
  return HEADER.exec(lines[0]!)?.[2] ?? lines[0]!.slice("diff --git ".length);
}

function section(lines: string[]): DiffFileSection {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith("@@")) inHunk = true;
    else if (line.startsWith("diff --git ")) inHunk = false;
    else if (inHunk && line.startsWith("+")) added++;
    else if (inHunk && line.startsWith("-")) removed++;
  }
  return { path: sectionPath(lines), added, removed, text: lines.join("\n") };
}

export function diffToLines(diff: string): string[] {
  return diff ? diff.replace(/\n$/, "").split("\n") : [];
}

export function splitDiffByFile(diff: string): DiffFileSection[] {
  const sections: DiffFileSection[] = [];
  let current: string[] | null = null;
  for (const line of diffToLines(diff)) {
    if (line.startsWith("diff --git ")) {
      if (current) sections.push(section(current));
      current = [line];
    } else if (current) current.push(line);
  }
  if (current) sections.push(section(current));
  return sections;
}

export function pathMatches(file: string, path: string): boolean {
  const prefix = path.replace(/\/+$/, "");
  return prefix === "" || file === prefix || file.startsWith(`${prefix}/`);
}

export function filterDiffByPath(diff: string, path: string): string {
  return splitDiffByFile(diff).filter((s) => pathMatches(s.path, path)).map((s) => s.text).join("\n");
}

export function pageDiff(diff: string, offset = 0, path?: string, pageSize = DIFF_PAGE_LINES, tool = "read_agent_output"): DiffPage {
  const lines = diffToLines(diff);
  const end = offset + pageSize;
  const shown = lines.slice(offset, end);
  if (end >= lines.length) return { diffPreview: shown.join("\n"), diffLines: lines.length, truncated: false };
  const more = lines.length - end;
  const marker = `… ${more} more lines; call ${tool} again with offset=${end}${path !== undefined ? ` and path=${path}` : ""}`;
  return { diffPreview: [...shown, marker].join("\n"), diffLines: lines.length, truncated: true, nextOffset: end };
}

export function readDiffPage(diff: string, opts: { path?: string; offset?: number; tool?: string } = {}): DiffPage & { diffFiles: Omit<DiffFileSection, "text">[] } {
  const diffFiles = splitDiffByFile(diff).map(({ path, added, removed }) => ({ path, added, removed }));
  if (!diff) return { diffPreview: "(no diff)", diffFiles, diffLines: 0, truncated: false };
  if (opts.path === undefined) return { ...pageDiff(diff, opts.offset, undefined, DIFF_PAGE_LINES, opts.tool), diffFiles };
  const selected = filterDiffByPath(diff, opts.path);
  if (!selected) return { diffPreview: `(no changes under ${opts.path})`, diffFiles, diffLines: 0, truncated: false };
  return { ...pageDiff(selected, opts.offset, opts.path, DIFF_PAGE_LINES, opts.tool), diffFiles };
}
