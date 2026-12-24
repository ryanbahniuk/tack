import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

const areas = ['bin', 'src', 'test'];
const top = ['package.json', 'README.md', 'SPEC.md', 'AGENTS.md', 'GUARDRAILS.md'];
export const allowedAreas = 'bin/, src/, test/, package.json, README.md, SPEC.md, AGENTS.md, GUARDRAILS.md';
export function validSourcePath(path: string): boolean {
  const parts = path.split('/');
  return !!path && !isAbsolute(path) && parts.every(p => p && p !== '..' && p !== '.' && !p.startsWith('.') && p !== 'node_modules' && p !== 'dist') && (top.includes(path) || (areas.includes(parts[0]!) && parts.length > 1 && /\.(ts|tsx|js|json|md)$/.test(path)));
}
export function sourceFiles(root: string, maxSize = 1_000_000): { path: string; text: string }[] {
  const base = realpathSync(root), files: { path: string; text: string }[] = [];
  const walk = (dir: string) => {
    let entries;
    try { entries = readdirSync(join(base, dir), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else if (validSourcePath(path)) {
        const text = readSourceFile(base, path, maxSize);
        if (text !== undefined) files.push({ path, text });
      }
    }
  };
  for (const dir of areas) walk(dir);
  for (const path of top) { const text = readSourceFile(base, path, maxSize); if (text !== undefined) files.push({ path, text }); }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
export function readSourceFile(root: string, path: string, maxSize = 1_000_000): string | undefined {
  if (!validSourcePath(path)) return undefined;
  try {
    const base = realpathSync(root), resolved = realpathSync(join(base, path)), rel = relative(base, resolved);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
    const stat = statSync(resolved);
    if (!stat.isFile() || stat.size > maxSize) return undefined;
    const data = readFileSync(resolved);
    if (data.includes(0)) return undefined;
    return data.toString('utf8');
  } catch { return undefined; }
}
