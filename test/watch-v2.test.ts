import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EsploraLiteBackend, watchAddress, watchTransaction, type AddressWatchSource, type PollDetail, type Transaction, type TransactionWatchSource, type TxWatchEventMap, type WatchEventMap } from '../src/index';
import { ADDR, id, mockFetch } from './helpers';

const POLL = 10;
const TX = id('7');

const pay = (n: number, value: bigint, height?: number, hash = 'b1'): Transaction => ({
  txid: id(n),
  outputs: [{ index: 0, valueKoinu: value, address: ADDR }],
  status: height === undefined ? { confirmed: false } : { confirmed: true, blockHeight: height, blockHash: id(hash), blockTime: 2_000_000_000 },
});

class Chain implements AddressWatchSource, TransactionWatchSource {
  name = 'chain';
  capabilities = { getAddressTransactions: true, getTransaction: true, getTipHeight: true };
  txs: Transaction[] = [];
  byId = new Map<string, Transaction | null>();
  tip = 1000;
  fail: Error | undefined;
  historyCalls = 0;
  txCalls = 0;
  tipCalls = 0;
  signals: (AbortSignal | undefined)[] = [];
  hang = false;
  async getAddressTransactions(_a: string, o: { signal?: AbortSignal } = {}): Promise<Transaction[]> {
    this.historyCalls++;
    this.signals.push(o.signal);
    if (this.hang) return new Promise(() => undefined);
    if (this.fail) throw this.fail;
    return [...this.txs];
  }
  async getTransaction(txid: string, o: { signal?: AbortSignal } = {}): Promise<Transaction | null> {
    this.txCalls++;
    this.signals.push(o.signal);
    if (this.hang) return new Promise(() => undefined);
    if (this.fail) throw this.fail;
    return this.byId.get(txid) ?? this.txs.find((t) => t.txid === txid) ?? null;
  }
  async getTipHeight(): Promise<number> {
    this.tipCalls++;
    if (this.fail) throw this.fail;
    return this.tip;
  }
}

let be: Chain;
let cleanup: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  be = new Chain();
});
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  delete (globalThis as any).document;
  vi.useRealTimers();
});
const tick = async (s = POLL): Promise<void> => {
  await vi.advanceTimersByTimeAsync(s * 1000);
};

function addr(opts: Partial<Parameters<typeof watchAddress>[1]> = {}) {
  const w = watchAddress(be, { address: ADDR, pollSeconds: POLL, random: () => 0, ...opts });
  cleanup.push(() => w.stop());
  const log: { type: string; d: any }[] = [];
  for (const t of ['detected', 'confirmation', 'confirmed', 'reorged', 'error', 'poll'] as (keyof WatchEventMap)[]) w.on(t, (d) => log.push({ type: t, d }));
  return { w, log };
}
function txw(opts: Partial<Parameters<typeof watchTransaction>[1]> = {}) {
  const w = watchTransaction(be, { txid: TX, pollSeconds: POLL, random: () => 0, ...opts });
  cleanup.push(() => w.stop());
  const log: { type: string; d: any }[] = [];
  for (const t of ['seen', 'confirmation', 'confirmed', 'reorged', 'error', 'poll'] as (keyof TxWatchEventMap)[]) w.on(t, (d) => log.push({ type: t, d }));
  return { w, log };
}
const types = (log: { type: string }[]) => log.map((e) => e.type);
const only = (log: { type: string; d: any }[], t: string) => log.filter((e) => e.type === t).map((e) => e.d);

describe('poll event (address watcher)', () => {
  it('fires after every successful poll with a timestamp and duration, also when nothing changed', async () => {
    const { log } = addr();
    await tick(0);
    await tick(); await tick();
    const polls = only(log, 'poll') as PollDetail[];
    expect(polls).toHaveLength(3);
    expect(polls.map((p) => p.at)).toEqual([1_000_000, 1_010_000, 1_020_000]);
    expect(polls.every((p) => p.durationMs === 0)).toBe(true);
    expect(types(log)).toEqual(['poll', 'poll', 'poll']);
  });
  it('reports a real duration', async () => {
    be.getAddressTransactions = async () => {
      await new Promise((r) => setTimeout(r, 250));
      return [];
    };
    const { log } = addr();
    await tick(1);
    expect((only(log, 'poll')[0] as PollDetail).durationMs).toBe(250);
  });
  it('comes after the events that poll produced, and is not sent for a failed poll', async () => {
    const { log } = addr();
    await tick(0);
    be.txs = [pay(1, 100n)];
    await tick();
    expect(types(log)).toEqual(['poll', 'detected', 'poll']);
    be.fail = new Error('down');
    await tick();
    expect(types(log).filter((t) => t === 'poll')).toHaveLength(2);
    expect(types(log).filter((t) => t === 'error')).toHaveLength(1);
    be.fail = undefined;
    await tick(60);
    expect(types(log).filter((t) => t === 'poll').length).toBeGreaterThanOrEqual(3);
  });
  it('is still sent for the poll that triggered stopWhenConfirmed, then no more', async () => {
    be.txs = [pay(1, 100n, 995)];
    const { w, log } = addr({ stopWhenConfirmed: true });
    await tick(0);
    expect(types(log)).toEqual(['detected', 'confirmed', 'poll']);
    expect(w.getState().stopped).toBe(true);
    await tick(100);
    expect(types(log)).toHaveLength(3);
  });
  it('is not sent when the watcher is stopped mid-poll', async () => {
    be.hang = true;
    const { w, log } = addr();
    await tick(0);
    w.stop();
    await tick(100);
    expect(types(log)).toEqual([]);
    await expect(w.done).resolves.toBeUndefined();
  });
  it('works with a document stub (pause when hidden): no poll while hidden', async () => {
    const listeners: Record<string, () => void> = {};
    const doc = { hidden: true, addEventListener: (t: string, l: () => void) => (listeners[t] = l), removeEventListener: () => undefined };
    (globalThis as any).document = doc;
    const { log } = addr();
    await tick(30);
    expect(log).toEqual([]);
    doc.hidden = false;
    listeners.visibilitychange!();
    await tick(0);
    expect(types(log)).toEqual(['poll']);
  });
});

describe('backoff edge: maxBackoffSeconds no longer has to exceed pollSeconds', () => {
  const errors = (log: { type: string; d: any }[]) => only(log, 'error') as { consecutiveFailures: number; retryInMs: number }[];
  it('the DEFAULT cap is max(300, pollSeconds): a poll interval above 300 s no longer throws (0.1.0 threw RangeError)', async () => {
    be.fail = new Error('down');
    expect(() => addr({ pollSeconds: 600 })).not.toThrow();
    const { log } = addr({ pollSeconds: 600 });
    await tick(0);
    expect(errors(log)[0]!.retryInMs).toBe(600_000);
  });
  it('an explicit maxBackoffSeconds BELOW pollSeconds is accepted and raised to pollSeconds (retry never sooner than a normal poll)', async () => {
    be.fail = new Error('down');
    for (const random of [() => 0, () => 0.999999]) {
      const { w, log } = addr({ pollSeconds: 10, maxBackoffSeconds: 5, random });
      await tick(0);
      await tick(10); await tick(10);
      expect(errors(log).map((e) => e.retryInMs)).toEqual([10_000, 10_000, 10_000]);
      w.stop();
    }
  });
  it('the retry really happens 10 s after the failure with such a cap', async () => {
    be.fail = new Error('down');
    addr({ pollSeconds: 10, maxBackoffSeconds: 5 });
    await tick(0);
    expect(be.historyCalls).toBe(1);
    await tick(9.9);
    expect(be.historyCalls).toBe(1);
    await tick(0.2);
    expect(be.historyCalls).toBe(2);
  });
  it('a cap between 1x and 2x the interval is respected', async () => {
    be.fail = new Error('down');
    const { log } = addr({ pollSeconds: 10, maxBackoffSeconds: 15, random: () => 0.999999 });
    await tick(0);
    await tick(15); await tick(15);
    for (const e of errors(log)) {
      expect(e.retryInMs).toBeGreaterThanOrEqual(10_000);
      expect(e.retryInMs).toBeLessThanOrEqual(15_000);
    }
  });
  it('a larger cap still backs off exponentially, as before', async () => {
    be.fail = new Error('down');
    const { log } = addr({ pollSeconds: 10, maxBackoffSeconds: 100, random: () => 1 });
    await tick(0);
    for (let i = 0; i < 5; i++) await tick(100);
    expect(errors(log).map((e) => e.retryInMs).slice(0, 5)).toEqual([20_000, 40_000, 80_000, 100_000, 100_000]);
  });
  it('still rejects nonsense', () => {
    for (const maxBackoffSeconds of [0, -1, NaN, Infinity]) expect(() => addr({ maxBackoffSeconds })).toThrow(RangeError);
  });
  it('applies to the transaction watcher too', async () => {
    be.fail = new Error('down');
    const { log } = txw({ pollSeconds: 10, maxBackoffSeconds: 1 });
    await tick(0);
    expect(errors(log)[0]!.retryInMs).toBe(10_000);
    expect(() => txw({ pollSeconds: 600 })).not.toThrow();
  });
});

describe('watchTransaction (a payment the user SENT)', () => {
  it('stays quiet until the backend knows the transaction; then seen -> confirmation(s) -> confirmed once', async () => {
    const { log } = txw({ confirmations: 3 });
    await tick(0);
    await tick();
    expect(types(log)).toEqual(['poll', 'poll']);
    expect(be.tipCalls).toBe(0); // no tip needed while unknown or unconfirmed

    be.byId.set(TX, pay(7, 5n, undefined)); // in the mempool
    await tick();
    expect(types(log).slice(2)).toEqual(['seen', 'poll']);
    expect(only(log, 'seen')[0]).toMatchObject({ txid: TX, confirmations: 0 });
    expect(be.tipCalls).toBe(0);

    be.byId.set(TX, pay(7, 5n, 1000)); // 1 confirmation
    await tick();
    be.tip = 1001; await tick();
    be.tip = 1002; await tick();
    expect(only(log, 'confirmation').map((c) => c.confirmations)).toEqual([1, 2, 3]);
    expect(only(log, 'confirmed')).toEqual([{ txid: TX, confirmations: 3, blockHeight: 1000, blockHash: id('b1') }]);
    be.tip = 1010; await tick(); await tick();
    expect(types(log).filter((t) => t === 'confirmed')).toHaveLength(1);
    expect(types(log).filter((t) => t === 'confirmation')).toHaveLength(3);
  });
  it('already deep when watching starts: seen then confirmed, no confirmation events', async () => {
    be.byId.set(TX, pay(7, 5n, 990));
    const { w, log } = txw({ confirmations: 6 });
    await tick(0);
    expect(types(log)).toEqual(['seen', 'confirmed', 'poll']);
    expect(only(log, 'seen')[0].confirmations).toBe(11);
    expect(w.getState()).toMatchObject({ seen: true, confirmed: true, confirmations: 11, stopped: false });
  });
  it('stopWhenConfirmed stops after confirmed (and the poll event of that poll)', async () => {
    be.byId.set(TX, pay(7, 5n, 1000));
    const { w, log } = txw({ stopWhenConfirmed: true });
    await tick(0);
    expect(types(log)).toEqual(['seen', 'confirmed', 'poll']);
    expect(w.getState().stopped).toBe(true);
    const calls = be.txCalls;
    await tick(100);
    expect(be.txCalls).toBe(calls);
    await expect(w.done).resolves.toBeUndefined();
  });
  it('confirmations: 0 reports confirmed as soon as the transaction is seen (documented as unsafe)', async () => {
    be.byId.set(TX, pay(7, 5n));
    const { log } = txw({ confirmations: 0 });
    await tick(0);
    expect(types(log)).toEqual(['seen', 'confirmed', 'poll']);
  });

  describe('through a reorg', () => {
    it('block-changed: confirmations restart in the new block and confirmed fires again after it is deep enough', async () => {
      be.byId.set(TX, pay(7, 5n, 1000, 'b1'));
      const { w, log } = txw({ confirmations: 2 });
      await tick(0);
      be.tip = 1001; await tick();
      expect(only(log, 'confirmed')).toHaveLength(1);
      expect(w.getState().confirmed).toBe(true);

      // reorg: the chain now has a different block at 1001 containing the transaction; tip 1001
      be.byId.set(TX, pay(7, 5n, 1001, 'b2'));
      await tick();
      expect(only(log, 'reorged')).toEqual([{ txid: TX, reason: 'block-changed', previousConfirmations: 2, confirmations: 1 }]);
      expect(w.getState()).toMatchObject({ confirmed: false, confirmations: 1 });
      expect(only(log, 'confirmed')).toHaveLength(1); // not yet: only 1 deep in the new block

      be.tip = 1002; await tick();
      expect(only(log, 'confirmation').map((c) => c.confirmations)).toEqual([2, 2]); // old block reached 2, then the new block did
      expect(only(log, 'confirmed')).toHaveLength(2);
      expect(only(log, 'confirmed')[1]).toMatchObject({ confirmations: 2, blockHeight: 1001, blockHash: id('b2') });
    });
    it('goes back to unconfirmed (mempool) and is mined again', async () => {
      be.byId.set(TX, pay(7, 5n, 1000));
      const { w, log } = txw({ confirmations: 1 });
      await tick(0);
      expect(only(log, 'confirmed')).toHaveLength(1);
      be.byId.set(TX, pay(7, 5n, undefined));
      await tick();
      expect(only(log, 'reorged')).toEqual([{ txid: TX, reason: 'unconfirmed', previousConfirmations: 1, confirmations: 0 }]);
      expect(w.getState()).toMatchObject({ confirmed: false, seen: true, confirmations: 0 });
      be.byId.set(TX, pay(7, 5n, 1003, 'b9'));
      be.tip = 1003;
      await tick();
      expect(only(log, 'confirmed')).toHaveLength(2);
      expect(only(log, 'reorged')).toHaveLength(1);
    });
    it('disappeared: needs missingPolls (default 2) misses in a row; one lagging answer is not a reorg', async () => {
      be.byId.set(TX, pay(7, 5n, 1000));
      const { w, log } = txw({ confirmations: 1 });
      await tick(0);
      be.byId.set(TX, null);
      await tick();
      expect(only(log, 'reorged')).toEqual([]);
      be.byId.set(TX, pay(7, 5n, 1000)); // the lagging server caught up again
      await tick();
      be.byId.set(TX, null);
      await tick(); await tick();
      expect(only(log, 'reorged')).toEqual([{ txid: TX, reason: 'disappeared', previousConfirmations: 1, confirmations: 0 }]);
      expect(w.getState()).toMatchObject({ seen: false, confirmed: false, confirmations: 0 });
      // it comes back (re-broadcast): seen again, confirmed again
      be.byId.set(TX, pay(7, 5n, 1001, 'b3'));
      be.tip = 1001;
      await tick();
      expect(types(log).filter((t) => t === 'seen')).toHaveLength(2);
      expect(only(log, 'confirmed')).toHaveLength(2);
    });
    it('missingPolls: 1 reports a disappearance at once; never-seen transactions are never "disappeared"', async () => {
      const a = txw({ missingPolls: 1 });
      await tick(0); await tick(); await tick();
      expect(only(a.log, 'reorged')).toEqual([]);
      be.byId.set(TX, pay(7, 5n));
      await tick();
      be.byId.set(TX, null);
      await tick();
      expect(only(a.log, 'reorged')).toHaveLength(1);
    });
    it('a falling confirmation count in the SAME block is server lag, not a reorg', async () => {
      be.byId.set(TX, pay(7, 5n, 1000));
      be.tip = 1004;
      const { w, log } = txw({ confirmations: 3 });
      await tick(0);
      expect(w.getState().confirmations).toBe(5);
      be.tip = 1001; // a lagging server
      await tick();
      expect(only(log, 'reorged')).toEqual([]);
      expect(only(log, 'confirmed')).toHaveLength(1);
      expect(w.getState()).toMatchObject({ confirmed: true, confirmations: 2 });
    });
    it('without block hashes, a different block HEIGHT counts as block-changed', async () => {
      const noHash = (h: number): Transaction => ({ txid: TX, outputs: [], status: { confirmed: true, blockHeight: h } });
      be.byId.set(TX, noHash(1000));
      const { log } = txw();
      await tick(0);
      be.byId.set(TX, noHash(1002));
      be.tip = 1002;
      await tick();
      expect(only(log, 'reorged')[0]).toMatchObject({ reason: 'block-changed' });
    });
  });

  describe('errors, lifecycle, validation', () => {
    it('failures emit error with backoff and never poll events; recovery continues', async () => {
      be.fail = new Error('down');
      const { log } = txw();
      await tick(0);
      expect(types(log)).toEqual(['error']);
      expect(only(log, 'error')[0]).toMatchObject({ consecutiveFailures: 1, retryInMs: 10_000 });
      await tick(20);
      expect(only(log, 'error')[1]).toMatchObject({ consecutiveFailures: 2, retryInMs: 20_000 });
      be.fail = undefined;
      be.byId.set(TX, pay(7, 5n));
      await tick(40);
      expect(types(log).slice(2, 4)).toEqual(['seen', 'poll']); // recovered at the scheduled retry
    });
    it('a tip failure for a confirmed transaction is an error, not a silent 1 confirmation', async () => {
      be.byId.set(TX, pay(7, 5n, 1000));
      be.getTipHeight = async () => {
        throw new Error('tip down');
      };
      const { log } = txw();
      await tick(0);
      expect(types(log)).toEqual(['error']);
    });
    it('stop() aborts the request in flight and resolves done; an external signal does the same', async () => {
      be.hang = true;
      const ac = new AbortController();
      const { w } = txw({ signal: ac.signal });
      await tick(0);
      expect(be.signals[0]!.aborted).toBe(false);
      ac.abort();
      expect(be.signals[0]!.aborted).toBe(true);
      await expect(w.done).resolves.toBeUndefined();
      expect(w.getState().stopped).toBe(true);
      const pre = new AbortController();
      pre.abort();
      const { w: w2 } = txw({ signal: pre.signal });
      await tick(0);
      expect(w2.getState().stopped).toBe(true);
    });
    it('keeps exactly one timer per watcher and clears it on stop', async () => {
      const { w } = txw();
      await tick(0);
      expect(vi.getTimerCount()).toBe(1);
      w.stop();
      expect(vi.getTimerCount()).toBe(0);
    });
    it('validates options before doing anything', () => {
      expect(() => watchTransaction(be, { txid: 'nope' })).toThrow(TypeError);
      expect(() => watchTransaction(be, { txid: TX, confirmations: -1 })).toThrow(RangeError);
      expect(() => watchTransaction(be, { txid: TX, confirmations: 1.5 })).toThrow(RangeError);
      expect(() => watchTransaction(be, { txid: TX, missingPolls: 0 })).toThrow(RangeError);
      expect(() => watchTransaction(be, { txid: TX, pollSeconds: 0 })).toThrow(RangeError);
      expect(() => watchTransaction({ ...be, capabilities: { getTransaction: false } } as any, { txid: TX })).toThrow(/cannot/);
      expect(vi.getTimerCount()).toBe(0);
      expect(be.txCalls).toBe(0);
    });
    it('accepts an upper-case txid', async () => {
      be.byId.set(TX, pay(7, 5n));
      const { log } = txw({ txid: TX.toUpperCase() });
      await tick(0);
      expect(types(log)[0]).toBe('seen');
    });
  });
});

describe('watching with the lite Esplora client (mocked fetch)', () => {
  const body = JSON.stringify([
    {
      txid: id(1), version: 1, locktime: 0,
      vin: [{ txid: id(2), vout: 0, prevout: null, scriptsig: '51', is_coinbase: false, sequence: 1 }],
      vout: [{ scriptpubkey: '76a9140102030405060708090a0b0c0d0e0f101112131488ac', scriptpubkey_asm: 'x', scriptpubkey_type: 'p2pkh', scriptpubkey_address: ADDR, value: 300 }],
      size: 1, weight: 4, fee: 0, status: { confirmed: true, block_height: 998, block_hash: id('b'), block_time: 2_000_000_000 },
    },
  ]);
  it('detects and confirms a payment and reports polls', async () => {
    const f = mockFetch((c) => (c.path === '/blocks/tip/height' ? { body: '1000' } : { body }));
    const lite = new EsploraLiteBackend({ baseUrl: 'https://x.example.com', fetch: f as any });
    const w = watchAddress(lite, { address: ADDR, pollSeconds: POLL, minAmountKoinu: 300n, confirmations: 3, random: () => 0 });
    cleanup.push(() => w.stop());
    const seen: string[] = [];
    for (const t of ['detected', 'confirmed', 'poll'] as const) w.on(t, () => seen.push(t));
    await tick(0);
    expect(seen).toEqual(['detected', 'confirmed', 'poll']);
    expect(f.calls.map((c) => c.path)).toEqual([`/address/${ADDR}/txs`, '/blocks/tip/height']);
  });
  it('watchTransaction accepts it too', async () => {
    const f = mockFetch((c) => (c.path === '/blocks/tip/height' ? { body: '1000' } : { status: 404, body: 'Transaction not found' }));
    const lite = new EsploraLiteBackend({ baseUrl: 'https://x.example.com', fetch: f as any });
    const w = watchTransaction(lite, { txid: TX, pollSeconds: POLL, random: () => 0 });
    cleanup.push(() => w.stop());
    const seen: string[] = [];
    w.on('poll', () => seen.push('poll'));
    await tick(0);
    expect(seen).toEqual(['poll']);
  });
});
