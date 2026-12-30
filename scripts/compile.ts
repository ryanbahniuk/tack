import { resolve } from 'node:path';
import { compileTargets } from './compile-targets';

let builds: ReturnType<typeof compileTargets>;
try {
  builds = compileTargets(process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

for (const { target, outfile } of builds) {
  const result = await Bun.build({
    entrypoints: ['./bin/tack.ts', './src/boot/worker.ts'],
    compile: { outfile, ...(target ? { target } : {}) },
    plugins: [{
      name: 'stub-react-devtools-core',
      setup(build) {
        build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: resolve(import.meta.dir, 'react-devtools-core-stub.ts') }));
      },
    }],
  });
  for (const log of result.logs) console.error(log);
  if (!result.success) process.exit(1);
}
