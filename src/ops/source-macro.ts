import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { sourceFiles } from './source-files';

export function embedTackSource(): string {
  const files = sourceFiles(resolve(import.meta.dir, '../..'), Infinity);
  const version = createHash('sha256').update(JSON.stringify(files)).digest('hex');
  return Buffer.from(Bun.gzipSync(JSON.stringify({ version, files }))).toString('base64');
}
