import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as core from '@dogejs/core';
import { addressForScriptHex, decodeAddress, inputAddress, ripemd160, scriptHexForAddress } from '../src/address.js';
import { BLOCKCYPHER_FREE_LIMITS, RequestBudget, type BudgetStore } from '../src/budget.js';
import { BlockCypherBackend } from '../src/blockcypher.js';
import { BlockchairBackend } from '../src/blockchair.js';
import { BackendError } from '../src/errors.js';
import { assertNetwork } from '../src/networks.js';
import { PublicServiceBackend } from '../src/public-service.js';
import { decodeRawTx } from '../src/rawtx.js';
import { bytesToHex, txidOfRawHex } from '../src/sha256.js';
import { fixture, fixtureText, mockFetch, type Reply } from './helpers.js';
// @ts-expect-error plain JavaScript test helper without types
import { createFakePublic, fakePubkey, makeTx, p2pkhAddressOfPubkey, scriptOf } from './fake-public.mjs';

/*
 * Fixtures bc-*.json and bchair-*.json are the responses captured from the real services on
 * 2026-11-28 (reports/free-api-findings.md), byte-for-byte where the capture was complete. Where the
 * capture was elided ("3b8ae69f...", "aeae92e5...", "[...]", "{...}") the missing part was filled:
 * the tip and block hashes keep their captured first 8 characters and are padded; addresses and the
 * previous txid are derived from the captured raw hex (and match the captured prefixes DRbg/DH5y/f5142957);
 * the second unspent output, the totals and the /full envelope are made up to be consistent.
 */

const CH = 'https://api.blockchair.com/dogecoin';
const TXID = '117ba721ae74124b44f5ee071c60027b899e5e815638a3165b6049a6d4d5f9a0';
const A = 'DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L';
const B = 'DRbgDGzosgLgABBz73uMjv7aQcxwKy15kd';
const HEX = (fixture('bc-tx.json') as { hex: string }).hex;

/** Routes requests to the captured fixtures. `override(path)` may answer first. */
function fixtureFetch(override?: (path: string, url: string, init: RequestInit) => Reply | undefined) {
  return mockFetch((c) => {
    const u = new URL(c.url);
    const path = u.pathname.replace('/v1/doge/main', '').replace('/dogecoin', '') || '/';
    const o = override?.(path + u.search, c.url, c.init);
    if (o) return o;
    if (c.url.startsWith(CH)) {
      if (path === '/stats') return { body: fixtureText('bchair-stats.json') };
      if (path === `/raw/transaction/${TXID}`) return { body: fixtureText('bchair-raw.json') };
      return { status: 404, body: '{"data":[],"context":{"code":404}}' };
    }
    if (path === '/') return { body: fixtureText('bc-root.json') };
    if (path === `/addrs/${A}/balance`) return { body: fixtureText('bc-balance.json') };
    if (path === `/addrs/${A}` && u.searchParams.get('unspentOnly') === 'true') return { body: fixtureText(u.searchParams.has('before') ? 'bc-utxos-page2.json' : 'bc-utxos-page1.json') };
    if (path === `/addrs/${A}/full`) return { body: fixtureText('bc-full.json') };
    if (path === `/txs/${TXID}`) return { body: fixtureText('bc-tx.json') };
    if (path.startsWith('/addrs/notanaddress')) return { status: 404, body: fixtureText('bc-404-address.json') };
    if (path.startsWith('/txs/')) return { status: 404, body: '{"error":"Transaction not found."}' };
    return { status: 404, body: '{"error":"no fixture"}' };
  });
}

const memStore = (): BudgetStore & { value: string | null } => {
  const s = { value: null as string | null, get: () => s.value, set: (v: string) => void (s.value = v) };
  return s;
};

const bcWith = (f: ReturnType<typeof mockFetch>, extra: object = {}) => new BlockCypherBackend({ fetch: f as never, ...extra });

describe('addresses and scripts (checked against @dogejs/core)', () => {
  it('RIPEMD-160 matches the reference vectors', () => {
    expect(bytesToHex(ripemd160(new Uint8Array()))).toBe('9c1185a5c5e9fc54612808977ee8f548b2258d31');
    expect(bytesToHex(ripemd160(new TextEncoder().encode('abc')))).toBe('8eb208f7e05d987a9b044a8e98c6b087f15a0bfc');
    for (const n of [55, 56, 63, 64, 65, 1000]) expect(bytesToHex(ripemd160(new TextEncoder().encode('a'.repeat(n))))).toBe(createHash('ripemd160').update('a'.repeat(n)).digest('hex'));
  });

  it('derives the same scripts and addresses as core for random keys on every network', () => {
    for (let k = 0; k < 40; k++) {
      const hash = Uint8Array.from(createHash('ripemd160').update(`k${k}`).digest());
      for (const [name, net] of [['mainnet', core.mainnet], ['testnet', core.testnet], ['regtest', core.regtest]] as const) {
        const addr = core.encodeAddress('p2pkh', hash, net);
        const script = Buffer.from(core.addressToScript(addr, net)).toString('hex');
        expect(scriptHexForAddress(addr, name)).toBe(script);
        expect(addressForScriptHex(script, name)).toBe(addr);
        const p2sh = core.p2shAddress(hash, net);
        expect(scriptHexForAddress(p2sh, name)).toBe(Buffer.from(core.addressToScript(p2sh, net)).toString('hex'));
      }
    }
  });

  it('refuses a bad checksum, a testnet address for mainnet and garbage', () => {
    expect(() => scriptHexForAddress(A.slice(0, -1) + (A.endsWith('L') ? 'M' : 'L'), 'mainnet')).toThrow(TypeError);
    const t = core.encodeAddress('p2pkh', new Uint8Array(20).fill(7), core.testnet);
    expect(() => scriptHexForAddress(t, 'mainnet')).toThrow(/not a mainnet/);
    expect(() => decodeAddress('notanaddress')).toThrow(TypeError);
  });

  it('reads the owner of the captured input from its signature script', () => {
    const raw = decodeRawTx(HEX);
    expect(inputAddress((raw.inputs[0] as { scriptSigHex: string }).scriptSigHex, 'mainnet')).toBe(B);
    expect(inputAddress('00', 'mainnet')).toBeUndefined();
  });
});

describe('raw transaction decoder', () => {
  it('decodes the captured transaction exactly', () => {
    expect(txidOfRawHex(HEX)).toBe(TXID);
    const t = decodeRawTx(HEX);
    expect(t.inputs).toHaveLength(1);
    expect(t.inputs[0]).toMatchObject({ txid: 'f5142957d5b9aeae590bec009aab7ec8d5fcc9ccbde05115a3687c5e4d728b7a', vout: 1, sequence: 4294967294 });
    expect(t.outputs.map((o) => o.valueKoinu)).toEqual([5192230n, 1230000000n]);
    expect(t.locktime).toBe(6465041);
    const c = core.decodeTransaction(HEX);
    expect(c.outputs.map((o: { value: bigint }) => o.value)).toEqual([5192230n, 1230000000n]);
  });
  it('refuses truncated data and trailing bytes', () => {
    expect(() => decodeRawTx(HEX.slice(0, -10))).toThrow(BackendError);
    expect(() => decodeRawTx(HEX + '00')).toThrow(/trailing/);
  });
});

describe('RequestBudget', () => {
  it('allows 100 per hour, then RATE_LIMITED with the time the oldest request leaves the window', async () => {
    let t = 1_000_000;
    const b = new RequestBudget({ windows: BLOCKCYPHER_FREE_LIMITS, now: () => t });
    for (let k = 0; k < 100; k++) {
      await b.acquire();
      t += 1000; // 1 per second: the per-second window never blocks
    }
    expect(b.remaining('hour')).toBe(0);
    expect(b.canAfford(1)).toBe(false);
    const e = await b.acquire().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect((e as BackendError).code).toBe('RATE_LIMITED');
    expect((e as BackendError).retryAt).toBe(1_000_000 + 3_600_000);
    t = 1_000_000 + 3_600_000 + 1;
    await b.acquire();
  });
  it('never lets more than 100 through in any hour-long span (a refilling bucket would let 200)', async () => {
    let t = 0;
    const b = new RequestBudget({ windows: [{ ms: 3_600_000, max: 100, label: 'hour' }], now: () => t });
    const times: number[] = [];
    for (let step = 0; step < 4 * 360; step++) {
      t = step * 10_000;
      try {
        await b.acquire();
        times.push(t);
      } catch {
        /* limited */
      }
    }
    for (const s of times) expect(times.filter((x) => x >= s && x < s + 3_600_000).length).toBeLessThanOrEqual(100);
    expect(times.length).toBe(400);
  });
  it('waits (does not fail) when only the 3-per-second window is full', async () => {
    vi.useFakeTimers();
    try {
      const b = new RequestBudget({ windows: BLOCKCYPHER_FREE_LIMITS, now: () => Date.now() });
      for (let k = 0; k < 3; k++) await b.acquire();
      let done = false;
      const p = b.acquire().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(500);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(600);
      await p;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it('is persisted through the injected store, shared by a second instance (another tab), and survives junk', async () => {
    let t = 5_000_000;
    const store = memStore();
    const a = new RequestBudget({ store, now: () => t });
    for (let k = 0; k < 60; k++) {
      await a.acquire();
      t += 400;
    }
    const b = new RequestBudget({ store, now: () => t });
    expect(b.remaining('hour')).toBe(40);
    expect(b.remaining('day')).toBe(940);
    store.value = '{"v":1,"t":"junk"}';
    expect(new RequestBudget({ store, now: () => t }).remaining('hour')).toBe(100);
    store.value = 'not json';
    expect(() => new RequestBudget({ store, now: () => t })).not.toThrow();
  });
  it('counts times from a clock that was set back as now, so they still count', () => {
    const store = memStore();
    store.value = JSON.stringify({ v: 1, t: Array.from({ length: 100 }, () => 9_999_999_999_999) });
    const b = new RequestBudget({ store, now: () => 1_000 });
    expect(b.remaining('hour')).toBe(0);
  });
  it('pauses 5 minutes after a 429, doubling on repeats, up to an hour', () => {
    let t = 0;
    const b = new RequestBudget({ now: () => t });
    expect(b.pause()).toBe(300_000);
    expect(b.pause()).toBe(600_000);
    for (let k = 0; k < 10; k++) b.pause();
    expect(b.status().pausedUntil).toBe(3_600_000);
    b.ok();
    t = 3_600_001;
    expect(b.pause()).toBe(t + 300_000);
  });
});

describe('BlockCypherBackend on the captured responses', () => {
  it('reads network and tip from GET /', async () => {
    const f = fixtureFetch();
    const bc = bcWith(f);
    expect(await bc.getNetwork()).toBe('mainnet');
    expect(await bc.getTipHeight()).toBe(6476547);
    await assertNetwork(bc, 'mainnet');
    await expect(assertNetwork(bc, 'testnet')).rejects.toMatchObject({ code: 'WRONG_NETWORK' });
    expect(f.calls).toHaveLength(1); // one request: the rest came from the short cache
  });

  it('a chain other than DOGE.main is not mainnet', async () => {
    const bc = bcWith(fixtureFetch((p) => (p === '/' ? { body: fixtureText('bc-root.json').replace('DOGE.main', 'BTC.main') } : undefined)));
    expect(await bc.getNetwork()).toBe('unknown');
  });

  it('parses balances exactly above 2^53 (BigInt from the JSON text)', async () => {
    const b = await bcWith(fixtureFetch()).getAddressBalance(A);
    expect(b.totalReceivedKoinu).toBe(12345678901234567n);
    expect(b.totalReceivedKoinu > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(BigInt(fixture('bc-balance.json').total_received)).not.toBe(12345678901234567n); // what JSON.parse would have done
    expect(b.confirmedKoinu).toBe(6223536467666n);
    expect(b.txCount).toBe(1487);
  });

  it('lists unspent outputs over two pages, checks every script, and the sum against the balance', async () => {
    const f = fixtureFetch();
    const u = await bcWith(f).getAddressUtxos(A);
    expect(u.map((x) => [x.txid, x.vout, x.valueKoinu])).toEqual([
      [TXID, 1, 1230000000n],
      ['5e'.repeat(32), 0, 6222306467666n],
    ]);
    expect(u[0]?.status).toEqual({ confirmed: true, blockHeight: 6465042, blockTime: Date.parse('2026-11-20T05:19:41Z') / 1000 });
    const second = f.calls.find((c) => c.url.includes('before='));
    expect(new URL(second!.url).searchParams.get('before')).toBe('6465043'); // below minHeight+1: that block is read again, nothing skipped
  });

  it('reads the captured transaction: outputs from the hex, addresses derived, input owner, fee', async () => {
    const f = fixtureFetch();
    const bc = bcWith(f);
    const tx = await bc.getTransaction(TXID);
    expect(tx?.outputs).toEqual([
      { index: 0, valueKoinu: 5192230n, scriptPubKeyHex: '76a914e06970734ba1abfeb77b19d1b5664f5297a631e288ac', address: B },
      { index: 1, valueKoinu: 1230000000n, scriptPubKeyHex: '76a914830a7420e63d76244ff7cbd1c248e94c1446325988ac', address: A },
    ]);
    expect(tx?.inputs?.[0]).toMatchObject({ vout: 1, coinbase: false, prevout: { valueKoinu: 1235419230n, address: B } });
    expect(tx?.feeKoinu).toBe(227000n);
    expect(tx?.status).toMatchObject({ confirmed: true, blockHeight: 6465042 });
    // The raw hex came with it: no second request.
    expect(await bc.getRawTransaction(TXID)).toBe(HEX);
    expect(f.calls).toHaveLength(1);
    // The tip was learned from the confirmation count (6465042 + 11507 - 1).
    expect(await bc.getTipHeight()).toBe(6476548);
    expect(f.calls).toHaveLength(1);
  });

  it('reads history from /addrs/:a/full with every transaction checked', async () => {
    const txs = await bcWith(fixtureFetch()).getAddressTransactions(A, { limit: 1 });
    expect(txs.map((t) => t.txid)).toEqual([TXID]);
  });

  it('returns null for an unknown transaction (404) and refuses invalid addresses before any request', async () => {
    const f = fixtureFetch();
    const bc = bcWith(f);
    expect(await bc.getTransaction('ab'.repeat(32))).toBeNull();
    await expect(bc.getAddressBalance('notanaddress')).rejects.toThrow(TypeError);
    const testnetAddr = core.encodeAddress('p2pkh', new Uint8Array(20).fill(9), core.testnet);
    await expect(bc.getAddressUtxos(testnetAddr)).rejects.toThrow(/mainnet only/);
    expect(f.calls).toHaveLength(1);
  });

  it('treats a 404 for an address as an HTTP error with the service text', async () => {
    const bc = bcWith(fixtureFetch((p) => (p.startsWith(`/addrs/${A}/balance`) ? { status: 404, body: fixtureText('bc-404-address.json') } : undefined)));
    await expect(bc.getAddressBalance(A)).rejects.toMatchObject({ code: 'HTTP', status: 404, message: expect.stringContaining('Wallet notanaddress not found') });
  });

  it('has no fee estimate: returns Core\'s recommended rate marked as the default, without a request', async () => {
    const f = fixtureFetch();
    const fe = await bcWith(f).getFeeEstimates();
    expect(fe.source).toBe('default');
    expect(fe.koinuPerKb[1]).toBe(1_000_000n);
    expect(f.calls).toHaveLength(0);
  });

  it('broadcast: 400 is REJECTED with the captured reason', async () => {
    const bc = bcWith(fixtureFetch((p, _u, init) => (p === '/txs/push' && init.method === 'POST' ? { status: 400, body: fixtureText('bc-push-400.json') } : undefined)));
    await expect(bc.broadcastTransaction(HEX)).rejects.toMatchObject({ code: 'REJECTED', message: expect.stringContaining('Transaction missing input or output') });
  });

  it('broadcast: posts JSON {"tx": hex} and accepts a 201 naming the same txid', async () => {
    let sent: RequestInit | undefined;
    const bc = bcWith(fixtureFetch((p, _u, init) => {
      if (p !== '/txs/push') return undefined;
      sent = init;
      return { status: 201, body: `{"tx":{"hash":"${TXID}","hex":"${HEX}"}}` };
    }));
    expect(await bc.broadcastTransaction(HEX)).toBe(TXID);
    expect(JSON.parse(String(sent?.body))).toEqual({ tx: HEX });
    expect((sent?.headers as Record<string, string>)['content-type']).toBe('application/json');
  });
});

describe('BlockCypherBackend refuses tampered or broken answers', () => {
  const swap = (file: string, from: string, to: string) => fixtureText(file).split(from).join(to);
  const run = async (override: (p: string) => Reply | undefined, call: (bc: BlockCypherBackend) => Promise<unknown>) => call(bcWith(fixtureFetch(override)));

  it('a different address in the answer', async () => {
    await expect(run((p) => (p.includes('/balance') ? { body: swap('bc-balance.json', A, B) } : undefined), (bc) => bc.getAddressBalance(A))).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    await expect(run((p) => (p.includes('unspentOnly') ? { body: swap('bc-utxos.json', A, B) } : undefined), (bc) => bc.getAddressUtxos(A))).rejects.toThrow(/different address/);
    await expect(run((p) => (p.includes('/full') ? { body: swap('bc-full.json', `"address":"${A}"`, `"address":"${B}"`) } : undefined), (bc) => bc.getAddressTransactions(A, { limit: 1 }))).rejects.toThrow(/different address/);
  });

  it('an unspent output with another script', async () => {
    const body = swap('bc-utxos.json', '"script":"76a914830a', '"script":"76a914e069').replace('830a7420e63d76244ff7cbd1c248e94c14463259', '70734ba1abfeb77b19d1b5664f5297a631e2');
    await expect(run((p) => (p.includes('unspentOnly') ? { body } : undefined), (bc) => bc.getAddressUtxos(A))).rejects.toThrow(/script/);
  });

  it('unspent outputs that do not add up to the balance (one hidden or inflated)', async () => {
    const body = swap('bc-utxos.json', '"value":1230000000', '"value":1230000001');
    await expect(run((p) => (p.includes('unspentOnly') ? { body } : undefined), (bc) => bc.getAddressUtxos(A))).rejects.toThrow(/do not add up/);
  });

  it('an output value or script in the JSON that differs from the raw hex', async () => {
    await expect(run((p) => (p.startsWith('/txs/') ? { body: swap('bc-tx.json', '"value":5192230', '"value":5192231') } : undefined), (bc) => bc.getTransaction(TXID))).rejects.toThrow(/value differs/);
    await expect(run((p) => (p.startsWith('/txs/') ? { body: swap('bc-tx.json', '"value":1230000000,"script":"76a914830a', '"value":1230000000,"script":"76a914830b') } : undefined), (bc) => bc.getTransaction(TXID))).rejects.toThrow(/script differs/);
  });

  it('raw hex that does not hash to the txid, or a different transaction', async () => {
    const hex2 = HEX.replace('804f5049', '814f5049');
    await expect(run((p) => (p.startsWith('/txs/') ? { body: swap('bc-tx.json', HEX, hex2) } : undefined), (bc) => bc.getRawTransaction(TXID))).rejects.toThrow(/does not hash/);
    await expect(run((p) => (p.startsWith('/txs/') ? { body: fixtureText('bc-tx.json') } : undefined), (bc) => bc.getTransaction('cd'.repeat(32)))).rejects.toThrow(/different transaction/);
  });

  it('an input owner that the signature does not match', async () => {
    const body = swap('bc-tx.json', `"addresses":["${B}"],"script_type":"pay-to-pubkey-hash"}],"outputs"`, `"addresses":["${A}"],"script_type":"pay-to-pubkey-hash"}],"outputs"`);
    await expect(run((p) => (p.startsWith('/txs/') ? { body } : undefined), (bc) => bc.getTransaction(TXID))).rejects.toThrow(/signature does not match/);
  });

  it('a fee that is not inputs minus outputs', async () => {
    await expect(run((p) => (p.startsWith('/txs/') ? { body: swap('bc-tx.json', '"fees":227000', '"fees":1') } : undefined), (bc) => bc.getTransaction(TXID))).rejects.toThrow(/fees/);
  });

  it('huge integers: a single output above MAX_MONEY is refused, totals above it are fine', async () => {
    const body = swap('bc-utxos.json', '"value":6222306467666', '"value":10000000000000000001');
    await expect(run((p) => (p.includes('unspentOnly') ? { body } : undefined), (bc) => bc.getAddressUtxos(A))).rejects.toThrow(/MAX_MONEY/);
    const big = swap('bc-balance.json', '"total_received":12345678901234567', '"total_received":123456789012345678901').replace('"total_sent":12339455364766901', '"total_sent":123456782788809211235');
    const b = await run((p) => (p.includes('/balance') ? { body: big } : undefined), (bc) => bc.getAddressBalance(A));
    expect((b as { totalReceivedKoinu: bigint }).totalReceivedKoinu).toBe(123456789012345678901n);
  });

  it('malformed JSON, an HTML error page, duplicate keys', async () => {
    await expect(run((p) => (p === '/' ? { body: '{"name":"DOGE.main","height":64' } : undefined), (bc) => bc.getTipHeight())).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    await expect(run((p) => (p === '/' ? { status: 502, body: '<html>Bad gateway</html>' } : undefined), (bc) => bc.getTipHeight())).rejects.toMatchObject({ code: 'HTTP', status: 502 });
    await expect(run((p) => (p.includes('/balance') ? { body: fixtureText('bc-balance.json').replace('{', '{"balance":1,') } : undefined), (bc) => bc.getAddressBalance(A))).rejects.toThrow(/duplicate key/);
  });

  it('final_balance that is not balance + unconfirmed_balance', async () => {
    await expect(run((p) => (p.includes('/balance') ? { body: swap('bc-balance.json', '"final_balance":6223536467666', '"final_balance":6223536467667') } : undefined), (bc) => bc.getAddressBalance(A))).rejects.toThrow(/final_balance/);
  });

  it('partial pages: hasMore with an empty page, and a history shorter than the reported count', async () => {
    const empty = `{"address":"${A}","balance":6223536467666,"unconfirmed_balance":0,"final_balance":6223536467666,"n_tx":1487,"txrefs":[],"hasMore":true}`;
    await expect(run((p) => (p.includes('unspentOnly') ? { body: empty } : undefined), (bc) => bc.getAddressUtxos(A))).rejects.toThrow(/non-empty page/);
    const short = fixtureText('bc-full.json').replace('"hasMore":true', '"hasMore":false');
    await expect(run((p) => (p.includes('/full') ? { body: short } : undefined), (bc) => bc.getAddressTransactions(A))).rejects.toThrow(/incomplete/);
  });

  it('a history page that never ends', async () => {
    await expect(run((p) => (p.includes('/full') ? { body: fixtureText('bc-full.json') } : undefined), (bc) => bc.getAddressTransactions(A, { limit: 200 }))).rejects.toThrow(/nothing new/);
  });

  it('a spending txref in an unspent-only listing', async () => {
    await expect(run((p) => (p.includes('unspentOnly') ? { body: swap('bc-utxos.json', '"tx_input_n":-1,"tx_output_n":1', '"tx_input_n":0,"tx_output_n":1') } : undefined), (bc) => bc.getAddressUtxos(A))).rejects.toThrow(/tx_input_n/);
  });

  it('HTTP 429: RATE_LIMITED with retryAt, and the budget pauses so the next call sends nothing', async () => {
    let t = 10_000;
    const f = fixtureFetch((p) => (p === '/' ? { status: 429, body: '{"error":"Limits reached."}' } : undefined));
    const bc = bcWith(f, { now: () => t });
    const e = (await bc.getTipHeight().catch((x: unknown) => x)) as BackendError;
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.status).toBe(429);
    expect(e.retryAt).toBe(10_000 + 300_000);
    await expect(bc.getAddressBalance(A)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAt: 310_000 });
    expect(f.calls).toHaveLength(1);
    t = 310_001;
    await bc.getAddressBalance(A);
    expect(f.calls).toHaveLength(2);
  });

  it('an exhausted budget fails with RATE_LIMITED without calling the service', async () => {
    const f = fixtureFetch();
    const budget = new RequestBudget({ windows: [{ ms: 3_600_000, max: 2, label: 'hour' }] });
    const bc = bcWith(f, { budget, cacheMs: 0 });
    await bc.getTip();
    await bc.getAddressBalance(A);
    await expect(bc.getAddressBalance(A)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(f.calls).toHaveLength(2);
  });

  it('timeout: TIMEOUT, and the slot it used still counts', async () => {
    const f = fixtureFetch((p) => (p === '/' ? { hang: true } : undefined));
    const bc = bcWith(f, { timeoutMs: 30 });
    await expect(bc.getTipHeight()).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(bc.budgetStatus().windows.find((w) => w.label === 'hour')?.used).toBe(1);
  });
});

describe('BlockCypherBackend saves budget', () => {
  it('shares identical requests in flight and caches them briefly', async () => {
    let t = 0;
    const f = fixtureFetch();
    const bc = bcWith(f, { now: () => t });
    const [a, b, c] = await Promise.all([bc.getAddressBalance(A), bc.getAddressBalance(A), bc.getAddressBalance(A)]);
    expect(a).toEqual(b);
    expect(c).toEqual(a);
    expect(f.calls).toHaveLength(1);
    t = 19_000;
    await bc.getAddressBalance(A);
    expect(f.calls).toHaveLength(1);
    t = 21_000;
    await bc.getAddressBalance(A);
    expect(f.calls).toHaveLength(2);
  });

  it('batches balances three per call; each address still counts once in the budget', async () => {
    const fake = createFakePublic();
    const addrs = [1, 2, 3, 4].map((k) => p2pkhAddressOfPubkey(fakePubkey(`b${k}`)));
    fake.fund(addrs[2], 5_000_000_000n);
    const bc = new BlockCypherBackend({ fetch: fake.fetch() });
    const list = await bc.getAddressBalances(addrs);
    expect(list.map((x) => x.address)).toEqual(addrs);
    expect(list[2]?.confirmedKoinu).toBe(5_000_000_000n);
    expect(fake.state.counts.blockcypher).toBe(2);
    expect(bc.budgetStatus().windows.find((w) => w.label === 'hour')?.used).toBe(4);
  });

  it('reuses an address\'s unspent list while its newest history is unchanged', async () => {
    let t = 0;
    const fake = createFakePublic();
    const addr = p2pkhAddressOfPubkey(fakePubkey('reuse'));
    fake.fund(addr, 1_000_000_000n);
    const bc = new BlockCypherBackend({ fetch: fake.fetch(), now: () => t, cacheMs: 0 });
    await bc.getAddressTransactions(addr);
    await bc.getAddressUtxos(addr);
    const n = fake.state.counts.blockcypher;
    t = 60_000;
    await bc.getAddressTransactions(addr);
    expect((await bc.getAddressUtxos(addr))[0]?.valueKoinu).toBe(1_000_000_000n);
    expect(fake.state.counts.blockcypher).toBe(n + 1); // only the history was read again
    fake.fund(addr, 7n * 100_000_000n);
    t = 70_000;
    await bc.getAddressTransactions(addr);
    expect(await bc.getAddressUtxos(addr)).toHaveLength(2);
  });
});

describe('BlockchairBackend', () => {
  it('reads the tip and a raw transaction (hash-checked) from the captured shapes', async () => {
    const ch = new BlockchairBackend({ fetch: fixtureFetch() as never });
    expect(await ch.getTip()).toEqual({ height: 6476547, hash: (fixture('bc-root.json') as { hash: string }).hash });
    expect(await ch.getRawTransaction(TXID)).toBe(HEX);
    expect(await ch.getRawTransaction('ab'.repeat(32))).toBeNull();
    expect(ch.capabilities.getAddressUtxos).toBe(false);
    await expect(ch.getAddressUtxos()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
  it('refuses a raw transaction that does not hash, or one keyed by another txid', async () => {
    const wrong = fixtureText('bchair-raw.json').replace('804f5049', '814f5049');
    const ch = new BlockchairBackend({ fetch: fixtureFetch((p) => (p.startsWith('/raw/') ? { body: wrong } : undefined)) as never });
    await expect(ch.getRawTransaction(TXID)).rejects.toThrow(/does not hash/);
    const other = fixtureText('bchair-raw.json').replace(`"${TXID}":`, `"${'cd'.repeat(32)}":`);
    const ch2 = new BlockchairBackend({ fetch: fixtureFetch((p) => (p.startsWith('/raw/') ? { body: other } : undefined)) as never });
    await expect(ch2.getRawTransaction(TXID)).rejects.toThrow(/different transaction/);
  });
});

describe('PublicServiceBackend', () => {
  const make = (f: ReturnType<typeof mockFetch>) => new PublicServiceBackend({ blockcypher: { fetch: f as never }, blockchair: { fetch: f as never } });

  it('network: BlockCypher mainnet, tips cross-checked with Blockchair (same height, same hash)', async () => {
    const p = make(fixtureFetch());
    expect(await p.getNetwork()).toBe('mainnet');
    expect(p.lastCrossCheck?.agree).toBe(true);
    await assertNetwork(p, 'mainnet');
  });

  it('same height with a different hash: BAD_RESPONSE with disagreement (the servers-disagree path)', async () => {
    const p = make(fixtureFetch((path, url) => (url.startsWith(CH) && path === '/stats' ? { body: fixtureText('bchair-stats.json').replace('"best_block_hash":"3b8ae69f', '"best_block_hash":"4b8ae69f') } : undefined)));
    const e = (await p.getNetwork().catch((x: unknown) => x)) as BackendError;
    expect(e.code).toBe('BAD_RESPONSE');
    expect(e.disagreement?.map((g) => g.backends[0])).toEqual(['BlockCypher', 'Blockchair']);
    expect(e.message).toMatch(/agreement/);
  });

  it('tips too far apart: disagreement; Blockchair unreachable: allowed, recorded as not cross-checked', async () => {
    const far = make(fixtureFetch((path, url) => (url.startsWith(CH) && path === '/stats' ? { body: fixtureText('bchair-stats.json').replace('"best_block_height":6476547', '"best_block_height":6476500') } : undefined)));
    await expect(far.getNetwork()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const down = make(fixtureFetch((_p, url) => (url.startsWith(CH) ? { fail: true } : undefined)));
    expect(await down.getNetwork()).toBe('mainnet');
    expect(down.lastCrossCheck?.agree).toBeUndefined();
  });

  it('raw transactions for signing come from Blockchair first (an independent copy)', async () => {
    const f = fixtureFetch();
    const p = make(f);
    expect(await p.crossFetchRawTransaction(TXID)).toBe(HEX);
    expect(p.independentlySeen(TXID)).toBe(true);
    expect(f.calls.map((c) => c.url.startsWith(CH))).toEqual([true]);
  });

  it('getRawTransaction uses a copy already read (no request), then Blockchair, then BlockCypher', async () => {
    const f = fixtureFetch();
    const p = make(f);
    await p.getTransaction(TXID);
    expect(await p.getRawTransaction(TXID)).toBe(HEX);
    expect(f.calls).toHaveLength(1);
    expect(p.independentlySeen(TXID)).toBe(false);
    const q = make(fixtureFetch());
    expect(await q.getRawTransaction(TXID)).toBe(HEX);
    expect(q.independentlySeen(TXID)).toBe(true);
  });

  it('a confirmed transaction Blockchair does not know is a disagreement; when Blockchair is down BlockCypher\'s copy is used', async () => {
    const missing = make(fixtureFetch((path, url) => (url.startsWith(CH) && path.startsWith('/raw/') ? { status: 404, body: '{"data":[],"context":{"code":404}}' } : undefined)));
    await expect(missing.crossFetchRawTransaction(TXID)).rejects.toMatchObject({ code: 'BAD_RESPONSE', disagreement: expect.any(Array) });
    const down = make(fixtureFetch((_p, url) => (url.startsWith(CH) ? { status: 503, body: 'down' } : undefined)));
    expect(await down.crossFetchRawTransaction(TXID)).toBe(HEX);
    expect(down.independentlySeen(TXID)).toBe(false);
  });

  it('a lying Blockchair copy is not an outage: it fails', async () => {
    const p = make(fixtureFetch((path, url) => (url.startsWith(CH) && path.startsWith('/raw/') ? { body: fixtureText('bchair-raw.json').replace('804f5049', '814f5049') } : undefined)));
    await expect(p.crossFetchRawTransaction(TXID)).rejects.toThrow(/does not hash/);
  });

  it('reports both budgets', async () => {
    const p = make(fixtureFetch());
    await p.getNetwork();
    const b = p.budget();
    expect(b.blockcypher.windows.find((w) => w.label === 'hour')?.remaining).toBe(99);
    expect(b.blockchair?.windows.find((w) => w.label === 'minute')?.remaining).toBe(29);
  });
});

describe('end to end against the fake services (captured shapes)', () => {
  it('funds, lists, spends, broadcasts (txid checked) and sees the change confirm', async () => {
    const fake = createFakePublic();
    const pub = fakePubkey('e2e-sender');
    const me = p2pkhAddressOfPubkey(pub);
    const other = p2pkhAddressOfPubkey(fakePubkey('e2e-recipient'));
    const fundId = fake.fund(me, 10n * 100_000_000n, { height: fake.state.height - 5 });
    const p = new PublicServiceBackend({ blockcypher: { fetch: fake.fetch(), cacheMs: 0 }, blockchair: { fetch: fake.fetch(), cacheMs: 0 } });
    await assertNetwork(p, 'mainnet');
    const utxos = await p.getAddressUtxos(me);
    expect(utxos.map((u) => [u.txid, u.vout, u.valueKoinu])).toEqual([[fundId, 0, 1_000_000_000n]]);
    expect(await p.getRawTransaction(fundId)).toBe(fake.state.txs.get(fundId).hex);
    const spend = makeTx({ inputs: [{ txid: fundId, vout: 0, pubkey: pub }], outputs: [{ address: other, value: 400_000_000n }, { address: me, value: 599_000_000n }] });
    expect(await p.broadcastTransaction(spend)).toBe(txidOfRawHex(spend));
    const hist = await p.getAddressTransactions(me);
    expect(hist.map((t) => t.status.confirmed)).toEqual([false, true]);
    expect(hist[0]?.inputs?.[0]?.prevout).toEqual({ valueKoinu: 1_000_000_000n, address: me });
    const pending = await p.getAddressUtxos(me);
    expect(pending.map((u) => [u.vout, u.status.confirmed])).toEqual([[1, false]]);
    fake.mine();
    expect((await p.getAddressUtxos(me))[0]?.status.confirmed).toBe(true);
    expect(scriptOf(me)).toBe(scriptHexForAddress(me, 'mainnet'));
  });

  it('a service that answers with another txid for a broadcast is refused', async () => {
    const fake = createFakePublic();
    const pub = fakePubkey('push');
    const me = p2pkhAddressOfPubkey(pub);
    const fundId = fake.fund(me, 100_000_000n);
    fake.state.tamper.pushTxid = 'ee'.repeat(32);
    const bc = new BlockCypherBackend({ fetch: fake.fetch() });
    const spend = makeTx({ inputs: [{ txid: fundId, vout: 0, pubkey: pub }], outputs: [{ address: me, value: 99_000_000n }] });
    await expect(bc.broadcastTransaction(spend)).rejects.toThrow(/does not match/);
  });

  it('a transaction in the history that does not touch the address is refused', async () => {
    const fake = createFakePublic();
    const me = p2pkhAddressOfPubkey(fakePubkey('me'));
    const stranger = p2pkhAddressOfPubkey(fakePubkey('stranger'));
    fake.fund(me, 100_000_000n);
    const foreign = fake.fund(stranger, 5n * 100_000_000n);
    fake.state.tamper.foreignTx = fake.txJson(foreign);
    await expect(new BlockCypherBackend({ fetch: fake.fetch() }).getAddressTransactions(me)).rejects.toThrow(/neither pays nor spends/);
  });
});
