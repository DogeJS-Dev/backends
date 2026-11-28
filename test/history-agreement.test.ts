import { describe, expect, it, vi } from 'vitest';
import { BackendError, EsploraBackend, FallbackBackend, type BackendCapabilities, type ChainBackend, type Transaction } from '../src/index';
import { ADDR, OTHER, id, mockFetch, type Reply } from './helpers';

const ALL: BackendCapabilities = { getTipHeight: true, getAddressUtxos: true, getAddressTransactions: true, getTransaction: true, getRawTransaction: true, broadcastTransaction: true, getFeeEstimates: true };
const pay = (n: number, value = 100n, over: Partial<Transaction> = {}): Transaction => ({
  txid: id(n),
  outputs: [{ index: 0, valueKoinu: value, address: ADDR }],
  inputs: [{ txid: id(900 + n), vout: 0, coinbase: false }],
  status: { confirmed: true, blockHeight: 100 + n, blockHash: id(`b${n}`), blockTime: 1_700_000_000 + n },
  ...over,
});
function server(name: string, list: Transaction[] | Error) {
  const getAddressTransactions = vi.fn(async (_a: string, _o?: unknown) => {
    if (list instanceof Error) throw list;
    return [...list];
  });
  const b: ChainBackend & { getAddressTransactions: typeof getAddressTransactions } = {
    name, capabilities: ALL, getAddressTransactions,
    getTipHeight: async () => 1, getAddressUtxos: async () => [], getTransaction: async () => null, getRawTransaction: async () => null,
    broadcastTransaction: async () => '', getFeeEstimates: async () => ({ koinuPerKb: {} }),
  };
  return b;
}
const agree = (quorum = 2) => ({ agreement: { quorum, critical: ['getAddressTransactions' as const] } });

describe('history agreement', () => {
  it('is OFF by default: the first server is trusted, later ones are never asked (documented)', async () => {
    const liar = server('liar', []);
    const honest = server('honest', [pay(1)]);
    const f = new FallbackBackend([liar, honest], { agreement: { quorum: 2 } });
    expect(await f.getAddressTransactions(ADDR)).toEqual([]);
    expect(honest.getAddressTransactions).not.toHaveBeenCalled();
  });
  it('one server that hides a payment is outvoted by two honest ones, and the honest list is returned', async () => {
    const liar = server('liar', [pay(2)]);
    const h1 = server('h1', [pay(1), pay(2)]);
    const h2 = server('h2', [pay(1), pay(2)]);
    const f = new FallbackBackend([liar, h1, h2], agree());
    expect((await f.getAddressTransactions(ADDR)).map((t) => t.txid)).toEqual([id(1), id(2)]);
    expect(liar.getAddressTransactions).toHaveBeenCalledTimes(1);
    expect(h1.getAddressTransactions).toHaveBeenCalledTimes(1);
    expect(h2.getAddressTransactions).toHaveBeenCalledTimes(1);
  });
  it('stops asking once the quorum is reached (cost: exactly quorum full history reads when servers agree)', async () => {
    const [a, b, c] = [server('a', [pay(1)]), server('b', [pay(1)]), server('c', [pay(1)])];
    await new FallbackBackend([a, b, c], agree()).getAddressTransactions(ADDR);
    expect([a, b, c].map((s) => s.getAddressTransactions.mock.calls.length)).toEqual([1, 1, 0]);
  });
  it('passes address and options (limit, signal) to every server', async () => {
    const [a, b] = [server('a', [pay(1)]), server('b', [pay(1)])];
    const signal = new AbortController().signal;
    await new FallbackBackend([a, b], agree()).getAddressTransactions(ADDR, { limit: 7, signal });
    for (const s of [a, b]) expect(s.getAddressTransactions).toHaveBeenCalledWith(ADDR, { limit: 7, signal });
  });
  it('two servers that disagree: BAD_RESPONSE that names which backend lacks which transaction', async () => {
    const f = new FallbackBackend([server('hider', [pay(1)]), server('full', [pay(1), pay(2)])], agree());
    const e = await f.getAddressTransactions(ADDR).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.code).toBe('BAD_RESPONSE');
    expect(e.message).toMatch(/did not reach agreement on getAddressTransactions \(need 2; 2 answered\)/);
    expect(e.message).toContain(`${id(2).slice(0, 12)}... reported by full but not by hider`);
    expect(e.message).toMatch(/\[hider\] answered 1 transaction but \[full\] answered 2 transactions/);
    expect(e.disagreement).toEqual([
      { backends: ['hider'], summary: '1 transaction' },
      { backends: ['full'], summary: '2 transactions' },
    ]);
  });
  it('detects a server that changes an amount, an address or the confirmation block of a transaction it does report', async () => {
    const base = [pay(1)];
    const variants: [string, Transaction[]][] = [
      ['amount', [pay(1, 99n)]],
      ['address', [{ ...pay(1), outputs: [{ index: 0, valueKoinu: 100n, address: OTHER }] }]],
      ['unconfirmed', [{ ...pay(1), status: { confirmed: false } }]],
      ['block hash', [{ ...pay(1), status: { ...pay(1).status, blockHash: id('ff') } }]],
      ['block height', [{ ...pay(1), status: { ...pay(1).status, blockHeight: 5 } }]],
      ['input outpoint', [{ ...pay(1), inputs: [{ txid: id(77), vout: 0, coinbase: false }] }]],
      ['input prevout value', [{ ...pay(1), inputs: [{ txid: id(901), vout: 0, coinbase: false, prevout: { valueKoinu: 5n } }] }]],
      ['an extra transaction', [pay(1), pay(2)]],
      ['an empty list', []],
    ];
    for (const [label, other] of variants) {
      const e = await new FallbackBackend([server('a', base), server('b', other)], agree()).getAddressTransactions(ADDR).catch((x) => x);
      expect(e, label).toMatchObject({ code: 'BAD_RESPONSE' });
    }
  });
  it('a differing transaction is named as "differs"', async () => {
    const f = new FallbackBackend([server('a', [pay(1)]), server('b', [pay(1, 99n)])], agree());
    const e = await f.getAddressTransactions(ADDR).catch((x) => x);
    expect(e.message).toContain(`${id(1).slice(0, 12)}... differs: a vs b disagree on its contents or confirmation`);
  });
  it('order, fee and block time do not matter', async () => {
    const a = [pay(1), pay(2)];
    const b = [{ ...pay(2), feeKoinu: 5n, status: { ...pay(2).status, blockTime: 1 } }, pay(1)];
    const f = new FallbackBackend([server('a', a), server('b', b)], agree());
    expect(await f.getAddressTransactions(ADDR)).toHaveLength(2);
  });
  it('a failed server does not count; the others can still reach quorum, and failures are reported when they cannot', async () => {
    const f = new FallbackBackend([server('down', new BackendError('NETWORK', 'down')), server('a', [pay(1)]), server('b', [pay(1)])], agree());
    expect(await f.getAddressTransactions(ADDR)).toHaveLength(1);
    // Quorum can no longer be reached after the first failure: the transport error is reported, nothing is guessed.
    const g = new FallbackBackend([server('down', new BackendError('NETWORK', 'down')), server('a', [pay(1)])], agree());
    await expect(g.getAddressTransactions(ADDR)).rejects.toMatchObject({ code: 'NETWORK' });
    // A mismatch plus a failure reports both.
    const h = new FallbackBackend([server('a', [pay(1)]), server('b', [pay(2)]), server('down', new BackendError('NETWORK', 'down'))], agree());
    const e = await h.getAddressTransactions(ADDR).catch((x) => x);
    expect(e.code).toBe('BAD_RESPONSE');
    expect(e.causes).toHaveLength(1);
    expect(e.message).toMatch(/2 answered, 1 failed/);
  });
  it('all servers failing gives the transport error', async () => {
    const down = new BackendError('NETWORK', 'down');
    const f = new FallbackBackend([server('a', down), server('b', down)], agree());
    await expect(f.getAddressTransactions(ADDR)).rejects.toMatchObject({ code: 'NETWORK' });
  });
  it('quorum 3 needs all three; quorum larger than the supporting servers is UNSUPPORTED', async () => {
    const [a, b, c] = [server('a', [pay(1)]), server('b', [pay(1)]), server('c', [pay(1), pay(2)])];
    await expect(new FallbackBackend([a, b, c], agree(3)).getAddressTransactions(ADDR)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const noHistory: ChainBackend = { ...server('core', []), capabilities: { ...ALL, getAddressTransactions: false } };
    await expect(new FallbackBackend([a, noHistory], agree(2)).getAddressTransactions(ADDR)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
  it('a lone liar cannot also pass by repeating a lie when the others are honest and disagree with it', async () => {
    const lie = [pay(1, 1n)];
    const f = new FallbackBackend([server('liar', lie), server('h1', [pay(1)]), server('h2', [pay(1)])], agree());
    expect((await f.getAddressTransactions(ADDR))[0]!.outputs[0]!.valueKoinu).toBe(100n);
  });
  it('programmer errors (bad arguments) are not retried or swallowed', async () => {
    const bad = server('a', [pay(1)]);
    bad.getAddressTransactions.mockRejectedValueOnce(new TypeError('address must be a Base58 Dogecoin address string'));
    await expect(new FallbackBackend([bad, server('b', [pay(1)])], agree()).getAddressTransactions('x')).rejects.toThrow(TypeError);
  });
});

describe('history agreement over real Esplora clients (mocked fetch)', () => {
  const body = (list: Transaction[]) =>
    JSON.stringify(list.map((t) => ({
      txid: t.txid, version: 1, locktime: 0,
      vin: t.inputs!.map((i) => ({ txid: i.txid, vout: i.vout, prevout: null, scriptsig: '51', is_coinbase: false, sequence: 1 })),
      vout: t.outputs.map((o) => ({ scriptpubkey: '76a9140102030405060708090a0b0c0d0e0f101112131488ac', scriptpubkey_asm: 'x', scriptpubkey_type: 'p2pkh', scriptpubkey_address: o.address, value: Number(o.valueKoinu) })),
      size: 1, weight: 4, fee: 0,
      status: t.status.confirmed ? { confirmed: true, block_height: t.status.blockHeight, block_hash: t.status.blockHash, block_time: t.status.blockTime } : { confirmed: false },
    })));
  const es = (name: string, list: Transaction[]) => {
    const f = mockFetch((c): Reply => (c.path.startsWith('/address/') ? { body: body(list) } : { status: 404, body: 'nope' }));
    return { f, b: new EsploraBackend({ baseUrl: 'https://' + name + '.example.com', fetch: f as any, name }) };
  };
  it('end to end: a server that hides the newest payment is outvoted', async () => {
    const liar = es('liar', [pay(1)]), h1 = es('h1', [pay(2), pay(1)]), h2 = es('h2', [pay(2), pay(1)]);
    const f = new FallbackBackend([liar.b, h1.b, h2.b], { ...agree(), verifyNetwork: false });
    expect((await f.getAddressTransactions(ADDR)).map((t) => t.txid)).toEqual([id(2), id(1)]);
  });
});
