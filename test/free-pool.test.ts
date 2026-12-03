import { describe, expect, it } from 'vitest';
import { BlockCypherBackend } from '../src/blockcypher.js';
import { BLOCKCHAIR_FREE_LIMITS, BLOCKCYPHER_FREE_LIMITS, DOGECHAIN_FREE_LIMITS, SOCHAIN_FREE_LIMITS, type BudgetWindow } from '../src/budget.js';
import { DogechainBackend } from '../src/dogechain.js';
import { BackendError } from '../src/errors.js';
import { assertNetwork } from '../src/networks.js';
import { PublicServiceBackend, type PublicServiceOptions } from '../src/public-service.js';
import { txidOfRawHex } from '../src/sha256.js';
import { encodeRawTx, SoChainBackend } from '../src/sochain.js';
import { decodeRawTx } from '../src/rawtx.js';
import { fixture, fixtureText, mockFetch, type Call, type Reply } from './helpers.js';

/*
 * 0.4.0: SoChain and Dogechain.com clients and the PublicServiceBackend pool. The fixtures in
 * fixtures/free/ are the responses captured from the real services on 2026-12-03, byte for byte (bodies
 * *.json, headers *.h). Where a test needs an answer that was not captured (a balance for the busy address,
 * a BlockCypher tip at the same block), it is made in the captured shape and says so. No test touches the network.
 */

const DJ = 'DJKZYfqwvE3dsZiYUpXU1KSy49mNhbPSPL';
const DH = 'DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L';
const TN = 'nawiiYr7RC9UTbnJQz9riZn9pHocNJvAWB';
const TX = '85939f3ec3636bf3c6543f93d742bdc8e730dbbe56b53f8b9c4b29553c365c29';
const TIP = { height: 6483433, hash: '7a2834c358f118e14f556a324fdb4988e0bc1b9726c3e69f611d6f36daad7639' };
const BC_TXID = '117ba721ae74124b44f5ee071c60027b899e5e815638a3165b6049a6d4d5f9a0';

const free = (name: string): string => fixtureText(`free/${name}`);
/** Headers of a captured answer (fixtures/free/*.h): status line, then "name: value" lines. */
function headersOf(name: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of free(name).split(/\r?\n/).slice(1)) {
    const k = line.indexOf(':');
    if (k > 0) out[line.slice(0, k).trim().toLowerCase()] = line.slice(k + 1).trim();
  }
  return out;
}
const SO_HEADERS = (() => {
  const h = headersOf('so-balance.h');
  return { 'x-ratelimit-limit': h['x-ratelimit-limit'] as string, 'x-ratelimit-remaining': h['x-ratelimit-remaining'] as string, 'x-ratelimit-reset': h['x-ratelimit-reset'] as string };
})();
const so = (body: string, status = 200): Reply => ({ status, body, headers: SO_HEADERS });
/** Made in the captured balance shape: the busy address's unspent outputs add up to 293.1 DOGE. */
const balanceBody = (confirmed: string, unconfirmed = '0.00000000') => JSON.stringify({ status: 'success', data: { confirmed, unconfirmed } });
/** BlockCypher's root in its captured shape, at the block SoChain and Blockchair reported on 2026-12-03. */
const bcRootAtTip = () => fixtureText('bc-root.json').replace('"height":6476547', `"height":${TIP.height}`).replace(/"hash":"[0-9a-f]{64}"/, `"hash":"${TIP.hash}"`);

type Route = (c: Call, u: URL) => Reply | undefined;

/** Answers the four services from the captured fixtures. `over` may answer first. */
function freeFetch(over?: Route) {
  return mockFetch((c) => {
    const u = new URL(c.url);
    const o = over?.(c, u);
    if (o) return o;
    const p = u.pathname;
    if (u.host === 'sochain.com') {
      const s = p.replace('/api/v3', '');
      if (s === '/network_info/DOGE') return so(free('so-net.json'));
      if (s === '/network_info/DOGETEST') return so(free('so-testnet.json'));
      if (s === `/balance/DOGE/${DJ}`) return so(free('so-balance.json'));
      if (s === `/balance/DOGE/${DH}`) return so(balanceBody('293.10000000'));
      if (s === `/balance/DOGETEST/${TN}`) return so(balanceBody('471.00002100'));
      if (s === `/address_summary/DOGE/${DJ}`) return so(free('so-summary.json'));
      if (s === `/unspent_outputs/DOGE/${DJ}/1`) return so(free('so-unspent.json'));
      if (s === `/unspent_outputs/DOGE/${DH}/1`) return so(free('so-busy-unspent.json'));
      if (s === `/unspent_outputs/DOGE/${DH}/2`) return so(free('so-unspent-p2.json'));
      if (s === `/unspent_outputs/DOGETEST/${TN}/1`) return so(free('so-test-unspent.json'));
      if (s === `/transactions/DOGE/${DJ}/1`) return so(free('so-txs.json'));
      if (s === `/transaction/DOGE/${TX}`) return so(free('so-tx.json'));
      if (s.startsWith('/transaction/')) return so(free('so-notx.json'), 404);
      return so(free('so-badaddr.json'), 404);
    }
    if (u.host === 'dogechain.com') {
      const s = p.replace('/api/v3', '');
      if (s === '/network') return { body: free('dc-network.json') };
      if (s === '/fees') return { body: free('dc-fees.json') };
      if (s === `/address/${DJ}` && u.searchParams.get('page') === '1') return { body: free('dc-address.json') };
      if (s === `/tx/${TX}`) return { body: free('dc-tx.json') };
      if (s.startsWith('/tx/')) return { status: 404, body: free('dc-notx.json') };
      return { status: 400, body: free('dc-badaddr.json') };
    }
    if (u.host === 'api.blockchair.com') {
      if (p === '/dogecoin/stats') return { body: free('bch-stats.json') };
      return { status: 404, body: '{"data":[],"context":{"code":404}}' };
    }
    if (u.host === 'api.blockcypher.com') {
      const s = p.replace('/v1/doge/main', '') || '/';
      if (s === '/') return { body: bcRootAtTip() };
      if (s === `/addrs/${DH}` && u.searchParams.get('unspentOnly') === 'true') return { body: fixtureText(u.searchParams.has('before') ? 'bc-utxos-page2.json' : 'bc-utxos-page1.json') };
      if (s === `/addrs/${DH}/full`) return { body: fixtureText('bc-full.json') };
      if (s === `/addrs/${DH}/balance`) return { body: fixtureText('bc-balance.json') };
      if (s === `/txs/${BC_TXID}`) return { body: fixtureText('bc-tx.json') };
      if (s === '/txs/push') return { status: 400, body: free('bc-push-bad.json') };
      return { status: 404, body: '{"error":"no fixture"}' };
    }
    throw new Error(`unexpected host ${u.host}`);
  });
}

const hosts = (f: ReturnType<typeof mockFetch>) => f.calls.map((c) => new URL(c.url).host);

function clock(start = 1_796_318_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

/** With a frozen test clock the per-second windows would never free up: they are widened (the others stay). */
const roomy = (w: readonly BudgetWindow[]): BudgetWindow[] => w.map((x) => (x.label === 'second' ? { ...x, max: 1000 } : x));

function pool(f: ReturnType<typeof mockFetch>, extra: Partial<PublicServiceOptions> = {}, now?: () => number) {
  const n = (limits: readonly BudgetWindow[]) => (now ? { now, limits: roomy(limits) } : {});
  return new PublicServiceBackend({
    sochain: { fetch: f as never, ...n(SOCHAIN_FREE_LIMITS) },
    dogechain: { fetch: f as never, ...n(DOGECHAIN_FREE_LIMITS) },
    blockcypher: { fetch: f as never, ...n(BLOCKCYPHER_FREE_LIMITS) },
    blockchair: { fetch: f as never, ...n(BLOCKCHAIR_FREE_LIMITS) },
    ...(now ? { now } : {}),
    ...extra,
  });
}

describe('SoChainBackend (captured shapes)', () => {
  const make = (f: ReturnType<typeof mockFetch>, network: 'mainnet' | 'testnet' = 'mainnet') => new SoChainBackend({ fetch: f as never, network });

  it('tip, network and the rate-limit headers it exposes', async () => {
    const f = freeFetch();
    const s = make(f);
    expect(await s.getTip()).toEqual(TIP);
    expect(await s.getNetwork()).toBe('mainnet');
    expect(s.serverLimit).toMatchObject({ limit: 2500, remaining: 2493 });
    expect(f.calls).toHaveLength(1); // the tip is reused
    expect(await make(freeFetch(), 'testnet').getTipHeight()).toBe(68132934);
    expect(f.calls[0]!.url).toBe('https://sochain.com/api/v3/network_info/DOGE');
  });

  it('balance and address summary (confirmed totals only)', async () => {
    const s = make(freeFetch());
    expect(await s.getBalance(DJ)).toEqual({ address: DJ, confirmedKoinu: 100_000_000n, unconfirmedKoinu: 0n });
    expect(await s.getAddressBalance(DJ)).toEqual({ address: DJ, confirmedKoinu: 100_000_000n, unconfirmedKoinu: 0n, finalKoinu: 100_000_000n, totalReceivedKoinu: 100_000_000n, totalSentKoinu: 0n, txCount: 1, unconfirmedTxCount: 0 });
  });

  it('unspent outputs: script, address and tx_hex checked; the raw previous transaction is kept (no request)', async () => {
    const f = freeFetch();
    const s = make(f);
    const u = await s.getAddressUtxos(DJ);
    expect(u).toEqual([{ txid: TX, vout: 0, valueKoinu: 100_000_000n, status: { confirmed: true, blockHeight: 6482432 } }]);
    const n = f.calls.length;
    const hex = await s.getRawTransaction(TX);
    expect(txidOfRawHex(hex as string)).toBe(TX);
    expect(f.calls.length).toBe(n);
  });

  it('pages of ten until a shorter page; the values must add up to the balance', async () => {
    const f = freeFetch();
    const u = await make(f).getAddressUtxos(DH);
    expect(u).toHaveLength(10);
    expect(u.reduce((a, x) => a + x.valueKoinu, 0n)).toBe(29_310_000_000n);
    expect(f.calls.map((c) => new URL(c.url).pathname.replace('/api/v3', ''))).toEqual([`/unspent_outputs/DOGE/${DH}/1`, `/unspent_outputs/DOGE/${DH}/2`, `/balance/DOGE/${DH}`]);
    const hidden = freeFetch((_c, url) => (url.pathname.endsWith(`/balance/DOGE/${DH}`) ? so(balanceBody('294.10000000')) : undefined));
    await expect(make(hidden).getAddressUtxos(DH)).rejects.toThrow(/do not add up/);
  });

  it('a tampered tx_hex (one byte changed) is refused: it no longer hashes to the txid', async () => {
    const body = free('so-unspent.json');
    const tampered = body.replace(/("tx_hex":\s*"[0-9a-f]{100})([0-9a-f])/, (_m, a: string, b: string) => a + (b === '0' ? '1' : '0'));
    expect(tampered).not.toBe(body);
    const f = freeFetch((_c, url) => (url.pathname.endsWith(`/unspent_outputs/DOGE/${DJ}/1`) ? so(tampered) : undefined));
    const s = make(f);
    await expect(s.getAddressUtxos(DJ)).rejects.toMatchObject({ code: 'BAD_RESPONSE', message: expect.stringMatching(/does not hash/) });
    expect(s.cachedRawTransaction(TX)).toBeUndefined();
  });

  it('an output whose script, address or value is not what its own transaction says is refused', async () => {
    const body = free('so-unspent.json');
    for (const bad of [body.replace(/("value":\s*)"1\.00000000"/, '$1"2.00000000"'), body.replace(/("address":\s*)"DJKZ/, '$1"DJKA'), body.replace(/("script":\s*)"76a914909456/, '$1"76a914909457')]) {
      expect(bad).not.toBe(body);
      const f = freeFetch((_c, url) => (url.pathname.endsWith(`/unspent_outputs/DOGE/${DJ}/1`) ? so(bad) : undefined));
      await expect(make(f).getAddressUtxos(DJ)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    }
  });

  it('testnet: DOGETEST, testnet addresses only', async () => {
    const f = freeFetch();
    const s = make(f, 'testnet');
    const u = await s.getAddressUtxos(TN);
    expect(u).toHaveLength(6);
    expect(f.calls.every((c) => c.url.includes('/DOGETEST/'))).toBe(true);
    await expect(s.getAddressUtxos(DJ)).rejects.toThrow(TypeError);
    await expect(make(f).getAddressUtxos(TN)).rejects.toThrow(TypeError);
  });

  it('a transaction is rebuilt from its JSON and must hash to its txid', async () => {
    const f = freeFetch();
    const s = make(f);
    const tx = (await s.getTransaction(TX))!;
    expect(tx.status).toEqual({ confirmed: true, blockHeight: 6482432, blockHash: '3e9be956e52ff2738fe382eb2b4d41f259bf1c646f693b926988c7de3b9c4fb4', blockTime: 1796253797 });
    expect(tx.outputs.map((o) => [o.index, o.valueKoinu, o.address])).toEqual([[0, 100_000_000n, DJ], [1, 7_458_859_619_711n, 'DSYcKRbeoSJwJLvXS7YsA72s49gbYqEc7E']]);
    expect(tx.outputs[0]!.scriptPubKeyHex).toBe('76a914909456d60328566c0edd02042fbac0f3f59ec8a988ac');
    expect(tx.inputs).toEqual([{ txid: 'b530cd352fb7921ba1f1e4f41295da6b49d12f63439cdd8ecc630cb724113586', vout: 2, coinbase: false, sequence: 4294967295, prevout: { valueKoinu: 7_458_971_088_865n, address: 'DSYcKRbeoSJwJLvXS7YsA72s49gbYqEc7E' } }]);
    expect(tx.feeKoinu).toBe(11_469_154n);
    const n = f.calls.length;
    const hex = (await s.getRawTransaction(TX))!;
    expect(f.calls.length).toBe(n);
    expect(encodeRawTx(decodeRawTx(hex))).toBe(hex);
    for (const lie of [free('so-tx.json').replace('"value": "1.00000000"', '"value": "1.10000000"').replace('"value":"1.00000000"', '"value":"1.10000000"'), free('so-tx.json').replace('"sequence":4294967295', '"sequence":4294967294').replace('"sequence": 4294967295', '"sequence": 4294967294')]) {
      expect(lie).not.toBe(free('so-tx.json'));
      const g = freeFetch((_c, url) => (url.pathname.endsWith(`/transaction/DOGE/${TX}`) ? so(lie) : undefined));
      await expect(make(g).getTransaction(TX)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    }
    expect(await s.getTransaction('ab'.repeat(32))).toBeNull();
  });

  it('history: the listing, then each transaction once (kept while confirmed in the same block)', async () => {
    const f = freeFetch();
    const s = make(f);
    const h = await s.getAddressTransactions(DJ);
    expect(h.map((t) => t.txid)).toEqual([TX]);
    expect(f.calls).toHaveLength(2);
    await s.getAddressTransactions(DJ);
    // The listing is cached briefly; the transaction is not read again either way.
    expect(f.calls.filter((c) => c.url.includes('/transaction/'))).toHaveLength(1);
    // A listed transaction that neither pays nor spends from the address is refused.
    const g = freeFetch((_c, url) => (url.pathname.endsWith(`/transactions/DOGE/${DH}/1`) ? so(free('so-txs.json')) : undefined));
    await expect(make(g).getAddressTransactions(DH)).rejects.toThrow(/neither pays nor spends/);
  });

  it('429 with Retry-After: RATE_LIMITED, and nothing is sent until then; remaining 0 pauses until the reset', async () => {
    const c = clock();
    let n = 0;
    const f = freeFetch(() => (n++ === 0 ? { status: 429, body: '{"status":"fail","data":{"error_message":"Too many requests"}}', headers: { 'retry-after': '120' } } : undefined));
    const s = new SoChainBackend({ fetch: f as never, now: c.now });
    const e = (await s.getTip().catch((x: unknown) => x)) as BackendError;
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.retryAt).toBe(c.now() + 120_000);
    await expect(s.getTip()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(f.calls).toHaveLength(1);
    c.advance(121_000);
    expect((await s.getTip()).height).toBe(TIP.height);
    const z = freeFetch(() => ({ body: free('so-net.json'), headers: { ...SO_HEADERS, 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '3600' } }));
    const t = new SoChainBackend({ fetch: z as never, now: c.now });
    await t.getTip();
    expect(t.budgetStatus().pausedUntil).toBe(c.now() + 3_600_000);
  });

  it('no broadcast and no fee estimate (UNSUPPORTED); the keyed-account answer is an HTTP error', async () => {
    const s = make(freeFetch());
    await expect(s.broadcastTransaction()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(s.getFeeEstimates()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    const k = make(freeFetch(() => ({ status: 401, body: free('so-account.json') })));
    await expect(k.getTip()).rejects.toMatchObject({ code: 'HTTP', status: 401, message: expect.stringMatching(/API key/) });
  });
});

describe('DogechainBackend (captured shapes)', () => {
  const make = (f: ReturnType<typeof mockFetch>) => new DogechainBackend({ fetch: f as never });

  it('tip, balance, history and a transaction (outputs are the service\'s claim, without scripts)', async () => {
    const f = freeFetch();
    const d = make(f);
    expect(await d.getTip()).toEqual(TIP);
    expect(await d.getNetwork()).toBe('mainnet');
    expect((await d.getAddressBalance(DJ)).confirmedKoinu).toBe(100_000_000n);
    const h = await d.getAddressTransactions(DJ);
    expect(h).toHaveLength(1);
    expect(h[0]!.status).toEqual({ confirmed: true, blockHeight: 6482432, blockHash: '3e9be956e52ff2738fe382eb2b4d41f259bf1c646f693b926988c7de3b9c4fb4', blockTime: 1796253797 });
    expect(h[0]!.outputs).toEqual([{ index: 0, valueKoinu: 100_000_000n, address: DJ }, { index: 1, valueKoinu: 7_458_859_619_711n, address: 'DSYcKRbeoSJwJLvXS7YsA72s49gbYqEc7E' }]);
    expect(h[0]!.outputs.some((o) => o.scriptPubKeyHex !== undefined)).toBe(false);
    expect(h[0]!.inputs?.[0]).toMatchObject({ txid: 'b530cd352fb7921ba1f1e4f41295da6b49d12f63439cdd8ecc630cb724113586', vout: 2, coinbase: false });
    expect(await d.getTransaction('cd'.repeat(32))).toBeNull();
  });

  it('pages of ten, stopping at the reported total', async () => {
    const f = freeFetch((_c, url) => (url.pathname.endsWith(`/address/${DH}`) ? { body: free(url.searchParams.get('page') === '1' ? 'dc-busy.json' : 'dc-busy2.json') } : url.pathname.includes('/tx/') ? { status: 503, body: '{"status":"fail","data":{"error_message":"busy"}}' } : undefined));
    // The listing pages are read; the first transaction detail failing fails the call (nothing partial).
    await expect(make(f).getAddressTransactions(DH, { limit: 15 })).rejects.toMatchObject({ code: 'HTTP', status: 503 });
    expect(f.calls.filter((c) => c.url.includes('/address/')).map((c) => new URL(c.url).searchParams.get('page'))).toEqual(['1', '2']);
  });

  it('fee estimate from /fees; unspent outputs, raw transactions and sending are not offered', async () => {
    const d = make(freeFetch());
    expect(await d.getFeeEstimates()).toEqual({ koinuPerKb: { 3: 50_000_000n }, source: 'server' });
    await expect(d.getAddressUtxos()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(d.getRawTransaction()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(d.broadcastTransaction()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});

describe('PublicServiceBackend as a pool', () => {
  it('order: unspent outputs and raw data from SoChain; nothing from BlockCypher while SoChain answers', async () => {
    const f = freeFetch();
    const p = pool(f);
    expect(await p.getAddressUtxos(DJ)).toHaveLength(1);
    expect(await p.getRawTransaction(TX)).toBe((await new SoChainBackend({ fetch: freeFetch() as never }).getRawTransaction(TX)));
    expect(await p.getAddressTransactions(DJ)).toHaveLength(1);
    expect(new Set(hosts(f))).toEqual(new Set(['sochain.com']));
    expect(p.status().lastRead).toBe('SoChain');
  });

  it('falls through when SoChain is paused (429), and does not ask it again until Retry-After', async () => {
    const c = clock();
    const f = freeFetch((_c, url) => (url.host === 'sochain.com' ? { status: 429, body: '{"status":"fail","data":{"error_message":"limit"}}', headers: { 'retry-after': '600' } } : undefined));
    const p = pool(f, {}, c.now);
    expect((await p.getAddressUtxos(DH)).length).toBeGreaterThan(0);
    expect(hosts(f)).toEqual(['sochain.com', 'api.blockcypher.com', 'api.blockcypher.com']);
    expect(p.status().services.find((s) => s.id === 'sochain')).toMatchObject({ state: 'paused', retryAt: c.now() + 600_000 });
    f.calls.length = 0;
    // (No history fixture exists for this address at Dogechain or BlockCypher: only the order is checked.)
    await p.getAddressTransactions(DH).catch(() => undefined);
    expect(hosts(f)).not.toContain('sochain.com');
    expect(hosts(f)[0]).toBe('dogechain.com'); // history: SoChain, then Dogechain, then BlockCypher
    expect(hosts(f)).toContain('api.blockcypher.com');
  });

  it('a failing service is skipped for 60 s, then 120 s; it is asked again after that', async () => {
    const c = clock();
    let soDown = true;
    const f = freeFetch((_c, url) => (url.host === 'sochain.com' && soDown ? { status: 503, body: 'down' } : undefined));
    const p = pool(f, {}, c.now);
    await p.getTransaction(TX);
    expect(hosts(f)).toEqual(['sochain.com', 'dogechain.com']);
    expect(p.status().services.find((s) => s.id === 'sochain')).toMatchObject({ state: 'down', retryAt: c.now() + 60_000 });
    f.calls.length = 0;
    c.advance(30_000);
    await p.getTransaction(TX);
    expect(hosts(f)).not.toContain('sochain.com');
    c.advance(31_000);
    f.calls.length = 0;
    await p.getTransaction('ab'.repeat(32));
    expect(hosts(f)[0]).toBe('sochain.com');
    expect(p.status().services.find((s) => s.id === 'sochain')!.retryAt).toBe(c.now() + 120_000);
    soDown = false;
    c.advance(121_000);
    expect((await p.getTransaction(TX))?.txid).toBe(TX);
    expect(p.status().services.find((s) => s.id === 'sochain')!.state).toBe('ok');
  });

  it('"not found" from one healthy service is the answer (no second service is asked)', async () => {
    const f = freeFetch();
    const p = pool(f);
    expect(await p.getTransaction('ab'.repeat(32))).toBeNull();
    expect(hosts(f)).toEqual(['sochain.com']);
  });

  it('unsupported calls skip a service: unspent outputs never go to Dogechain', async () => {
    const f = freeFetch((_c, url) => (url.host === 'sochain.com' ? { fail: true } : url.host === 'api.blockcypher.com' ? { status: 500, body: 'x' } : undefined));
    const p = pool(f);
    await expect(p.getAddressUtxos(DH)).rejects.toMatchObject({ service: 'all' });
    expect(hosts(f)).not.toContain('dogechain.com');
  });

  it('BlockCypher refusing without CORS headers reads as "not answering", RATE_LIMITED and paused, never as a connection problem', async () => {
    const c = clock();
    const f = freeFetch((_c, url) => (url.host === 'api.blockcypher.com' ? { fail: true } : undefined));
    const p = new PublicServiceBackend({ blockcypher: { fetch: f as never, now: c.now, limits: roomy(BLOCKCYPHER_FREE_LIMITS) }, blockchair: { fetch: f as never, now: c.now }, now: c.now });
    const e = (await p.getAddressUtxos(DH).catch((x: unknown) => x)) as BackendError;
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.message).toMatch(/BlockCypher is not answering from this connection/);
    expect(e.message).not.toMatch(/CORS/);
    expect(e.service).toBe('BlockCypher');
    expect(e.retryAt).toBe(c.now() + 60_000);
    const st = p.status();
    expect(st.services.find((s) => s.id === 'blockcypher')).toMatchObject({ state: 'paused', retryAt: c.now() + 60_000, remaining: 99, limit: 100, per: 'hour' });
    expect(st.sending).toEqual({ available: false, retryAt: c.now() + 60_000 });
    f.calls.length = 0;
    await expect(p.getAddressUtxos(DH)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(f.calls).toHaveLength(0);
  });

  it('broadcast: BlockCypher only; paused or not answering is RATE_LIMITED "not sent"; a refusal stays REJECTED', async () => {
    const c = clock();
    const hex = (fixture('bc-tx.json') as { hex: string }).hex;
    const ok = freeFetch();
    const p = pool(ok, {}, c.now);
    await expect(p.broadcastTransaction(hex)).rejects.toMatchObject({ code: 'REJECTED' });
    expect(hosts(ok)).toEqual(['api.blockcypher.com']);
    const fail = freeFetch((_c, url) => (url.host === 'api.blockcypher.com' ? { fail: true } : undefined));
    const q = pool(fail, {}, c.now);
    const e = (await q.broadcastTransaction(hex).catch((x: unknown) => x)) as BackendError;
    expect(e).toMatchObject({ code: 'RATE_LIMITED', service: 'BlockCypher', retryAt: c.now() + 60_000 });
    expect(e.message).toMatch(/not answering from this connection.*until \d\d:\d\d\. Your payment was not sent\./);
    fail.calls.length = 0;
    const again = (await q.broadcastTransaction(hex).catch((x: unknown) => x)) as BackendError;
    expect(again.message).toMatch(/^Sending is paused until \d\d:\d\d\. Your payment was not sent\.$/);
    expect(fail.calls).toHaveLength(0);
    expect(q.status().sending.available).toBe(false);
  });

  it('cross-check: SoChain (Block.io) paired with Blockchair, another operator; same tip agrees', async () => {
    const f = freeFetch();
    const p = pool(f);
    expect(await p.getNetwork()).toBe('mainnet');
    expect(p.lastCrossCheck?.agree).toBe(true);
    expect(p.lastCrossCheck?.tips?.map((x) => x.service)).toEqual(['sochain', 'blockchair']);
    expect(p.lastCrossCheck?.blockchair).toEqual(TIP);
    await assertNetwork(p, 'mainnet');
    expect(p.status().lastTip).toBe('SoChain');
  });

  it('cross-check: Blockchair refusing (430) is paused for 15 minutes, never an error; BlockCypher is the second', async () => {
    const c = clock();
    const f = freeFetch((_c, url) => (url.host === 'api.blockchair.com' ? { status: 430, body: free('bch-raw.json') } : undefined));
    const p = pool(f, {}, c.now);
    expect(await p.getTipHeight()).toBe(TIP.height);
    expect(p.lastCrossCheck?.tips?.map((x) => x.service)).toEqual(['sochain', 'blockcypher']);
    expect(p.lastCrossCheck?.agree).toBe(true);
    expect(p.status().services.find((s) => s.id === 'blockchair')).toMatchObject({ state: 'paused', retryAt: c.now() + 900_000 });
    // With BlockCypher as the second, the next cross-check waits 10 minutes (its allowance is small).
    f.calls.length = 0;
    c.advance(300_000);
    await p.getTipHeight();
    expect(hosts(f)).not.toContain('api.blockcypher.com');
  });

  it('cross-check: with Blockchair and BlockCypher unavailable, the other Block.io service; only one service: not cross-checked', async () => {
    const f = freeFetch((_c, url) => (url.host === 'api.blockchair.com' || url.host === 'api.blockcypher.com' ? { status: 503, body: 'x' } : undefined));
    const p = pool(f);
    await p.getNetwork();
    expect(p.lastCrossCheck?.tips?.map((x) => x.service)).toEqual(['sochain', 'dogechain']);
    expect(p.lastCrossCheck?.agree).toBe(true);
    const g = freeFetch((_c, url) => (url.host !== 'sochain.com' ? { fail: true } : undefined));
    const q = pool(g);
    expect(await q.getNetwork()).toBe('mainnet');
    expect(q.lastCrossCheck?.agree).toBeUndefined();
  });

  it('cross-check: the same height with another hash is a disagreement (BAD_RESPONSE with disagreement)', async () => {
    const f = freeFetch((_c, url) => (url.host === 'api.blockchair.com' ? { body: free('bch-stats.json').replace('"best_block_hash":"7a2834', '"best_block_hash":"8a2834') } : undefined));
    const e = (await pool(f).getNetwork().catch((x: unknown) => x)) as BackendError;
    expect(e.code).toBe('BAD_RESPONSE');
    expect(e.disagreement?.map((g) => g.backends[0])).toEqual(['SoChain', 'Blockchair']);
    const far = freeFetch((_c, url) => (url.host === 'api.blockchair.com' ? { body: free('bch-stats.json').replace('"best_block_height":6483433', '"best_block_height":6483420') } : undefined));
    await expect(pool(far).getTipHeight()).rejects.toMatchObject({ code: 'BAD_RESPONSE', disagreement: expect.any(Array) });
  });

  it('a tampered tx_hex at SoChain is never used: the pool reads the coins elsewhere', async () => {
    const tampered = free('so-busy-unspent.json').replace(/("tx_hex":\s*"[0-9a-f]{100})([0-9a-f])/, (_m, a: string, b: string) => a + (b === '0' ? '1' : '0'));
    const f = freeFetch((_c, url) => (url.pathname.endsWith(`/unspent_outputs/DOGE/${DH}/1`) ? so(tampered) : undefined));
    const p = pool(f);
    const u = await p.getAddressUtxos(DH);
    expect(p.status().lastRead).toBe('BlockCypher');
    expect(p.status().services.find((s) => s.id === 'sochain')!.state).toBe('down');
    expect(u.map((x) => x.txid)).not.toContain('a8c9ad77c122ab7f1af662a585c64d99e1eae42df00b6b135ff5ed85f1ed74a7');
  });

  it('everything down: one plain error naming all services', async () => {
    const f = freeFetch(() => ({ fail: true }));
    const e = (await pool(f).getAddressTransactions(DJ).catch((x: unknown) => x)) as BackendError;
    expect(e).toBeInstanceOf(BackendError);
    expect(e.service).toBe('all');
  });

  it('status snapshot: who answered, allowances (SoChain\'s own count), sending available', async () => {
    const p = pool(freeFetch());
    await p.getAddressUtxos(DJ);
    const st = p.status();
    expect(st.network).toBe('mainnet');
    expect(st.services.map((s) => [s.id, s.state])).toEqual([['sochain', 'ok'], ['dogechain', 'unused'], ['blockcypher', 'unused'], ['blockchair', 'unused']]);
    expect(st.services[0]).toMatchObject({ remaining: 2493, limit: 2500, per: 'day', roles: ['reads', 'utxos', 'tip'] });
    expect(st.services[2]!.roles).toContain('send');
    expect(st.sending).toEqual({ available: true });
    expect(p.budget().sochain?.windows.find((w) => w.label === 'day')?.remaining).toBe(2498);
  });

  it('testnet: SoChain DOGETEST only; sending is UNSUPPORTED; no other host is contacted', async () => {
    const f = freeFetch();
    const p = new PublicServiceBackend({ network: 'testnet', sochain: { fetch: f as never }, blockcypher: { fetch: f as never }, blockchair: { fetch: f as never }, dogechain: { fetch: f as never } });
    expect(p.dogechain).toBeUndefined();
    expect(p.blockchair).toBeUndefined();
    expect(await p.getNetwork()).toBe('testnet');
    await assertNetwork(p, 'testnet');
    expect(p.lastCrossCheck?.agree).toBeUndefined();
    expect(await p.getAddressUtxos(TN)).toHaveLength(6);
    expect(p.capabilities.broadcastTransaction).toBe(false);
    await expect(p.broadcastTransaction('00')).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringMatching(/community server/) });
    expect(new Set(hosts(f))).toEqual(new Set(['sochain.com']));
    expect(p.status().sending.available).toBe(false);
    expect(p.status().services.map((s) => s.id)).toEqual(['sochain']);
  });

  it('without SoChain and Dogechain it is the 0.3 pool: BlockCypher, cross-checked with Blockchair', async () => {
    const f = freeFetch();
    const p = new PublicServiceBackend({ blockcypher: { fetch: f as never }, blockchair: { fetch: f as never } });
    expect(p.sochain).toBeUndefined();
    expect(p.name).toBe('free public service (BlockCypher)');
    await p.getAddressUtxos(DH);
    expect(new Set(hosts(f))).toEqual(new Set(['api.blockcypher.com']));
    expect(await new BlockCypherBackend({ fetch: f as never }).getTipHeight()).toBe(TIP.height);
  });
});
