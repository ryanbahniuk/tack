/** Count changed lines per file without exposing patch contents. */
export function parseDiffStat(patch: string): string {
  const files = new Map<string, { add: number; del: number }>();
  let current: string | undefined, inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) { current = line.match(/^diff --git a\/(.*?) b\/(.*)$/)?.[2]; inHunk = false; if (current) files.set(current, files.get(current) ?? { add: 0, del: 0 }); }
    else if (line.startsWith("@@")) inHunk = true;
    else if (current && inHunk && line.startsWith("+")) files.get(current)!.add++;
    else if (current && inHunk && line.startsWith("-")) files.get(current)!.del++;
  }
  return [...files].map(([name, n]) => `${name} +${n.add} -${n.del}`).join("\n");
}
