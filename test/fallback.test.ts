import { describe, expect, it, vi } from 'vitest';
import { BackendError, FallbackBackend, type BackendCapabilities, type ChainBackend, type Transaction, type Utxo } from '../src/index';
import { ADDR, id } from './helpers';

const ALL: BackendCapabilities = {
  getTipHeight: true, getAddressUtxos: true, getAddressTransactions: true, getTransaction: true, getRawTransaction: true, broadcastTransaction: true, getFeeEstimates: true,
};
const tx = (over: Partial<Transaction> = {}): Transaction => ({
  txid: id('a'),
  outputs: [{ index: 0, valueKoinu: 100n, address: ADDR }],
  status: { confirmed: true, blockHeight: 100, blockHash: id('b') },
  ...over,
});
const utxo = (n: number): Utxo => ({ txid: id(n), vout: 0, valueKoinu: BigInt(n), status: { confirmed: true, blockHeight: 1 } });

interface Script {
  tip?: number | Error;
  tx?: Transaction | null | Error;
  utxos?: Utxo[] | Error;
  caps?: Partial<BackendCapabilities>;
}
function fake(name: string, s: Script = {}): ChainBackend & { spy: Record<string, ReturnType<typeof vi.fn>> } {
  const val = <T>(v: T | Error | undefined, dflt: T) => async (): Promise<T> => {
    const x = v === undefined ? dflt : v;
    if (x instanceof Error) throw x;
    return x as T;
  };
  const unsupported = async (): Promise<never> => { throw new BackendError('UNSUPPORTED', `${name} unsupported`); };
  const spy = {
    getTipHeight: vi.fn(val(s.tip, 100)),
    getAddressUtxos: vi.fn(val(s.utxos, [utxo(1)])),
    getAddressTransactions: vi.fn(val<Transaction[]>(undefined, [tx()])),
    getTransaction: vi.fn(val(s.tx, tx())),
    getRawTransaction: vi.fn(val<string | null>(undefined, `raw-${name}`)),
    broadcastTransaction: vi.fn(val<string>(undefined, id('a'))),
    getFeeEstimates: vi.fn(val(undefined, { koinuPerKb: { 6: 1n } })),
  };
  const caps = { ...ALL, ...s.caps };
  for (const [k, v] of Object.entries(caps)) if (!v) (spy as any)[k] = vi.fn(unsupported);
  return { name, capabilities: caps, ...spy, spy } as any;
}
const net = (m = 'down') => new BackendError('NETWORK', m);

describe('FallbackBackend: ordering and fail-over', () => {
  it('uses the first backend and does not touch later ones', async () => {
    const a = fake('a'), b = fake('b');
    const f = new FallbackBackend([a, b]);
    expect(await f.getRawTransaction(id('a'))).toBe('raw-a');
    expect(a.spy.getRawTransaction).toHaveBeenCalledTimes(1);
    expect(b.spy.getRawTransaction).not.toHaveBeenCalled();
  });
  it('falls through on NETWORK, HTTP, TIMEOUT and BAD_RESPONSE, preserving order', async () => {
    const order: string[] = [];
    const mkFail = (n: string, e: Error): ChainBackend => ({ ...fake(n), getTipHeight: async () => { order.push(n); throw e; } });
    const f = new FallbackBackend([
      mkFail('a', net()), mkFail('b', new BackendError('HTTP', 'x', { status: 500 })), mkFail('c', new BackendError('TIMEOUT', 't')), mkFail('d', new BackendError('BAD_RESPONSE', 'b')), fake('e', { tip: 77 }),
    ]);
    expect(await f.getTipHeight()).toBe(77);
    expect(order).toEqual(['a', 'b', 'c', 'd']);
  });
  it('skips backends that do not support the method without calling them (Core first, Esplora second)', async () => {
    const core = fake('core', { caps: { getAddressUtxos: false, getAddressTransactions: false } });
    const esp = fake('esplora');
    const f = new FallbackBackend([core, esp]);
    expect(await f.getAddressUtxos(ADDR)).toHaveLength(1);
    expect(core.spy.getAddressUtxos).not.toHaveBeenCalled();
    expect(f.capabilities.getAddressUtxos).toBe(true);
    expect(await f.getAddressTransactions(ADDR)).toHaveLength(1);
  });
  it('capabilities are the union; UNSUPPORTED when nobody supports a method', async () => {
    const a = fake('a', { caps: { getFeeEstimates: false } }), b = fake('b', { caps: { getFeeEstimates: false } });
    const f = new FallbackBackend([a, b]);
    expect(f.capabilities.getFeeEstimates).toBe(false);
    await expect(f.getFeeEstimates()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
  it('all failing -> one error carrying every cause and the first real failure code', async () => {
    const f = new FallbackBackend([fake('a', { tip: net('a down') }), fake('b', { tip: new BackendError('TIMEOUT', 'b slow') })]);
    const e = await f.getTipHeight().catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.code).toBe('NETWORK');
    expect(e.causes).toHaveLength(2);
    expect(e.message).toContain('a down');
  });
  it('programmer errors (TypeError/RangeError) are not retried on other backends', async () => {
    const a: ChainBackend = { ...fake('a'), getTransaction: async () => { throw new TypeError('bad txid'); } };
    const b = fake('b');
    await expect(new FallbackBackend([a, b]).getTransaction('x')).rejects.toBeInstanceOf(TypeError);
    expect(b.spy.getTransaction).not.toHaveBeenCalled();
  });
  it('validates construction', () => {
    expect(() => new FallbackBackend([])).toThrow(TypeError);
    expect(() => new FallbackBackend([fake('a')], { agreement: { quorum: 2 } })).toThrow(RangeError);
    expect(() => new FallbackBackend([fake('a'), fake('b')], { agreement: { quorum: 0 } })).toThrow(RangeError);
    expect(new FallbackBackend([fake('a'), fake('b')]).name).toBe('fallback(a,b)');
  });
});

describe('FallbackBackend: broadcast', () => {
  it('tries backends in order until one accepts', async () => {
    const a = fake('a'); a.broadcastTransaction = async () => { throw net(); };
    const b = fake('b');
    expect(await new FallbackBackend([a, b]).broadcastTransaction('00')).toBe(id('a'));
    expect(b.spy.broadcastTransaction).toHaveBeenCalledTimes(1);
  });
  it('a REJECTED on one backend still lets another accept; all rejected -> REJECTED', async () => {
    const rej = (n: string) => ({ ...fake(n), broadcastTransaction: async () => { throw new BackendError('REJECTED', `${n}: dust`); } });
    const ok = fake('ok');
    expect(await new FallbackBackend([rej('a'), ok]).broadcastTransaction('00')).toBe(id('a'));
    const e = await new FallbackBackend([rej('a'), rej('b')]).broadcastTransaction('00').catch((x) => x);
    expect(e).toMatchObject({ code: 'REJECTED' });
    expect(e.causes).toHaveLength(2);
  });
  it('never needs agreement', async () => {
    const f = new FallbackBackend([fake('a'), fake('b')], { agreement: { quorum: 2 } });
    await f.broadcastTransaction('00');
  });
});

describe('FallbackBackend: agreement on critical reads', () => {
  const agree = (n = 2) => ({ agreement: { quorum: n } });

  it('returns the answer once N backends agree and stops asking', async () => {
    const a = fake('a'), b = fake('b'), c = fake('c');
    const t = await new FallbackBackend([a, b, c], agree()).getTransaction(id('a'));
    expect(t).toEqual(tx());
    expect(c.spy.getTransaction).not.toHaveBeenCalled();
  });
  it('asks a third backend to break a 1-1 tie', async () => {
    const lie = tx({ outputs: [{ index: 0, valueKoinu: 999_999n, address: ADDR }] });
    const a = fake('a', { tx: lie }), b = fake('b'), c = fake('c');
    expect(await new FallbackBackend([a, b, c], agree()).getTransaction(id('a'))).toEqual(tx());
    expect(c.spy.getTransaction).toHaveBeenCalled();
  });
  it('fails with BAD_RESPONSE when outputs disagree and quorum is impossible', async () => {
    const lie = tx({ outputs: [{ index: 0, valueKoinu: 1n, address: ADDR }] });
    const f = new FallbackBackend([fake('a', { tx: lie }), fake('b')], agree());
    const e = await f.getTransaction(id('a')).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.code).toBe('BAD_RESPONSE');
    expect(e.message).toMatch(/did not reach agreement/);
    expect(e.message).toContain('a=');
    expect(e.message).toContain('b=');
  });
  it.each<[string, Partial<Transaction>]>([
    ['different confirmation state', { status: { confirmed: false } }],
    ['different confirming block', { status: { confirmed: true, blockHeight: 100, blockHash: id('c') } }],
    ['different height', { status: { confirmed: true, blockHeight: 101, blockHash: id('b') } }],
    ['different address on an output', { outputs: [{ index: 0, valueKoinu: 100n, address: 'Dother' }] }],
    ['extra output', { outputs: [{ index: 0, valueKoinu: 100n, address: ADDR }, { index: 1, valueKoinu: 1n }] }],
  ])('disagreement on %s is detected', async (_n, diff) => {
    const f = new FallbackBackend([fake('a'), fake('b', { tx: tx(diff) })], agree());
    await expect(f.getTransaction(id('a'))).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('fee and block time differences are not disagreements', async () => {
    const f = new FallbackBackend([fake('a', { tx: tx({ feeKoinu: 5n }) }), fake('b', { tx: tx({ status: { confirmed: true, blockHeight: 100, blockHash: id('b'), blockTime: 9 } }) })], agree());
    expect((await f.getTransaction(id('a')))!.txid).toBe(id('a'));
  });
  it('"not found" is an answer too: one backend hiding a tx is outvoted', async () => {
    const f = new FallbackBackend([fake('a', { tx: null }), fake('b'), fake('c')], agree());
    expect(await f.getTransaction(id('a'))).toEqual(tx());
    const g = new FallbackBackend([fake('a', { tx: null }), fake('b', { tx: null })], agree());
    expect(await g.getTransaction(id('a'))).toBeNull();
  });
  it('a failing backend is skipped and the quorum is met by the others', async () => {
    const f = new FallbackBackend([fake('a', { tx: net() }), fake('b'), fake('c')], agree());
    expect(await f.getTransaction(id('a'))).toEqual(tx());
  });
  it('too many failures: reports the failures (and does not waste requests once the quorum is unreachable)', async () => {
    const none = new FallbackBackend([fake('a', { tx: net('x') }), fake('b', { tx: net('y') })], agree());
    await expect(none.getTransaction(id('a'))).rejects.toMatchObject({ code: 'NETWORK' });
    const b = fake('b');
    const one = new FallbackBackend([fake('a', { tx: net('x') }), b], agree());
    await expect(one.getTransaction(id('a'))).rejects.toMatchObject({ code: 'NETWORK' });
    expect(b.spy.getTransaction).not.toHaveBeenCalled();
    const late = new FallbackBackend([fake('a'), fake('b', { tx: net('y') })], agree());
    await expect(late.getTransaction(id('a'))).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('stops early when the quorum can no longer be reached', async () => {
    const lie1 = tx({ status: { confirmed: false } }), lie2 = tx({ outputs: [] }), lie3 = tx({ outputs: [{ index: 0, valueKoinu: 7n }] });
    const a = fake('a', { tx: lie1 }), b = fake('b', { tx: lie2 }), c = fake('c', { tx: lie3 }), d = fake('d');
    await expect(new FallbackBackend([a, b, c, d], agree(3)).getTransaction(id('a'))).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    expect(d.spy.getTransaction).not.toHaveBeenCalled(); // 1+1 < 3 after three different answers
  });
  it('needs enough capable backends', async () => {
    const f = new FallbackBackend([fake('a', { caps: { getTransaction: false } }), fake('b')], agree());
    await expect(f.getTransaction(id('a'))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
  it('utxo lists agree regardless of order, and disagree on a different amount', async () => {
    const f = new FallbackBackend([fake('a', { utxos: [utxo(1), utxo(2)] }), fake('b', { utxos: [utxo(2), utxo(1)] })], agree());
    expect(await f.getAddressUtxos(ADDR)).toHaveLength(2);
    const g = new FallbackBackend([fake('a', { utxos: [utxo(1)] }), fake('b', { utxos: [{ ...utxo(1), valueKoinu: 2n }] })], agree());
    await expect(g.getAddressUtxos(ADDR)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('only the configured critical methods are cross-checked', async () => {
    const a = fake('a'), b = fake('b');
    const f = new FallbackBackend([a, b], { agreement: { quorum: 2, critical: ['getTransaction'] } });
    await f.getAddressUtxos(ADDR);
    expect(b.spy.getAddressUtxos).not.toHaveBeenCalled();
    await f.getTransaction(id('a'));
    expect(b.spy.getTransaction).toHaveBeenCalled();
  });
  it('tip height: agree within tolerance and return the lowest (conservative) height', async () => {
    const f = new FallbackBackend([fake('a', { tip: 101 }), fake('b', { tip: 100 })], { agreement: { quorum: 2, critical: ['getTipHeight'] } });
    expect(await f.getTipHeight()).toBe(100);
    const far = new FallbackBackend([fake('a', { tip: 150 }), fake('b', { tip: 100 })], { agreement: { quorum: 2, critical: ['getTipHeight'] } });
    await expect(far.getTipHeight()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const strict = new FallbackBackend([fake('a', { tip: 101 }), fake('b', { tip: 100 })], { agreement: { quorum: 2, critical: ['getTipHeight'], tipHeightTolerance: 0 } });
    await expect(strict.getTipHeight()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('raw transactions need no agreement (self-verifying)', async () => {
    const b = fake('b');
    await new FallbackBackend([fake('a'), b], agree()).getRawTransaction(id('a'));
    expect(b.spy.getRawTransaction).not.toHaveBeenCalled();
  });
});
