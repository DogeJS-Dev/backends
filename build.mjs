import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { readFileSync, readdirSync, rmSync } from 'node:fs';

const common = { bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', minify: true, legalComments: 'none' };

rmSync('dist', { recursive: true, force: true });

// 1. Main entry: ONE self-contained minified ESM file with dependencies bundled (for CDN / <script type="module">).
//    npm consumers that bundle themselves still tree-shake (sideEffects: false).
await build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/index.mjs' });

// 2. Subpath entries: one file each, sharing code through chunks so that classes (and the BackendError
//    class) are not duplicated when a page imports several of them.
await build({
  ...common,
  entryPoints: {
    esplora: 'src/entry-esplora.ts',
    'core-rpc': 'src/entry-core-rpc.ts',
    fallback: 'src/entry-fallback.ts',
    watch: 'src/entry-watch.ts',
    lite: 'src/entry-lite.ts',
    public: 'src/entry-public.ts',
  },
  splitting: true,
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  chunkNames: 'chunks/[name]-[hash]',
});

// 3. Type declarations (dist/index.d.ts, dist/entry-*.d.ts).
execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json'], { stdio: 'inherit' });

const report = (f) => {
  const code = readFileSync(f);
  console.log(`${f}: ${code.length} bytes minified, ${gzipSync(code, { level: 9 }).length} bytes gzipped`);
};
report('dist/index.mjs');
for (const f of ['esplora', 'core-rpc', 'fallback', 'watch', 'lite', 'public']) report(`dist/${f}.mjs`);
for (const f of readdirSync('dist/chunks')) report(`dist/chunks/${f}`);
