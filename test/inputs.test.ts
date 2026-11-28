import { describe, expect, it } from 'vitest';
import { CoreRpcBackend, EsploraBackend, EsploraLiteBackend } from '../src/index';
import { ADDR, OTHER, fixture, id, mockFetch } from './helpers';

const BASE = 'https://doge-indexer.example.com';
const TXID = id('a');
const PREV = id('b');
const ZERO = '0'.repeat(64);
const SPK = '76a9140102030405060708090a0b0c0d0e0f101112131488ac';

const vin = (over: Record<string, unknown> = {}) => ({ txid: PREV, vout: 1, prevout: null, scriptsig: '51', is_coinbase: false, sequence: 4294967294, ...over });
const out = (value: number | string, address: string | undefined = ADDR) => ({ scriptpubkey: SPK, scriptpubkey_asm: 'x', scriptpubkey_type: 'p2pkh', ...(address ? { scriptpubkey_address: address } : {}), value });
const tx = (over: Record<string, unknown> = {}) => ({ txid: TXID, version: 1, locktime: 0, vin: [vin()], vout: [out(100)], size: 1, weight: 4, fee: 0, status: { confirmed: false }, ...over });
const get = async (t: unknown, extra: object = {}) => {
  const f = mockFetch(() => ({ body: JSON.stringify(t) }));
  return new EsploraBackend({ baseUrl: BASE, fetch: f as any, ...extra }).getTransaction(TXID);
};
const getRaw = async (text: string, extra: object = {}) => new EsploraBackend({ baseUrl: BASE, fetch: mockFetch(() => ({ body: text })) as any, ...extra }).getTransaction(TXID);

describe('Esplora transaction inputs', () => {
  it('parses outpoint, sequence and the previous output when the server supplies it', async () => {
    const t = (await get(tx({ vin: [vin({ prevout: out(150, OTHER) })], fee: 50 })))!;
    expect(t.inputs).toEqual([
      { txid: PREV, vout: 1, coinbase: false, sequence: 4294967294, prevout: { valueKoinu: 150n, address: OTHER, scriptPubKeyHex: SPK } },
    ]);
    expect(t.feeKoinu).toBe(50n);
  });
  it('prevout null/absent leaves it out; old fields are unchanged', async () => {
    const t = (await get(tx()))!;
    expect(t.inputs).toEqual([{ txid: PREV, vout: 1, coinbase: false, sequence: 4294967294 }]);
    expect(t.outputs).toEqual([{ index: 0, valueKoinu: 100n, address: ADDR, scriptPubKeyHex: SPK }]);
    expect(t.status).toEqual({ confirmed: false });
    expect(t.txid).toBe(TXID);
  });
  it('previous values above 2^53 are exact (and the fee check uses BigInt)', async () => {
    const text = JSON.stringify(tx({ vin: [vin({ prevout: out(1) })], vout: [out(1)], fee: 0 }))
      .replace(/"prevout":\{([^}]*)"value":1\}/, '"prevout":{$1"value":9007199254740993}')
      .replace('"fee":0', '"fee":9007199254740992');
    const t = (await getRaw(text))!;
    expect(t.inputs![0]!.prevout!.valueKoinu).toBe(9007199254740993n);
    expect(t.feeKoinu).toBe(9007199254740992n);
  });
  it('reads a coinbase input (null outpoint, no prevout)', async () => {
    const t = (await get(tx({ vin: [{ txid: ZERO, vout: 4294967295, prevout: null, scriptsig: '03', is_coinbase: true, sequence: 0 }], fee: 0 })))!;
    expect(t.inputs).toEqual([{ txid: ZERO, vout: 4294967295, coinbase: true, sequence: 0 }]);
  });
  it('is_coinbase may be missing: it is derived from the outpoint', async () => {
    const a = (await get(tx({ vin: [{ txid: ZERO, vout: 4294967295 }] })))!;
    expect(a.inputs![0]!.coinbase).toBe(true);
    const b = (await get(tx({ vin: [{ txid: PREV, vout: 0 }] })))!;
    expect(b.inputs![0]!.coinbase).toBe(false);
  });
  it('works in address history and keeps inputs of every transaction', async () => {
    const list = fixture('esplora-address-txs.json');
    const f = mockFetch(() => ({ body: JSON.stringify(list) }));
    const txs = await new EsploraBackend({ baseUrl: BASE, fetch: f as any }).getAddressTransactions(ADDR, { limit: 2 });
    expect(txs.every((t) => t.inputs && t.inputs.length === 1)).toBe(true);
  });
  it('the lite client returns the same inputs', async () => {
    const f = mockFetch(() => ({ body: JSON.stringify(tx({ vin: [vin({ prevout: out(100) })] })) }));
    const t = (await new EsploraLiteBackend({ baseUrl: BASE, fetch: f as any }).getTransaction(TXID))!;
    expect(t.inputs![0]!.prevout!.valueKoinu).toBe(100n);
  });

  describe('hostile input fields', () => {
    const cases: [string, unknown][] = [
      ['vin not an array', tx({ vin: {} })],
      ['vin a string', tx({ vin: 'x' })],
      ['empty vin', tx({ vin: [] })],
      ['vin entry not an object', tx({ vin: [5] })],
      ['vin txid too short', tx({ vin: [vin({ txid: 'abcd' })] })],
      ['vin txid not hex', tx({ vin: [vin({ txid: 'z'.repeat(64) })] })],
      ['vin txid a number', tx({ vin: [vin({ txid: 5 })] })],
      ['vin vout negative', tx({ vin: [vin({ vout: -1 })] })],
      ['vin vout fractional', tx({ vin: [vin({ vout: 1.5 })] })],
      ['vin vout string', tx({ vin: [vin({ vout: '1' })] })],
      ['vin vout above u32', tx({ vin: [vin({ vout: 4294967296 })] })],
      ['vin vout above safe int', tx({ vin: [vin({ vout: 9007199254740993 })] })],
      ['sequence negative', tx({ vin: [vin({ sequence: -1 })] })],
      ['sequence above u32', tx({ vin: [vin({ sequence: 4294967296 })] })],
      ['sequence a string', tx({ vin: [vin({ sequence: 'x' })] })],
      ['is_coinbase a string', tx({ vin: [vin({ is_coinbase: 'false' })] })],
      ['is_coinbase true on a real outpoint', tx({ vin: [vin({ is_coinbase: true })] })],
      ['is_coinbase false on the null outpoint', tx({ vin: [{ txid: ZERO, vout: 4294967295, is_coinbase: false }] })],
      ['coinbase input with a prevout', tx({ vin: [{ txid: ZERO, vout: 4294967295, is_coinbase: true, prevout: out(5) }] })],
      ['prevout a string', tx({ vin: [vin({ prevout: 'x' })] })],
      ['prevout value negative', tx({ vin: [vin({ prevout: out(-1) })] })],
      ['prevout value fractional', tx({ vin: [vin({ prevout: out(1.5) })] })],
      ['prevout value exponent', tx({ vin: [vin({ prevout: out('1e3') })] })],
      ['prevout value a string', tx({ vin: [vin({ prevout: out('100') })] })],
      ['prevout value above MAX_MONEY', tx({ vin: [vin({ prevout: { ...out(1), value: 1e30 } })] })],
      ['prevout value missing', tx({ vin: [vin({ prevout: { scriptpubkey: SPK } })] })],
      ['prevout address not a string', tx({ vin: [vin({ prevout: out(1, 5 as any) })] })],
      ['prevout address too long', tx({ vin: [vin({ prevout: out(1, 'D'.repeat(200)) })] })],
      ['prevout script not hex', tx({ vin: [vin({ prevout: { ...out(1), scriptpubkey: 'zz' } })] })],
      ['prevout script odd length', tx({ vin: [vin({ prevout: { ...out(1), scriptpubkey: 'abc' } })] })],
      ['fee that does not equal inputs minus outputs', tx({ vin: [vin({ prevout: out(1000) })], vout: [out(100)], fee: 5 })],
      ['fee lower than inputs minus outputs', tx({ vin: [vin({ prevout: out(1000) })], vout: [out(100)], fee: 0 })],
    ];
    it.each(cases)('rejects %s', async (_n, body) => {
      await expect(get(body)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    });
    it('also rejects them inside an address history list', async () => {
      const f = mockFetch(() => ({ body: JSON.stringify([tx({ vin: [vin({ vout: -1 })] })]) }));
      await expect(new EsploraBackend({ baseUrl: BASE, fetch: f as any }).getAddressTransactions(ADDR)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    });
    it('a fee is only cross-checked when every input has its previous output', async () => {
      const t = (await get(tx({ vin: [vin({ prevout: out(1000) }), vin({ vout: 2 })], vout: [out(100)], fee: 7 })))!;
      expect(t.feeKoinu).toBe(7n);
      const ok = (await get(tx({ vin: [vin({ prevout: out(1000) })], vout: [out(100)], fee: 900 })))!;
      expect(ok.feeKoinu).toBe(900n);
    });
    it('a coinbase fee of 0 is accepted without prevouts', async () => {
      expect((await get(tx({ vin: [{ txid: ZERO, vout: 4294967295, is_coinbase: true }], fee: 0 })))!.feeKoinu).toBe(0n);
    });
    it('a duplicate key in the JSON is still rejected (hostile parser input)', async () => {
      await expect(getRaw(JSON.stringify(tx()).replace('"vout":1,', '"vout":1,"vout":2,'))).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    });
  });

  describe('requireInputs', () => {
    const noVin = (() => {
      const t: any = tx();
      delete t.vin;
      return t;
    })();
    it('default: a missing vin leaves inputs undefined (old behaviour), a present vin is always validated', async () => {
      expect((await get(noVin))!.inputs).toBeUndefined();
      await expect(get(tx({ vin: [vin({ vout: -1 })] }))).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    });
    it('requireInputs: true turns a missing vin into BAD_RESPONSE, for lists too', async () => {
      await expect(get(noVin, { requireInputs: true })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
      const f = mockFetch(() => ({ body: JSON.stringify([noVin]) }));
      await expect(new EsploraBackend({ baseUrl: BASE, fetch: f as any, requireInputs: true }).getAddressTransactions(ADDR)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
      expect((await get(tx(), { requireInputs: true }))!.inputs).toHaveLength(1);
    });
  });
});

// ---------- Core ----------

const rpc = (result: unknown, idv = 'dogejs-1') => ({ body: `{"result":${typeof result === 'string' ? result : JSON.stringify(result)},"error":null,"id":"${idv}"}` });
const verboseBase = fixture('core-getrawtransaction-verbose.json');
function coreWith(vinValue: unknown, opts: object = {}) {
  const t = JSON.parse(JSON.stringify(verboseBase));
  delete t.blockhash; delete t.confirmations; delete t.blocktime; delete t.time;
  if (vinValue === undefined) delete t.vin;
  else t.vin = vinValue;
  const f = mockFetch((c) => rpc(t, JSON.parse(c.init.body as string).id));
  return new CoreRpcBackend({ url: 'http://127.0.0.1:22555/', fetch: f as any, ...opts });
}

describe('Core transaction inputs', () => {
  it('reads normal inputs (no previous output values: Core does not supply them)', async () => {
    const t = (await coreWith([{ txid: PREV, vout: 3, scriptSig: { asm: '', hex: '51' }, sequence: 7 }]).getTransaction(verboseBase.txid))!;
    expect(t.inputs).toEqual([{ txid: PREV, vout: 3, coinbase: false, sequence: 7 }]);
    expect(t.inputs![0]!.prevout).toBeUndefined();
  });
  it('reads a coinbase input as the null outpoint', async () => {
    const t = (await coreWith([{ coinbase: '03a1b2c3', sequence: 4294967295 }]).getTransaction(verboseBase.txid))!;
    expect(t.inputs).toEqual([{ txid: ZERO, vout: 4294967295, coinbase: true, sequence: 4294967295 }]);
  });
  it.each([
    ['vin an object', {}],
    ['empty vin', []],
    ['entry not an object', [1]],
    ['txid short', [{ txid: 'ab', vout: 0 }]],
    ['vout missing', [{ txid: PREV }]],
    ['vout negative', [{ txid: PREV, vout: -1 }]],
    ['vout above u32', [{ txid: PREV, vout: 4294967296 }]],
    ['sequence above u32', [{ txid: PREV, vout: 0, sequence: 4294967296 }]],
    ['coinbase not hex', [{ coinbase: 'zz' }]],
    ['coinbase and txid together', [{ coinbase: '00', txid: PREV, vout: 0 }]],
    ['null outpoint without the coinbase key', [{ txid: ZERO, vout: 4294967295 }]],
  ])('rejects %s', async (_n, v) => {
    await expect(coreWith(v).getTransaction(verboseBase.txid)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('missing vin: undefined by default, BAD_RESPONSE with requireInputs', async () => {
    expect((await coreWith(undefined).getTransaction(verboseBase.txid))!.inputs).toBeUndefined();
    await expect(coreWith(undefined, { requireInputs: true }).getTransaction(verboseBase.txid)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
});
