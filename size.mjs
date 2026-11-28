// Measures a minimal consumer bundle (what a page ships) for the full Esplora client vs the lite entry.
// Usage: node size.mjs          (bundles the built files in dist/)
//        node size.mjs --src    (bundles src/ instead; no build needed)
import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';

const src = process.argv.includes('--src');
const at = (dist, source) => (src ? source : dist);
const consumer = (importFrom, cls) => `
import { ${cls}, watchAddress } from '${importFrom}';
const backend = new ${cls}({ baseUrl: 'https://example.invalid' });
const w = watchAddress(backend, { address: 'D5ERdEN1gsouFSs7zsq7VYJxyWP6dP28H1', minAmountKoinu: 100000000n });
w.on('confirmed', (d) => console.log(d.txid));
`;
const cases = [
  ['full: EsploraBackend + watchAddress from the main entry', consumer(at('./dist/index.mjs', './src/index.ts'), 'EsploraBackend')],
  ['lite: EsploraLiteBackend + watchAddress from /lite', consumer(at('./dist/lite.mjs', './src/entry-lite.ts'), 'EsploraLiteBackend')],
];
const results = [];
for (const [label, contents] of cases) {
  const r = await build({
    stdin: { contents, resolveDir: process.cwd(), loader: 'js' },
    bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'es2022', write: false, legalComments: 'none',
  });
  const code = r.outputFiles[0].contents;
  const row = { label, minified: code.length, gzip: gzipSync(code, { level: 9 }).length };
  results.push(row);
  console.log(`${label}: ${row.minified} bytes minified, ${row.gzip} bytes gzipped`);
}
const [full, lite] = results;
console.log(`lite is ${(100 - (lite.minified / full.minified) * 100).toFixed(1)}% smaller minified, ${(100 - (lite.gzip / full.gzip) * 100).toFixed(1)}% smaller gzipped`);
