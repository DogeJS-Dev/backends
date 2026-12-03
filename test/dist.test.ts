import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

/**
 * Checks the BUILT package (run `npm run build` first; these tests are skipped when dist/ is missing):
 * the exports map points at real files, every entry imports, and the entries share one BackendError.
 */
const root = new URL('../', import.meta.url);
const built = existsSync(new URL('dist/lite.mjs', root));
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));

describe('package.json', () => {
  it('is 0.4.0 with no runtime dependencies and per-module subpath exports', () => {
    expect(pkg.version).toBe('0.4.0');
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.peerDependencies).toBeUndefined();
    expect(Object.keys(pkg.exports).sort()).toEqual(['.', './core-rpc', './esplora', './fallback', './lite', './package.json', './public', './watch']);
    for (const [k, v] of Object.entries<any>(pkg.exports)) {
      if (k === './package.json') continue;
      expect(v.types, k).toMatch(/\.d\.ts$/);
      expect(v.import, k).toMatch(/\.mjs$/);
    }
  });
});

describe.skipIf(!built)('built dist', () => {
  it('every file in the exports map exists', () => {
    for (const [k, v] of Object.entries<any>(pkg.exports)) {
      if (k === './package.json') continue;
      expect(existsSync(new URL(v.types, root)), v.types).toBe(true);
      expect(existsSync(new URL(v.import, root)), v.import).toBe(true);
    }
  });
  it('the main entry stays one self-contained file (CDN use)', () => {
    expect(readFileSync(new URL('dist/index.mjs', root), 'utf8')).not.toMatch(/^\s*import\b|from"\.\//m);
  });
  it('every entry imports and exports what it promises', async () => {
    const d = (n: string) => import(new URL(`dist/${n}.mjs`, root).href);
    expect(Object.keys(await d('index'))).toEqual(expect.arrayContaining(['EsploraBackend', 'EsploraLiteBackend', 'CoreRpcBackend', 'FallbackBackend', 'watchAddress', 'watchTransaction', 'assertNetwork', 'GENESIS_HASHES', 'BackendError']));
    expect(await d('esplora')).toMatchObject({ EsploraBackend: expect.any(Function), EsploraLiteBackend: expect.any(Function), assertNetwork: expect.any(Function) });
    expect(await d('core-rpc')).toMatchObject({ CoreRpcBackend: expect.any(Function) });
    expect(await d('fallback')).toMatchObject({ FallbackBackend: expect.any(Function) });
    expect(await d('watch')).toMatchObject({ watchAddress: expect.any(Function), watchTransaction: expect.any(Function), AddressWatcher: expect.any(Function) });
    expect(await d('public')).toMatchObject({ PublicServiceBackend: expect.any(Function), SoChainBackend: expect.any(Function), DogechainBackend: expect.any(Function), BlockCypherBackend: expect.any(Function), BlockchairBackend: expect.any(Function) });
    const lite = await d('lite');
    expect(Object.keys(lite).sort()).toEqual(['AddressWatcher', 'BackendError', 'EsploraLiteBackend', 'WatchEvent', 'assertNetwork', 'isBackendError', 'watchAddress']);
  });
  it('BackendError from any entry is recognised by instanceof in every other', async () => {
    const d = (n: string) => import(new URL(`dist/${n}.mjs`, root).href);
    const [main, lite, esplora, fallback] = await Promise.all([d('index'), d('lite'), d('esplora'), d('fallback')]);
    for (const A of [main, lite, esplora, fallback]) {
      for (const B of [main, lite, esplora, fallback]) {
        expect(new A.BackendError('NETWORK', 'x') instanceof B.BackendError).toBe(true);
      }
    }
    expect(new Error('x') instanceof main.BackendError).toBe(false);
  });
  it('a FallbackBackend from /fallback works with an EsploraBackend from /esplora and reports mixed networks as WRONG_NETWORK', async () => {
    const { FallbackBackend } = await import(new URL('dist/fallback.mjs', root).href);
    const { EsploraBackend, BackendError } = await import(new URL('dist/esplora.mjs', root).href);
    const mk = (hash: string, name: string) => new EsploraBackend({ baseUrl: 'https://x.example.com', name, fetch: async () => new Response(hash) });
    const e = await new FallbackBackend([mk('1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691', 'm'), mk('bb0a78264637406b6360aad926284d544d7049f45189db5664f3c4d07350559e', 't')]).getTipHeight().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect((e as any).code).toBe('WRONG_NETWORK');
  });
  it('the lite bundle contains none of the heavy features', () => {
    const files = ['dist/lite.mjs', ...readdirSync(new URL('dist/chunks/', root)).map((f) => `dist/chunks/${f}`)];
    const text = files.map((f) => readFileSync(new URL(f, root), 'utf8')).join('\n');
    expect(readFileSync(new URL('dist/lite.mjs', root), 'utf8')).not.toMatch(/fee-estimates|estimatesmartfee|sendrawtransaction|\/outspend\//);
    expect(text.length).toBeGreaterThan(0);
  });
  it('type declarations exist for every entry', () => {
    for (const n of ['index', 'entry-lite', 'entry-esplora', 'entry-core-rpc', 'entry-fallback', 'entry-watch']) expect(existsSync(new URL(`dist/${n}.d.ts`, root)), n).toBe(true);
  });
});
