import { describe, expect, it, vi, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { BackendError, EsploraBackend } from '../src/index';
import { ADDR, fixture, fixtureText, id, mockFetch, type Reply } from './helpers';

const BASE = 'https://doge-indexer.example.com/api';
const mk = (handler: (path: string, init: RequestInit) => Reply, extra: object = {}) => {
  const f = mockFetch((c) => handler(c.path, c.init));
  return { f, b: new EsploraBackend({ baseUrl: BASE, fetch: f as any, ...extra }) };
};
const json = (o: unknown): Reply => ({ body: JSON.stringify(o) });
const raw = fixture('raw-tx.json');

afterEach(() => vi.useRealTimers());

describe('construction and the bring-your-own-endpoint rule', () => {
  it('requires a base URL and has no default', () => {
    expect(() => new EsploraBackend({} as any)).toThrow(/baseUrl is required/);
    expect(() => new EsploraBackend(undefined as any)).toThrow(TypeError);
    expect(() => new EsploraBackend('')).toThrow(/not a valid absolute URL/);
  });
  it('rejects non-http(s), credentials, query strings', () => {
    expect(() => new EsploraBackend('ftp://x.example')).toThrow(/http/);
    expect(() => new EsploraBackend('https://user:pw@x.example')).toThrow(/credentials/);
    expect(() => new EsploraBackend('https://x.example/?key=1')).toThrow(/query/);
  });
  it('keeps a path prefix and strips trailing slashes', async () => {
    const { f, b } = mk(() => ({ body: '5' }), { baseUrl: 'https://h.example/api/v1///' });
    await b.getTipHeight();
    expect(f.calls[0]!.url).toBe('https://h.example/api/v1/blocks/tip/height');
  });
  // 0.3.0 (deliberate change): the named free-service clients may name their own service's URL, and
  // only there (0.4.0: also SoChain and Dogechain.com). Every generic client (Esplora, Core, Fallback, watchers) still has no default endpoint.
  it('src contains no hardcoded third-party URL outside the named public-service clients', () => {
    const dir = new URL('../src/', import.meta.url);
    const named: Record<string, RegExp> = {
      'blockcypher.ts': /^https:\/\/api\.blockcypher\.com\/v1\/doge\/main(\/txs\/)?$/,
      'blockchair.ts': /^https:\/\/api\.blockchair\.com\/dogecoin$/,
      'sochain.ts': /^https:\/\/sochain\.com\/api\/v3$/,
      'dogechain.ts': /^https:\/\/dogechain\.com\/api\/v3$/,
    };
    for (const file of readdirSync(dir)) {
      const text = readFileSync(new URL(file, dir), 'utf8');
      for (const m of text.matchAll(/https?:\/\/[^\s'"`)>]+/g)) {
        if (named[file]?.test(m[0])) continue;
        expect(m[0], `${file}: ${m[0]}`).toMatch(/^https?:\/\/(127\.0\.0\.1|localhost|[a-z.-]*example\.com|\$\{|\.\.\.)/);
      }
    }
  });
  it('declares capabilities', () => {
    const { b } = mk(() => ({}));
    expect(Object.values(b.capabilities).every(Boolean)).toBe(true);
  });
  it('sends no credentials/cookies and uses the supplied headers', async () => {
    const { f, b } = mk(() => ({ body: '1' }), { headers: { 'x-api-key': 'k' } });
    await b.getTipHeight();
    const init = f.calls[0]!.init;
    expect(init.credentials).toBe('omit');
    expect((init.headers as any)['x-api-key']).toBe('k');
  });
});

describe('getTipHeight', () => {
  it('parses text/plain height', async () => {
    const { b } = mk(() => ({ body: '5123456\n' }));
    await expect(b.getTipHeight()).resolves.toBe(5123456);
  });
  it.each(['', 'abc', '-1', '1e6', '1.5', '<html>', '99999999999', '{"height":1}'])('rejects %j', async (body) => {
    const { b } = mk(() => ({ body }));
    await expect(b.getTipHeight()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
});

describe('getAddressUtxos', () => {
  it('parses the documented shape into bigint koinu', async () => {
    const { f, b } = mk(() => ({ body: fixtureText('esplora-utxo.json') }));
    const u = await b.getAddressUtxos(ADDR);
    expect(f.calls[0]!.path).toBe(`/api/address/${ADDR}/utxo`);
    expect(u).toEqual([
      { txid: raw.txid, vout: 0, valueKoinu: 250_000_000n, status: { confirmed: true, blockHeight: 5000000, blockHash: 'aa'.repeat(32), blockTime: 1760000000 } },
      { txid: raw.txid2, vout: 0, valueKoinu: 100_000_000n, status: { confirmed: false } },
    ]);
  });
  const good = (over: object) => [{ txid: id('a'), vout: 0, value: 5, status: { confirmed: false }, ...over }];
  it.each<[string, unknown]>([
    ['not an array', { utxos: [] }],
    ['negative value', good({ value: -1 })],
    ['string value', good({ value: '100' })],
    ['fractional value', good({ value: 1.5 })],
    ['exponent value', good({ value: 1e21 })],
    ['value above MAX_MONEY', [{ txid: id('a'), vout: 0, status: { confirmed: false }, value: 10 ** 19 }]],
    ['null value', good({ value: null })],
    ['short txid', good({ txid: 'abcd' })],
    ['non-hex txid', good({ txid: 'z'.repeat(64) })],
    ['negative vout', good({ vout: -1 })],
    ['missing status', good({ status: undefined })],
    ['confirmed without height', good({ status: { confirmed: true } })],
    ['status.confirmed not boolean', good({ status: { confirmed: 1 } })],
    ['huge block height', good({ status: { confirmed: true, block_height: 2 ** 60 } })],
    ['item not object', [1]],
  ])('rejects %s', async (_n, body) => {
    const { b } = mk(() => json(body));
    await expect(b.getAddressUtxos(ADDR)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('is exact above Number.MAX_SAFE_INTEGER instead of rounding (raw JSON text -> BigInt)', async () => {
    const body = `[{"txid":"${id('b')}","vout":1,"value":9007199254740993,"status":{"confirmed":false}}]`;
    const { b } = mk(() => ({ body }));
    expect((await b.getAddressUtxos(ADDR))[0]!.valueKoinu).toBe(9007199254740993n);
  });
  it('rejects values above MAX_MONEY given as raw digits', async () => {
    const body = `[{"txid":"${id('b')}","vout":1,"value":1000000000000000000001,"status":{"confirmed":false}}]`;
    const { b } = mk(() => ({ body }));
    await expect(b.getAddressUtxos(ADDR)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('rejects invalid addresses before any request', async () => {
    const { f, b } = mk(() => ({ body: '[]' }));
    for (const a of ['', 'short', '../../etc/passwd', `${ADDR}/../x`, 'D'.repeat(100), 'l'.repeat(34), 5 as any]) {
      await expect(b.getAddressUtxos(a)).rejects.toBeInstanceOf(TypeError);
    }
    expect(f).not.toHaveBeenCalled();
  });
});

describe('getAddressTransactions and pagination', () => {
  const confirmedTx = (n: number) => ({
    txid: id(n + 1000),
    vout: [{ scriptpubkey: '76a914' + '00'.repeat(20) + '88ac', scriptpubkey_address: ADDR, value: 100 + n }],
    status: { confirmed: true, block_height: 5_000_000 - n, block_hash: id('c'), block_time: 1_760_000_000 - n * 60 },
    fee: 1000,
  });
  const page = (from: number, count: number) => Array.from({ length: count }, (_, i) => confirmedTx(from + i));

  it('parses mempool + confirmed from the documented fixture', async () => {
    const { f, b } = mk(() => ({ body: fixtureText('esplora-address-txs.json') }));
    const txs = await b.getAddressTransactions(ADDR);
    expect(f.calls).toHaveLength(1); // short page: no more requests
    expect(f.calls[0]!.path).toBe(`/api/address/${ADDR}/txs`);
    expect(txs.map((t) => t.status.confirmed)).toEqual([false, true]);
    expect(txs[1]!.outputs).toEqual([
      { index: 0, valueKoinu: 250_000_000n, address: ADDR, scriptPubKeyHex: expect.any(String) },
      { index: 1, valueKoinu: 12_345_678_901n, address: 'D74bC9ArmF6nzyGVzzHeWcHvsGkjphyRNE', scriptPubKeyHex: expect.any(String) },
      { index: 2, valueKoinu: 0n, scriptPubKeyHex: expect.any(String) }, // OP_RETURN: no address
    ]);
    expect(txs[1]!.feeKoinu).toBe(226000n);
  });

  it('follows /txs/chain/:last_seen_txid in pages of 25 until a short page', async () => {
    const { f, b } = mk((path) => {
      if (path.endsWith('/txs')) return json(page(0, 25));
      if (path.endsWith(`/txs/chain/${id(1024)}`)) return json(page(25, 25));
      if (path.endsWith(`/txs/chain/${id(1049)}`)) return json(page(50, 3));
      return { status: 404, body: 'nope' };
    });
    const txs = await b.getAddressTransactions(ADDR, { limit: 1000 });
    expect(txs).toHaveLength(53);
    expect(f.calls.map((c) => c.path.replace(`/api/address/${ADDR}`, ''))).toEqual(['/txs', `/txs/chain/${id(1024)}`, `/txs/chain/${id(1049)}`]);
  });

  it('respects the limit and does not over-fetch', async () => {
    const { f, b } = mk(() => json(page(0, 25)));
    const txs = await b.getAddressTransactions(ADDR, { limit: 10 });
    expect(txs).toHaveLength(10);
    expect(f.calls).toHaveLength(1);
  });

  it('stops on a server that repeats the same page forever', async () => {
    const { f, b } = mk(() => json(page(0, 25)));
    const txs = await b.getAddressTransactions(ADDR, { limit: 1000 });
    expect(txs).toHaveLength(25);
    expect(f.calls.length).toBeLessThanOrEqual(2);
  });

  it('bounds the number of pages for a server that never ends', async () => {
    let n = 0;
    const { f, b } = mk(() => json(page(25 * n++, 25)));
    const txs = await b.getAddressTransactions(ADDR, { limit: 60 });
    expect(txs.length).toBe(60);
    expect(f.calls.length).toBeLessThanOrEqual(5);
  });

  it('uses mempool transactions first and does not count them as a page cursor', async () => {
    const mem = { txid: id('e'), vout: [{ scriptpubkey: '6a', value: 1 }], status: { confirmed: false } };
    const { f, b } = mk((path) => (path.endsWith('/txs') ? json([mem, ...page(0, 25)]) : json([])));
    const txs = await b.getAddressTransactions(ADDR, { limit: 100 });
    expect(txs[0]!.status.confirmed).toBe(false);
    expect(f.calls[1]!.path.endsWith(`/txs/chain/${id(1024)}`)).toBe(true);
    expect(txs).toHaveLength(26);
  });

  it('honours a custom chainPageSize', async () => {
    const { f, b } = mk((path) => (path.endsWith('/txs') ? json(page(0, 10)) : json(page(10, 2))), { chainPageSize: 10 });
    expect(await b.getAddressTransactions(ADDR, { limit: 100 })).toHaveLength(12);
    expect(f.calls).toHaveLength(2);
  });

  it('rejects an unconfirmed tx on a chain page and de-duplicates', async () => {
    const mem = { txid: id('e'), vout: [{ scriptpubkey: '6a', value: 1 }], status: { confirmed: false } };
    const { b } = mk((path) => (path.endsWith('/txs') ? json(page(0, 25)) : json([mem])));
    await expect(b.getAddressTransactions(ADDR, { limit: 100 })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const dup = mk(() => json([confirmedTx(1), confirmedTx(1)]));
    expect(await dup.b.getAddressTransactions(ADDR)).toHaveLength(1);
  });

  it('validates limit', async () => {
    const { b } = mk(() => json([]));
    for (const limit of [0, -1, 1.5, 1001]) await expect(b.getAddressTransactions(ADDR, { limit })).rejects.toBeInstanceOf(RangeError);
  });

  it('rejects hostile transaction lists', async () => {
    const bads: unknown[] = [
      {},
      [{ txid: id('a'), vout: 'x', status: { confirmed: false } }],
      [{ txid: id('a'), vout: [{ value: -5 }], status: { confirmed: false } }],
      [{ txid: id('a'), vout: [{ value: 5, scriptpubkey_address: 7 }], status: { confirmed: false } }],
      [{ txid: id('a'), vout: [{ value: 5, scriptpubkey: 'xyz' }], status: { confirmed: false } }],
      [{ txid: id('a'), vout: [{ value: 5 }], status: { confirmed: false }, fee: -1 }],
      [{ txid: 'nothex', vout: [], status: { confirmed: false } }],
    ];
    for (const body of bads) {
      const { b } = mk(() => json(body));
      await expect(b.getAddressTransactions(ADDR)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    }
  });
});

describe('getTransaction', () => {
  it('parses the confirmed fixture and checks the txid', async () => {
    const { f, b } = mk(() => ({ body: fixtureText('esplora-tx-confirmed.json') }));
    const tx = await b.getTransaction(raw.txid.toUpperCase());
    expect(f.calls[0]!.path).toBe(`/api/tx/${raw.txid}`);
    expect(tx).toMatchObject({ txid: raw.txid, status: { confirmed: true, blockHeight: 5000000 }, feeKoinu: 226000n });
    expect(tx!.outputs.map((o) => o.valueKoinu)).toEqual([250_000_000n, 12_345_678_901n, 0n]);
  });
  it('parses the unconfirmed fixture', async () => {
    const { b } = mk(() => ({ body: fixtureText('esplora-tx-unconfirmed.json') }));
    expect((await b.getTransaction(raw.txid2))!.status).toEqual({ confirmed: false });
  });
  it('returns null for 404 "Transaction not found" but not for other 404s', async () => {
    const nf = mk(() => ({ status: 404, body: 'Transaction not found' }));
    expect(await nf.b.getTransaction(raw.txid)).toBeNull();
    const html = mk(() => ({ status: 404, body: '<html><h1>404 Not Found</h1></html>' }));
    await expect(html.b.getTransaction(raw.txid)).rejects.toMatchObject({ code: 'HTTP', status: 404 });
  });
  it('rejects a different txid than requested', async () => {
    const { b } = mk(() => ({ body: fixtureText('esplora-tx-confirmed.json') }));
    await expect(b.getTransaction(raw.txid2)).rejects.toMatchObject({ code: 'BAD_RESPONSE', message: expect.stringMatching(/different transaction/) });
  });
  it('maps HTTP errors, HTML pages and truncated JSON', async () => {
    await expect(mk(() => ({ status: 503, body: 'overloaded' })).b.getTransaction(raw.txid)).rejects.toMatchObject({ code: 'HTTP', status: 503 });
    await expect(mk(() => ({ status: 200, body: '<!doctype html><title>Cloudflare</title>' })).b.getTransaction(raw.txid)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const text = fixtureText('esplora-tx-confirmed.json');
    await expect(mk(() => ({ body: text.slice(0, text.length / 2) })).b.getTransaction(raw.txid)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('rejects malformed txids before requesting', async () => {
    const { f, b } = mk(() => ({}));
    for (const t of ['', 'abc', 'g'.repeat(64), `${raw.txid}/../x`, null as any]) await expect(b.getTransaction(t)).rejects.toBeInstanceOf(TypeError);
    expect(f).not.toHaveBeenCalled();
  });
  it('rejects a confirmed status without block_height and bad block_hash', async () => {
    const t = fixture('esplora-tx-confirmed.json');
    delete t.status.block_height;
    await expect(mk(() => json(t)).b.getTransaction(raw.txid)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const u = fixture('esplora-tx-confirmed.json');
    u.status.block_hash = 'xyz';
    await expect(mk(() => json(u)).b.getTransaction(raw.txid)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
});

describe('getRawTransaction', () => {
  it('returns hex that hashes to the txid', async () => {
    const { f, b } = mk(() => ({ body: raw.hex + '\n' }));
    expect(await b.getRawTransaction(raw.txid)).toBe(raw.hex);
    expect(f.calls[0]!.path).toBe(`/api/tx/${raw.txid}/hex`);
  });
  it('rejects hex that does not hash to the requested txid (wrong txid returned)', async () => {
    const { b } = mk(() => ({ body: raw.hex2 }));
    await expect(b.getRawTransaction(raw.txid)).rejects.toMatchObject({ code: 'BAD_RESPONSE', message: expect.stringMatching(/hash/) });
  });
  it.each(['', 'zz', 'abc', '<html>', raw.hex.slice(0, -2) + '0g'])('rejects non-hex %j', async (body) => {
    const { b } = mk(() => ({ body }));
    await expect(b.getRawTransaction(raw.txid)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('404 -> null', async () => {
    const { b } = mk(() => ({ status: 404, body: 'Transaction not found' }));
    expect(await b.getRawTransaction(raw.txid)).toBeNull();
  });
});

describe('broadcastTransaction', () => {
  it('POSTs the hex as text/plain and returns the verified txid', async () => {
    const { f, b } = mk(() => ({ body: raw.txid }));
    expect(await b.broadcastTransaction(raw.hex)).toBe(raw.txid);
    expect(f.calls[0]!.init.method).toBe('POST');
    expect(f.calls[0]!.init.body).toBe(raw.hex);
    expect((f.calls[0]!.init.headers as any)['content-type']).toBe('text/plain');
    expect(f.calls[0]!.path).toBe('/api/tx');
  });
  it('HTTP 400 -> REJECTED with the node message', async () => {
    const { b } = mk(() => ({ status: 400, body: 'sendrawtransaction RPC error: {"code":-26,"message":"64: dust"}' }));
    await expect(b.broadcastTransaction(raw.hex)).rejects.toMatchObject({ code: 'REJECTED', status: 400, message: expect.stringContaining('dust') });
  });
  it('rejects a txid that does not match what was sent', async () => {
    const { b } = mk(() => ({ body: raw.txid2 }));
    await expect(b.broadcastTransaction(raw.hex)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('rejects non-txid responses and maps 5xx to HTTP', async () => {
    await expect(mk(() => ({ body: '<html>' })).b.broadcastTransaction(raw.hex)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    await expect(mk(() => ({ status: 502, body: 'bad gateway' })).b.broadcastTransaction(raw.hex)).rejects.toMatchObject({ code: 'HTTP', status: 502 });
  });
  it('rejects bad input without sending', async () => {
    const { f, b } = mk(() => ({}));
    for (const h of ['', 'xyz', 'abc', 5 as any]) await expect(b.broadcastTransaction(h)).rejects.toBeInstanceOf(TypeError);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('getFeeEstimates', () => {
  it('converts sat/vB floats to koinu per kB without float error', async () => {
    const { b } = mk(() => ({ body: fixtureText('esplora-fee-estimates.json') }));
    const e = await b.getFeeEstimates();
    expect(e.koinuPerKb).toEqual({ 1: 1_000_000n, 2: 1_000_000n, 6: 1_000_000n, 25: 1_000_000n, 144: 100_500n, 504: 1n });
  });
  it('accepts exponent notation and rejects negatives / bad keys / non-numbers', async () => {
    expect((await mk(() => ({ body: '{"3":1e3}' })).b.getFeeEstimates()).koinuPerKb[3]).toBe(1_000_000n);
    for (const body of ['{"3":-1}', '{"x":1}', '{"3":"5"}', '[1]', '{"3":null}']) {
      await expect(mk(() => ({ body })).b.getFeeEstimates()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    }
  });
});

describe('transport failures', () => {
  it('NETWORK when fetch rejects (and no URL leaks into the message)', async () => {
    const { b } = mk(() => ({ fail: true }));
    const e = await b.getTipHeight().catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.code).toBe('NETWORK');
    expect(e.message).not.toContain('doge-indexer');
  });
  it('TIMEOUT via AbortController when the server hangs', async () => {
    vi.useFakeTimers();
    const { f, b } = mk(() => ({ hang: true }), { timeoutMs: 5000 });
    const p = expect(b.getTipHeight()).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(4999);
    expect(f.calls[0]!.init.signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    await p;
    expect(f.calls[0]!.init.signal!.aborted).toBe(true);
  });
  it('TIMEOUT even if the fetch implementation ignores the signal', async () => {
    vi.useFakeTimers();
    const { b } = mk(() => ({ hang: true, ignoreSignal: true }), { timeoutMs: 1000 });
    const p = expect(b.getTipHeight()).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(1001);
    await p;
  });
  it('timeout covers a body that never finishes', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, headers: new Headers(), text: () => new Promise<string>(() => undefined) }) as unknown as Response);
    const b = new EsploraBackend({ baseUrl: BASE, fetch: fetchImpl as any, timeoutMs: 1000 });
    const p = expect(b.getTipHeight()).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(1001);
    await p;
  });
  it('caller signal aborts the request', async () => {
    const { b } = mk(() => ({ hang: true }));
    const ac = new AbortController();
    const p = expect(b.getTipHeight({ signal: ac.signal })).rejects.toMatchObject({ code: 'NETWORK', message: expect.stringMatching(/aborted/) });
    ac.abort();
    await p;
    await expect(b.getTipHeight({ signal: ac.signal })).rejects.toMatchObject({ code: 'NETWORK' });
  });
  it('HTTP error includes status and a sanitized excerpt, never HTML dumps', async () => {
    const { b } = mk(() => ({ status: 500, body: 'oops\u0000\u0007 ' + 'x'.repeat(5000) }));
    const e = await b.getTipHeight().catch((x) => x);
    expect(e).toMatchObject({ code: 'HTTP', status: 500 });
    expect(e.message.length).toBeLessThan(300);
    expect(e.message).not.toMatch(/\u0000/);
  });
  it('rejects oversized responses (declared and actual)', async () => {
    const a = mk(() => ({ body: '1', headers: { 'content-length': '999999999' } }), { maxResponseBytes: 1000 });
    await expect(a.b.getTipHeight()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const c = mk(() => ({ body: '9'.repeat(2000) }), { maxResponseBytes: 1000 });
    await expect(c.b.getTipHeight()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('validates timeoutMs', () => {
    expect(() => new EsploraBackend({ baseUrl: BASE, timeoutMs: 0 })).toThrow(RangeError);
    expect(() => new EsploraBackend({ baseUrl: BASE, chainPageSize: 0 })).toThrow(RangeError);
  });
});
