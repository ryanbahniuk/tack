import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { embedTackSource } from './source-macro';
import { currentTackSource, diskSource, embeddedSource, listTackSource, readTackSource, searchTackSource } from './source';

test('macro embeds allowed source and skips generated and hidden files', () => {
  const payload = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(Buffer.from(embedTackSource(), 'base64'))));
  const paths: string[] = payload.files.map((f: { path: string }) => f.path);
  expect(paths).toContain('src/ops/source.ts'); expect(paths).toContain('README.md'); expect(paths).toContain('GUARDRAILS.md');
  expect(paths.some(p => p.split('/').some(x => ['node_modules', '.git', 'dist'].includes(x)))).toBe(false);
  expect(payload.version).toMatch(/^[a-f0-9]{64}$/);
});

test('embedded source lists, searches and reads the running source', async () => {
  const src = await embeddedSource();
  expect(listTackSource(src, { dir: 'src/ops' }).files.some(f => f.path === 'src/ops/source.ts')).toBe(true);
  expect(searchTackSource(src, { query: 'TackSource', path: 'src/ops/source.ts' }).hits.length).toBeGreaterThan(0);
  expect(readTackSource(src, { path: 'README.md', endLine: 2 }).text).toContain('1:');
  expect(readTackSource(src, { path: 'GUARDRAILS.md', endLine: 1 }).text).toContain('Guardrails');
  expect((await currentTackSource('/$bunfs/main')).origin).toBe('embedded');
  expect((await currentTackSource(resolve('bin/tack.ts'))).origin).toBe('disk');
});

test('disk source restricts paths and search and read respect limits', () => {
  const root = mkdtempSync(join(tmpdir(), 'tack-source-'));
  mkdirSync(join(root, 'src')); mkdirSync(join(root, 'src', 'dist'));
  writeFileSync(join(root, 'src', 'a.ts'), 'Alpha\nbeta\nALPHA\n' + 'x\n'.repeat(2100));
  writeFileSync(join(root, 'src', 'long.ts'), 'x'.repeat(110000));
  writeFileSync(join(root, 'secret.ts'), 'secret');
  writeFileSync(join(root, 'src', 'dist', 'generated.ts'), 'generated');
  const outside = join(tmpdir(), `outside-${Date.now()}.ts`); writeFileSync(outside, 'secret');
  symlinkSync(outside, join(root, 'src', 'escape.ts'));
  const src = diskSource(root);
  expect(src.files().map(f => f.path)).toEqual(['src/a.ts', 'src/long.ts']);
  for (const path of ['../secret.ts', outside, 'secret.ts', 'src/escape.ts']) expect(() => readTackSource(src, { path })).toThrow('Allowed areas');
  expect(searchTackSource(src, { query: 'alpha', path: 'src/a.ts' }).hits).toHaveLength(2);
  expect(searchTackSource(src, { query: '^b.ta$', regex: true }).hits[0]?.line).toBe(2);
  expect(searchTackSource(src, { query: 'alpha', limit: 1 }).hits).toHaveLength(1);
  expect(readTackSource(src, { path: 'src/a.ts', startLine: 2, endLine: 3 }).text).toBe('2: beta\n3: ALPHA');
  expect(readTackSource(src, { path: 'src/a.ts' }).text.split('\n')).toHaveLength(2000);
  expect(readTackSource(src, { path: 'src/long.ts' }).text.length).toBeLessThanOrEqual(100000);
});

test('bundled macro payload works outside the repository', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tack-bundle-'));
  const entry = join(dir, 'entry.ts');
  writeFileSync(entry, `import { EMBEDDED } from ${JSON.stringify(resolve('src/ops/source-bundle.ts'))}; const p = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(Buffer.from(EMBEDDED, 'base64')))); console.log(p.files.find((f) => f.path === 'src/ops/source.ts').text);`);
  const build = await Bun.build({ entrypoints: [entry], outdir: dir, target: 'bun' });
  expect(build.success).toBe(true);
  const proc = Bun.spawn(['bun', join(dir, 'entry.js')], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
  const output = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0); expect(output).toContain('export type TackSource');
});
