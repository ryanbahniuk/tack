import { resolve } from 'node:path';

const result = await Bun.build({
  entrypoints: ['./bin/tack.ts'],
  compile: { outfile: 'dist/tack' },
  plugins: [{
    name: 'stub-react-devtools-core',
    setup(build) {
      build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: resolve(import.meta.dir, 'react-devtools-core-stub.ts') }));
    },
  }],
});
for (const log of result.logs) console.error(log);
if (!result.success) process.exit(1);
