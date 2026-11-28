import { describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';
import { EsploraBackend, EsploraLiteBackend } from '../src/index';
import * as liteEntry from '../src/entry-lite';
import { ADDR, fixture, fixtureText, id, mockFetch, type Reply } from './helpers';

const BASE = 'https://doge-indexer.example.com';
const mkLite = (h: (path: string) => Reply, extra: object = {}) => {
  const f = mockFetch((c) => h(c.path));
  return { f, b: new EsploraLiteBackend({ baseUrl: BASE, fetch: f as any, ...extra }) };
};
const mkFull = (h: (path: string) => Reply, extra: object = {}) => {
  const f = mockFetch((c) => h(c.path));
  return { f, b: new EsploraBackend({ baseUrl: BASE, fetch: f as any, ...extra }) };
};

describe('lite entry: what it contains', () => {
  it('exports the client, the watcher, the error and the network check', () => {
    expect(Object.keys(liteEntry).sort()).toEqual(['AddressWatcher', 'BackendError', 'EsploraLiteBackend', 'WatchEvent', 'assertNetwork', 'isBackendError', 'watchAddress']);
  });
  it('the client has only tip height, address transactions, single transactions and the network check', () => {
    const { b } = mkLite(() => ({}));
    expect(b.capabilities).toEqual({ getTipHeight: true, getAddressTransactions: true, getTransaction: true, getNetwork: true });
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(b)).filter((m) => m !== 'constructor' && typeof (b as any)[m] === 'function');
    expect(methods.sort()).toEqual(['expectOk', 'getAddressTransactions', 'getJson', 'getNetwork', 'getTipHeight', 'getTransaction', 'parseTxList', 'send']);
    for (const m of ['getAddressUtxos', 'getRawTransaction', 'broadcastTransaction', 'getFeeEstimates', 'getUtxo']) expect((b as any)[m]).toBeUndefined();
  });
  it('the full client IS a lite client plus the rest', () => {
    const { b } = mkFull(() => ({}));
    expect(b).toBeInstanceOf(EsploraLiteBackend);
  });
  it('a bundle of the lite entry pulls in no SHA-256, Core RPC, fallback or full client code, and is smaller than the full consumer', async () => {
    const consumer = (from: string, cls: string) => `import { ${cls}, watchAddress } from '${from}'; const b = new ${cls}({ baseUrl: 'https://example.invalid' }); const w = watchAddress(b, { address: '${ADDR}' }); w.on('confirmed', () => 1);`;
    const bundle = (contents: string) =>
      build({ stdin: { contents, resolveDir: new URL('..', import.meta.url).pathname, loader: 'js' }, bundle: true, minify: true, format: 'esm', platform: 'browser', write: false, metafile: true, legalComments: 'none' });
    const lite = await bundle(consumer('./src/entry-lite.ts', 'EsploraLiteBackend'));
    const full = await bundle(consumer('./src/index.ts', 'EsploraBackend'));
    const inputs = Object.keys(lite.metafile.inputs).map((p) => p.replace(/^.*src\//, ''));
    for (const banned of ['sha256.ts', 'core-rpc.ts', 'fallback.ts', 'esplora.ts', 'tx-watch.ts']) expect(inputs, banned).not.toContain(banned);
    // the same validation code is present in both
    for (const kept of ['json.ts', 'validate.ts', 'esplora-parse.ts', 'http.ts', 'address-watch.ts']) expect(inputs, kept).toContain(kept);
    const gz = (r: typeof lite) => gzipSync(r.outputFiles[0]!.contents, { level: 9 }).length;
    expect(gz(lite)).toBeLessThan(gz(full) * 0.85); // measured about 0.76; the margin guards against creeping size
    expect(lite.outputFiles[0]!.contents.length).toBeLessThan(full.outputFiles[0]!.contents.length * 0.85);
  });
});

describe('lite entry: validation is the same as the full client (nothing weakened)', () => {
  const hostileBodies: [string, string][] = [
    ['an HTML page', '<html>bad gateway</html>'],
    ['truncated JSON', '[{"txid":"'],
    ['an object instead of a list', '{}'],
    ['a duplicate key', '[{"txid":"' + id(1) + '","txid":"' + id(2) + '"}]'],
    ['a txid that is not hex', JSON.stringify([{ txid: 'z'.repeat(64), vout: [], status: { confirmed: false } }])],
    ['a negative amount', fixtureText('esplora-address-txs.json').replace('"value": 100000000', '"value": -1')],
    ['an amount above MAX_MONEY', fixtureText('esplora-address-txs.json').replace('"value": 100000000', '"value": 99999999999999999999')],
    ['a fractional amount', fixtureText('esplora-address-txs.json').replace('"value": 100000000', '"value": 1.5')],
    ['a bad input outpoint', fixtureText('esplora-address-txs.json').replace('"vout": 0,\n        "prevout"', '"vout": -1,\n        "prevout"')],
    ['a confirmed status without a height', JSON.stringify([{ txid: id(1), vout: [], status: { confirmed: true } }])],
  ];
  it.each(hostileBodies)('rejects %s exactly like the full client', async (_n, body) => {
    const lite = mkLite(() => ({ body }));
    const full = mkFull(() => ({ body }));
    const [l, r] = await Promise.all([lite.b.getAddressTransactions(ADDR).then(() => 'ok', (e) => e), full.b.getAddressTransactions(ADDR).then(() => 'ok', (e) => e)]);
    expect(l).not.toBe('ok');
    expect(l.code).toBe('BAD_RESPONSE');
    expect(l.message).toBe(r.message);
  });
  it('returns the same parsed transactions as the full client', async () => {
    const body = fixtureText('esplora-address-txs.json');
    const a = await mkLite(() => ({ body })).b.getAddressTransactions(ADDR, { limit: 2 });
    const b = await mkFull(() => ({ body })).b.getAddressTransactions(ADDR, { limit: 2 });
    expect(a).toEqual(b);
    expect(a.length).toBe(2);
    expect(a[0]!.inputs).toBeDefined();
  });
  it('getTransaction: wrong txid, 404 text, HTML 404 and tip-height garbage behave the same', async () => {
    const t = fixture('esplora-tx-confirmed.json');
    expect(await mkLite(() => ({ status: 404, body: 'Transaction not found' })).b.getTransaction(id(1))).toBeNull();
    await expect(mkLite(() => ({ body: JSON.stringify(t) })).b.getTransaction(id(1))).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    await expect(mkLite(() => ({ status: 404, body: '<html>nginx</html>' })).b.getTransaction(id(1))).rejects.toMatchObject({ code: 'HTTP', status: 404 });
    for (const body of ['', 'abc', '-5', '1e3', '99999999999', '<html>']) {
      await expect(mkLite(() => ({ body })).b.getTipHeight()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    }
    expect(await mkLite(() => ({ body: '5123456\n' })).b.getTipHeight()).toBe(5123456);
  });
  it('keeps the transport protections: timeout, size cap, no credentials, address checked before any request', async () => {
    const hang = mkLite(() => ({ hang: true }), { timeoutMs: 50 });
    await expect(hang.b.getTipHeight()).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(mkLite(() => ({ body: 'x'.repeat(100) }), { maxResponseBytes: 10 }).b.getTipHeight()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const ok = mkLite(() => ({ body: '1' }));
    await ok.b.getTipHeight();
    expect(ok.f.calls[0]!.init.credentials).toBe('omit');
    await expect(ok.b.getAddressTransactions('nope')).rejects.toThrow(TypeError);
    expect(ok.f.calls).toHaveLength(1);
    expect(() => new EsploraLiteBackend({} as any)).toThrow(/baseUrl is required/);
    expect(() => new EsploraLiteBackend('https://u:p@x.example')).toThrow(/credentials/);
  });
  it('paginates like the full client', async () => {
    const page1 = Array.from({ length: 25 }, (_, i) => ({ txid: id(100 + i), vin: [], vout: [], status: { confirmed: true, block_height: 500 - i } }));
    const page2 = [{ txid: id(200), vout: [], status: { confirmed: true, block_height: 400 } }];
    const f = mkLite((p) => ({ body: JSON.stringify(p.includes('/txs/chain/') ? page2 : page1.map(({ vin: _v, ...rest }) => rest)) }));
    const r = await f.b.getAddressTransactions(ADDR, { limit: 100 });
    expect(r).toHaveLength(26);
    expect(f.f.calls.map((c) => c.path)).toEqual([`/address/${ADDR}/txs`, `/address/${ADDR}/txs/chain/${id(124)}`]);
  });
});
