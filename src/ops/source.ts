import { findTackRoot } from '../process/version';
import { allowedAreas, readSourceFile, sourceFiles, validSourcePath } from './source-files';

export type TackSource = { origin: 'embedded' | 'disk'; files(): { path: string; size: number }[]; read(path: string): string | undefined };
let embedded: Promise<TackSource> | undefined;
export function embeddedSource(): Promise<TackSource> {
  return embedded ??= import('./source-bundle').then(({ EMBEDDED }) => {
    const payload = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(Buffer.from(EMBEDDED, 'base64')))) as { files: { path: string; text: string }[] };
    const index = new Map(payload.files.map(file => [file.path, file.text]));
    return { origin: 'embedded' as const, files: () => [...index].map(([path, text]) => ({ path, size: Buffer.byteLength(text) })), read: (path: string) => index.get(path) };
  });
}
export function diskSource(root: string): TackSource {
  return { origin: 'disk', files: () => sourceFiles(root).map(({ path, text }) => ({ path, size: Buffer.byteLength(text) })), read: path => readSourceFile(root, path) };
}
export async function currentTackSource(entry = Bun.main): Promise<TackSource> {
  const root = entry.startsWith('/$bunfs/') ? undefined : findTackRoot(entry);
  return root ? diskSource(root) : embeddedSource();
}
function invalid(path: string): never { throw new Error(`Unknown or disallowed source path "${path}". Allowed areas: ${allowedAreas}.`); }
function prefix(src: TackSource, path: string): string {
  if (path.startsWith('/') || path.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.') || p === 'node_modules' || p === 'dist')) return invalid(path);
  if (!src.files().some(f => f.path === path || f.path.startsWith(`${path}/`))) return invalid(path);
  return path;
}
export function listTackSource(src: TackSource, opts: { dir?: string } = {}) {
  const dir = opts.dir ? prefix(src, opts.dir.replace(/\/$/, '')) : undefined;
  return { origin: src.origin, files: src.files().filter(f => !dir || f.path.startsWith(`${dir}/`) || f.path === dir) };
}
export function searchTackSource(src: TackSource, opts: { query: string; regex?: boolean; path?: string; limit?: number }) {
  const path = opts.path ? prefix(src, opts.path.replace(/\/$/, '')) : undefined;
  const limit = Math.max(1, Math.min(500, opts.limit ?? 50)), hits: { path: string; line: number; text: string }[] = [];
  const regex = opts.regex ? new RegExp(opts.query, 'i') : undefined;
  for (const file of src.files()) {
    if (path && file.path !== path && !file.path.startsWith(`${path}/`)) continue;
    const text = src.read(file.path); if (text === undefined) continue;
    for (const [i, line] of text.split('\n').entries()) {
      if (regex ? regex.test(line) : line.toLowerCase().includes(opts.query.toLowerCase())) hits.push({ path: file.path, line: i + 1, text: line });
      if (hits.length >= limit) return { origin: src.origin, hits };
    }
  }
  return { origin: src.origin, hits };
}
export function readTackSource(src: TackSource, opts: { path: string; startLine?: number; endLine?: number }) {
  if (!validSourcePath(opts.path)) return invalid(opts.path);
  const text = src.read(opts.path); if (text === undefined) return invalid(opts.path);
  const lines = text.split('\n'), start = Math.max(1, opts.startLine ?? 1), end = Math.min(lines.length, opts.endLine ?? lines.length, start + 1999);
  const output: string[] = []; let chars = 0;
  for (let i = start; i <= end; i++) {
    const line = `${i}: ${lines[i - 1]}`;
    const remaining = 100000 - chars - (output.length ? 1 : 0);
    if (remaining <= 0) break;
    output.push(line.slice(0, remaining)); chars += Math.min(line.length, remaining) + (output.length > 1 ? 1 : 0);
    if (line.length > remaining) break;
  }
  return { origin: src.origin, path: opts.path, totalLines: lines.length, text: output.join('\n') };
}
