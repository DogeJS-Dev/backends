import { describe, expect, it } from 'vitest';
import { BackendError, CoreRpcBackend, EsploraBackend, FallbackBackend, type BackendCapabilities, type ChainBackend, type UtxoLookup } from '../src/index';
import { ADDR, fixture, id, mockFetch, type Call, type Reply } from './helpers';

const BASE = 'https://doge-indexer.example.com';
const TXID = id('a');
const SPENDER = id('c');
const SPK = '76a9140102030405060708090a0b0c0d0e0f101112131488ac';
const outObj = (value: number, spk = SPK) => ({ scriptpubkey: spk, scriptpubkey_asm: 'x', scriptpubkey_type: 'p2pkh', scriptpubkey_address: ADDR, value });
const txBody = (over: Record<string, unknown> = {}) => ({
  txid: TXID, version: 1, locktime: 0,
  vin: [{ txid: id('b'), vout: 0, prevout: null, scriptsig: '51', is_coinbase: false, sequence: 1 }],
  vout: [outObj(500), outObj(700), outObj(0, '6a0464')],
  size: 1, weight: 4, fee: 0, status: { confirmed: true, block_height: 90, block_hash: id('d'), block_time: 1_700_000_000 }, ...over,
});

function esplora(opts: { tx?: unknown | null; outspend?: unknown | Reply }) {
  const f = mockFetch((c: Call): Reply => {
    if (c.path === `/tx/${TXID}`) return opts.tx === null ? { status: 404, body: 'Transaction not found' } : { body: JSON.stringify(opts.tx ?? txBody()) };
    if (c.path.startsWith(`/tx/${TXID}/outspend/`)) {
      const o = opts.outspend as any;
      return o && typeof o === 'object' && ('status' in o && 'body' in o || 'fail' in o) ? o : { body: JSON.stringify(o ?? { spent: false }) };
    }
    return { status: 404, body: 'nope' };
  });
  return { f, b: new EsploraBackend({ baseUrl: BASE, fetch: f as any }) };
}

describe('EsploraBackend.getUtxo', () => {
  it('unspent: value, address and script come from the creating transaction; routes are /tx/:txid and /tx/:txid/outspend/:vout', async () => {
    const { f, b } = esplora({});
    const r = await b.getUtxo(TXID.toUpperCase(), 1);
    expect(r).toEqual({
      state: 'unspent',
      utxo: { txid: TXID, vout: 1, valueKoinu: 700n, status: { confirmed: true, blockHeight: 90, blockHash: id('d'), blockTime: 1_700_000_000 }, address: ADDR, scriptPubKeyHex: SPK },
    });
    expect(f.calls.map((c) => c.path)).toEqual([`/tx/${TXID}`, `/tx/${TXID}/outspend/1`]);
  });
  it('unconfirmed output of a mempool transaction', async () => {
    const { b } = esplora({ tx: txBody({ status: { confirmed: false } }) });
    const r = (await b.getUtxo(TXID, 0)) as Extract<UtxoLookup, { state: 'unspent' }>;
    expect(r.utxo.status).toEqual({ confirmed: false });
  });
  it('flags a coinbase output', async () => {
    const zero = '0'.repeat(64);
    const { b } = esplora({ tx: txBody({ vin: [{ txid: zero, vout: 4294967295, is_coinbase: true, sequence: 0 }] }) });
    const r = (await b.getUtxo(TXID, 0)) as Extract<UtxoLookup, { state: 'unspent' }>;
    expect(r.utxo.coinbase).toBe(true);
  });
  it('spent: reports who spent it and whether that spend is confirmed', async () => {
    const { b } = esplora({ outspend: { spent: true, txid: SPENDER, vin: 2, status: { confirmed: true, block_height: 95, block_hash: id('e'), block_time: 1 } } });
    expect(await b.getUtxo(TXID, 0)).toEqual({ state: 'spent', spentBy: { txid: SPENDER, vin: 2, confirmed: true } });
    const m = esplora({ outspend: { spent: true, txid: SPENDER, vin: 0, status: { confirmed: false } } });
    expect(await m.b.getUtxo(TXID, 0)).toEqual({ state: 'spent', spentBy: { txid: SPENDER, vin: 0, confirmed: false } });
  });
  it('unknown when the creating transaction is unknown: "spent: false" for a made-up outpoint is NOT reported as unspent', async () => {
    const { f, b } = esplora({ tx: null, outspend: { spent: false } });
    const r = await b.getUtxo(TXID, 0);
    expect(r.state).toBe('unknown');
    expect(f.calls.map((c) => c.path)).toEqual([`/tx/${TXID}`]); // never asked outspend
  });
  it('unknown for an output index the transaction does not have', async () => {
    const { b } = esplora({});
    expect(await b.getUtxo(TXID, 3)).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/no output 3/) });
  });
  it('unknown for an OP_RETURN output (it can never be spent)', async () => {
    const { f, b } = esplora({});
    expect(await b.getUtxo(TXID, 2)).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/OP_RETURN/) });
    expect(f.calls).toHaveLength(1);
  });
  it('validates arguments', async () => {
    const { b } = esplora({});
    await expect(b.getUtxo('nope', 0)).rejects.toThrow(TypeError);
    for (const v of [-1, 1.5, 4294967296, NaN, '1' as any]) await expect(b.getUtxo(TXID, v)).rejects.toThrow(RangeError);
  });
  it('transport and HTTP failures are errors, not "unknown"', async () => {
    await expect(esplora({ outspend: { fail: true } }).b.getUtxo(TXID, 0)).rejects.toMatchObject({ code: 'NETWORK' });
    await expect(esplora({ outspend: { status: 500, body: 'boom' } }).b.getUtxo(TXID, 0)).rejects.toMatchObject({ code: 'HTTP', status: 500 });
  });
  it.each([
    ['spent a string', { spent: 'false' }],
    ['spent missing', {}],
    ['spent true without txid', { spent: true, vin: 0, status: { confirmed: false } }],
    ['spent true with a bad txid', { spent: true, txid: 'abc', vin: 0, status: { confirmed: false } }],
    ['spent true without vin', { spent: true, txid: SPENDER, status: { confirmed: false } }],
    ['spent true with a negative vin', { spent: true, txid: SPENDER, vin: -1, status: { confirmed: false } }],
    ['spent true with vin above u32', { spent: true, txid: SPENDER, vin: 4294967296, status: { confirmed: false } }],
    ['spent true without status', { spent: true, txid: SPENDER, vin: 0 }],
    ['spent true with an invalid status', { spent: true, txid: SPENDER, vin: 0, status: { confirmed: true } }],
    ['unspent but naming a spender', { spent: false, txid: SPENDER }],
    ['unspent but with a vin', { spent: false, vin: 0 }],
    ['unspent but with a status', { spent: false, status: { confirmed: false } }],
    ['an array', []],
    ['null', null],
  ])('rejects a hostile outspend answer: %s', async (_n, o) => {
    const { b } = esplora({ outspend: { body: JSON.stringify(o) } as any });
    await expect(b.getUtxo(TXID, 0)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('a hostile creating transaction (wrong txid) is rejected', async () => {
    const { b } = esplora({ tx: txBody({ txid: id('f') }) });
    await expect(b.getUtxo(TXID, 0)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('declares the capability', () => {
    expect(esplora({}).b.capabilities.getUtxo).toBe(true);
    expect(esplora({}).b.capabilities.getNetwork).toBe(true);
  });
});

// ---------- Core ----------
const BEST = id('9');
function core(handlers: { gettxout?: (p: any[]) => Reply | string; getrawtransaction?: (p: any[]) => Reply | string; getblockheader?: (p: any[]) => string }) {
  const f = mockFetch((c: Call): Reply => {
    const req = JSON.parse(c.init.body as string);
    const h = (handlers as any)[req.method];
    if (!h) return { status: 404, body: JSON.stringify({ result: null, error: { code: -32601, message: 'Method not found' }, id: req.id }) };
    const r = h(req.params);
    return typeof r === 'string' ? { body: `{"result":${r},"error":null,"id":"${req.id}"}` } : r;
  });
  return { f, b: new CoreRpcBackend({ url: 'http://127.0.0.1:22555/', fetch: f as any }) };
}
const rpcErr = (code: number, message: string, status = 500): Reply => ({ status, body: JSON.stringify({ result: null, error: { code, message }, id: 'dogejs-2' }) });
const coin = (over: Record<string, unknown> = {}) => JSON.stringify({ bestblock: BEST, confirmations: 11, value: 12.5, scriptPubKey: { asm: 'x', hex: SPK, reqSigs: 1, type: 'pubkeyhash', addresses: [ADDR] }, version: 1, coinbase: false, ...over });
const verbose = fixture('core-getrawtransaction-verbose.json');
const VID = verbose.txid as string;
const rawVerbose = (m: object = {}) => JSON.stringify({ ...verbose, blockhash: undefined, confirmations: undefined, blocktime: undefined, ...m });

describe('CoreRpcBackend.getUtxo', () => {
  it('unspent and confirmed: value exact from the decimal text; height from the bestblock header in the same reply', async () => {
    const { f, b } = core({ gettxout: () => coin(), getblockheader: () => '{"height":100,"confirmations":1}' });
    const r = await b.getUtxo(VID, 1);
    expect(r).toEqual({ state: 'unspent', utxo: { txid: VID, vout: 1, valueKoinu: 1_250_000_000n, status: { confirmed: true, blockHeight: 90 }, address: ADDR, scriptPubKeyHex: SPK, coinbase: false } });
    const calls = f.calls.map((c) => JSON.parse(c.init.body as string));
    expect(calls[0]).toMatchObject({ method: 'gettxout', params: [VID, 1, true] });
    expect(calls[1]).toMatchObject({ method: 'getblockheader', params: [BEST, true] });
  });
  it('a mempool coin (0 confirmations) needs no header lookup', async () => {
    const { f, b } = core({ gettxout: () => coin({ confirmations: 0 }) });
    const r = (await b.getUtxo(VID, 0)) as Extract<UtxoLookup, { state: 'unspent' }>;
    expect(r.utxo.status).toEqual({ confirmed: false });
    expect(f.calls).toHaveLength(1);
  });
  it('accepts a newer single "address" field and a multisig output without one', async () => {
    const a = core({ gettxout: () => coin({ confirmations: 0, scriptPubKey: { hex: SPK, address: ADDR } }) });
    expect(((await a.b.getUtxo(VID, 0)) as any).utxo.address).toBe(ADDR);
    const m = core({ gettxout: () => coin({ confirmations: 0, scriptPubKey: { hex: SPK, addresses: [ADDR, ADDR] } }) });
    expect(((await m.b.getUtxo(VID, 0)) as any).utxo.address).toBeUndefined();
  });
  it('null from gettxout + transaction known with that output -> spent (mempool spends are included by include_mempool=true)', async () => {
    const { b } = core({ gettxout: () => 'null', getrawtransaction: () => rawVerbose() });
    expect(await b.getUtxo(VID, 0)).toEqual({ state: 'spent' });
  });
  it('null + transaction unknown (-5) -> unknown, never "spent"', async () => {
    const { b } = core({ gettxout: () => 'null', getrawtransaction: () => rpcErr(-5, 'No such mempool or blockchain transaction. Use gettransaction for wallet transactions.') });
    expect(await b.getUtxo(VID, 0)).toMatchObject({ state: 'unknown' });
  });
  it('null + node without -txindex (cannot look the transaction up) -> unknown, with the reason', async () => {
    const { b } = core({ gettxout: () => 'null', getrawtransaction: () => rpcErr(-5, 'No such mempool transaction. Use -txindex to enable blockchain transaction queries. Use gettransaction for wallet transactions.') });
    const r = await b.getUtxo(VID, 0);
    expect(r).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/txindex/) });
  });
  it('null for an output index the known transaction does not have -> unknown', async () => {
    const { b } = core({ gettxout: () => 'null', getrawtransaction: () => rawVerbose() });
    expect(await b.getUtxo(VID, 9)).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/no output 9/) });
  });
  it('null for an OP_RETURN output -> unknown, not spent', async () => {
    const { b } = core({ gettxout: () => 'null', getrawtransaction: () => rawVerbose() });
    expect(await b.getUtxo(VID, 2)).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/OP_RETURN/) });
  });
  it('other RPC failures propagate', async () => {
    const { b } = core({ gettxout: () => rpcErr(-28, 'Loading block index...') });
    await expect(b.getUtxo(VID, 0)).rejects.toMatchObject({ code: 'HTTP', rpcCode: -28 });
    const c = core({ gettxout: () => 'null', getrawtransaction: () => rpcErr(-28, 'warming up') });
    await expect(c.b.getUtxo(VID, 0)).rejects.toMatchObject({ rpcCode: -28 });
  });
  it('validates arguments', async () => {
    const { b } = core({});
    await expect(b.getUtxo('x', 0)).rejects.toThrow(TypeError);
    for (const v of [-1, 1.5, 2 ** 31, NaN]) await expect(b.getUtxo(VID, v)).rejects.toThrow(RangeError);
  });
  it.each([
    ['value a string', { value: '12.5' }],
    ['value negative', { value: -1 }],
    ['value with 9 decimals', { value: 1.123456789 }],
    ['value above MAX_MONEY', { value: 1e12 }],
    ['bestblock not a hash', { bestblock: 'abc' }],
    ['confirmations negative', { confirmations: -1 }],
    ['confirmations a string', { confirmations: '3' }],
    ['confirmations larger than the chain', { confirmations: 500 }],
    ['scriptPubKey missing', { scriptPubKey: undefined }],
    ['scriptPubKey.hex not hex', { scriptPubKey: { hex: 'zz' } }],
    ['coinbase not a boolean', { coinbase: 1 }],
  ])('rejects a hostile gettxout reply: %s', async (_n, over) => {
    const { b } = core({ gettxout: () => coin(over), getblockheader: () => '{"height":100,"confirmations":1}' });
    await expect(b.getUtxo(VID, 0)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('rejects a hostile header (height not an integer)', async () => {
    const { b } = core({ gettxout: () => coin(), getblockheader: () => '{"height":"100"}' });
    await expect(b.getUtxo(VID, 0)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('declares the capability', () => {
    expect(core({}).b.capabilities).toMatchObject({ getUtxo: true, getNetwork: true });
  });
});

// ---------- Fallback ----------
const ALL: BackendCapabilities = { getTipHeight: true, getAddressUtxos: true, getAddressTransactions: true, getTransaction: true, getRawTransaction: true, broadcastTransaction: true, getFeeEstimates: true, getUtxo: true };
function fakeUtxo(name: string, r: UtxoLookup | Error, supported = true): ChainBackend {
  return {
    name,
    capabilities: { ...ALL, getUtxo: supported },
    getTipHeight: async () => 1, getAddressUtxos: async () => [], getAddressTransactions: async () => [], getTransaction: async () => null,
    getRawTransaction: async () => null, broadcastTransaction: async () => '', getFeeEstimates: async () => ({ koinuPerKb: {} }),
    getUtxo: async () => { if (r instanceof Error) throw r; return r; },
  };
}
const unspent = (value: bigint): UtxoLookup => ({ state: 'unspent', utxo: { txid: TXID, vout: 0, valueKoinu: value, status: { confirmed: true, blockHeight: 5 } } });

describe('FallbackBackend.getUtxo', () => {
  it('plain mode uses the first backend that supports it and fails over', async () => {
    const f = new FallbackBackend([fakeUtxo('a', new BackendError('NETWORK', 'x')), fakeUtxo('b', unspent(5n))]);
    expect((await f.getUtxo(TXID, 0)).state).toBe('unspent');
    expect(f.capabilities.getUtxo).toBe(true);
  });
  it('is UNSUPPORTED when no backend can', async () => {
    const f = new FallbackBackend([fakeUtxo('a', unspent(1n), false)]);
    await expect(f.getUtxo(TXID, 0)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(f.capabilities.getUtxo).toBe(false);
  });
  it('quorum: one backend that lies about the value is outvoted; two that differ fail and name themselves', async () => {
    const ok = new FallbackBackend([fakeUtxo('liar', unspent(999n)), fakeUtxo('h1', unspent(5n)), fakeUtxo('h2', unspent(5n))], { agreement: { quorum: 2 } });
    expect(((await ok.getUtxo(TXID, 0)) as any).utxo.valueKoinu).toBe(5n);
    const bad = new FallbackBackend([fakeUtxo('liar', { state: 'spent' }), fakeUtxo('h1', unspent(5n))], { agreement: { quorum: 2 } });
    const e = await bad.getUtxo(TXID, 0).catch((x) => x);
    expect(e).toMatchObject({ code: 'BAD_RESPONSE' });
    expect(e.disagreement).toEqual([{ backends: ['liar'], summary: 'spent' }, { backends: ['h1'], summary: 'unspent' }]);
    expect(e.message).toMatch(/did not reach agreement on getUtxo/);
  });
  it('an unspent claim and "unknown" do not agree', async () => {
    const f = new FallbackBackend([fakeUtxo('a', unspent(5n)), fakeUtxo('b', { state: 'unknown', reason: 'x' })], { agreement: { quorum: 2 } });
    await expect(f.getUtxo(TXID, 0)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('with agreement.critical that leaves getUtxo out, the first answer is used', async () => {
    const f = new FallbackBackend([fakeUtxo('liar', unspent(999n)), fakeUtxo('h1', unspent(5n))], { agreement: { quorum: 2, critical: ['getTransaction'] } });
    expect(((await f.getUtxo(TXID, 0)) as any).utxo.valueKoinu).toBe(999n);
  });
});
