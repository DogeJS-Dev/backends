import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendError, watchAddress, type AddressWatcher, type BackendCapabilities, type ChainBackend, type Transaction, type WatchEventMap } from '../src/index';
import { ADDR, OTHER, id } from './helpers';

class Fake implements ChainBackend {
  name = 'fake';
  capabilities: BackendCapabilities = {
    getTipHeight: true, getAddressUtxos: true, getAddressTransactions: true, getTransaction: true, getRawTransaction: true, broadcastTransaction: true, getFeeEstimates: true,
  };
  txs: Transaction[] = [];
  tip = 1000;
  fail: Error | undefined;
  lookup = new Map<string, Transaction | null>();
  historyCalls: number[] = [];
  signals: (AbortSignal | undefined)[] = [];
  hang = false;
  async getAddressTransactions(_a: string, o: { signal?: AbortSignal; limit?: number } = {}): Promise<Transaction[]> {
    this.historyCalls.push(Date.now());
    this.signals.push(o.signal);
    if (this.hang) return new Promise(() => undefined);
    if (this.fail) throw this.fail;
    return [...this.txs];
  }
  async getTipHeight(): Promise<number> {
    if (this.fail) throw this.fail;
    return this.tip;
  }
  async getTransaction(txid: string): Promise<Transaction | null> {
    return this.lookup.has(txid) ? (this.lookup.get(txid) as Transaction | null) : (this.txs.find((t) => t.txid === txid) ?? null);
  }
  async getAddressUtxos(): Promise<never[]> { return []; }
  async getRawTransaction(): Promise<null> { return null; }
  async broadcastTransaction(): Promise<string> { return ''; }
  async getFeeEstimates(): Promise<{ koinuPerKb: {} }> { return { koinuPerKb: {} }; }
}

const pay = (n: number | string, outs: [string, bigint][], height?: number, hash = 'b1', time = 2_000_000_000): Transaction => ({
  txid: id(n),
  outputs: outs.map(([address, valueKoinu], index) => ({ index, valueKoinu, address })),
  status: height === undefined ? { confirmed: false } : { confirmed: true, blockHeight: height, blockHash: id(hash), blockTime: time },
});

const POLL = 10; // seconds
let be: Fake;
let w: AddressWatcher | undefined;
let log: { type: string; d: any }[];

function start(opts: Partial<Parameters<typeof watchAddress>[1]> = {}, backend: ChainBackend = be): AddressWatcher {
  w = watchAddress(backend, { address: ADDR, pollSeconds: POLL, random: () => 0, ...opts });
  for (const t of ['detected', 'confirmation', 'confirmed', 'reorged', 'error'] as (keyof WatchEventMap)[]) w.on(t, (d) => log.push({ type: t, d }));
  return w;
}
const tick = async (seconds = POLL): Promise<void> => {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
};
const types = () => log.map((e) => e.type);
const of = (t: string) => log.filter((e) => e.type === t).map((e) => e.d);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  be = new Fake();
  log = [];
  w = undefined;
});
afterEach(() => {
  w?.stop();
  delete (globalThis as any).document;
  vi.useRealTimers();
});

describe('lifecycle', () => {
  it('waiting -> detected (mempool) -> confirmation(s) -> confirmed, never double-reporting', async () => {
    start({ confirmations: 3, minAmountKoinu: 100n });
    await tick(0);
    expect(log).toEqual([]); // first poll saw nothing

    be.txs = [pay(1, [[ADDR, 100n]])];
    await tick();
    expect(types()).toEqual(['detected']);
    expect(of('detected')[0]).toMatchObject({ txid: id(1), amountKoinu: 100n, confirmations: 0, totalKoinu: 100n, satisfied: true });

    await tick(); await tick(); // still unconfirmed: nothing new
    expect(types()).toEqual(['detected']);

    be.txs = [pay(1, [[ADDR, 100n]], 1000)]; // 1 confirmation
    await tick();
    be.tip = 1001; await tick(); // 2
    be.tip = 1002; await tick(); // 3
    expect(of('confirmation').map((c) => c.confirmations)).toEqual([1, 2, 3]);
    expect(types().filter((t) => t === 'confirmed')).toHaveLength(1);
    expect(of('confirmed')[0]).toMatchObject({ txid: id(1), txids: [id(1)], amountKoinu: 100n, confirmations: 3 });

    // more polls and more confirmations: no further events
    const before = log.length;
    be.tip = 1010; await tick(); await tick(); await tick();
    expect(log.length).toBe(before);
    expect(w!.getState()).toMatchObject({ confirmed: true, totalKoinu: 100n, payments: [{ txid: id(1), confirmations: 11 }] });
  });

  it('a payment already confirmed when watching starts reports detected with its depth, then confirmed', async () => {
    be.txs = [pay(1, [[ADDR, 500n]], 995)];
    start({ confirmations: 6 });
    await tick(0);
    expect(of('detected')[0]).toMatchObject({ confirmations: 6 });
    expect(types()).toEqual(['detected', 'confirmed']);
  });

  it('confirmations: 0 treats a mempool payment as enough (documented as unsafe)', async () => {
    be.txs = [pay(1, [[ADDR, 5n]])];
    start({ confirmations: 0 });
    await tick(0);
    expect(types()).toEqual(['detected', 'confirmed']);
  });

  it('sums all outputs to the address within one tx and ignores other addresses', async () => {
    be.txs = [pay(1, [[ADDR, 30n], [OTHER, 999n], [ADDR, 70n]], 1000)];
    start({ minAmountKoinu: 100n });
    await tick(0);
    expect(of('detected')[0].amountKoinu).toBe(100n);
    expect(types()).toContain('confirmed');
  });

  it('ignores transactions that pay nothing to the address', async () => {
    be.txs = [pay(1, [[OTHER, 100n]], 1000)];
    start();
    await tick(0);
    expect(log).toEqual([]);
  });

  it('exposes `done` and supports addEventListener with typed detail', async () => {
    const got: any[] = [];
    be.txs = [pay(1, [[ADDR, 1n]], 1000)];
    watchAddress(be, { address: ADDR, pollSeconds: POLL, random: () => 0 }).addEventListener('detected', (e: any) => got.push(e.detail.txid));
    await tick(0);
    expect(got).toEqual([id(1)]);
  });
});

describe('underpayment and split payments', () => {
  it('underpayment is detected with satisfied:false and never confirmed', async () => {
    be.txs = [pay(1, [[ADDR, 40n]], 990)];
    start({ minAmountKoinu: 100n });
    await tick(0);
    expect(of('detected')[0]).toMatchObject({ amountKoinu: 40n, totalKoinu: 40n, satisfied: false });
    await tick(); await tick();
    expect(types()).toEqual(['detected']);
  });

  it('a top-up payment completes it: totals add up across transactions', async () => {
    be.txs = [pay(1, [[ADDR, 40n]], 990)];
    start({ minAmountKoinu: 100n });
    await tick(0);
    be.txs = [pay(2, [[ADDR, 60n]]), pay(1, [[ADDR, 40n]], 990)];
    await tick();
    expect(of('detected')[1]).toMatchObject({ txid: id(2), amountKoinu: 60n, totalKoinu: 100n, satisfied: true });
    expect(types()).not.toContain('confirmed'); // second payment not yet confirmed
    be.txs = [pay(2, [[ADDR, 60n]], 1000), pay(1, [[ADDR, 40n]], 990)];
    await tick();
    expect(of('confirmed')).toHaveLength(1);
    expect(of('confirmed')[0]).toMatchObject({ amountKoinu: 100n, txid: id(2) });
    expect(of('confirmed')[0].txids.sort()).toEqual([id(1), id(2)].sort());
  });

  it('split payments that arrive in the same poll are each reported once', async () => {
    be.txs = [pay(2, [[ADDR, 50n]], 1000), pay(1, [[ADDR, 50n]], 999)];
    start({ minAmountKoinu: 100n });
    await tick(0);
    expect(of('detected')).toHaveLength(2);
    expect(of('detected').every((d) => d.totalKoinu === 100n && d.satisfied)).toBe(true);
    expect(of('confirmed')).toHaveLength(1);
  });

  it('a later extra payment (overpay / second payment) is detected but does not repeat `confirmed`', async () => {
    be.txs = [pay(1, [[ADDR, 100n]], 990)];
    start({ minAmountKoinu: 100n });
    await tick(0);
    be.txs = [pay(2, [[ADDR, 25n]], 1000), pay(1, [[ADDR, 100n]], 990)];
    await tick();
    expect(types()).toEqual(['detected', 'confirmed', 'detected']);
  });

  it('`since` ignores old confirmed payments but not unconfirmed ones', async () => {
    be.txs = [pay(3, [[ADDR, 100n]]), pay(1, [[ADDR, 100n]], 990, 'b1', 1_000), pay(2, [[ADDR, 100n]], 990, 'b1', 3_000)];
    start({ since: 2_000 });
    await tick(0);
    expect(of('detected').map((d) => d.txid).sort()).toEqual([id(2), id(3)].sort());
  });
});

describe('reorgs', () => {
  it('confirmed payment goes back to the mempool: reorged(unconfirmed), then re-confirms and `confirmed` can fire again', async () => {
    be.txs = [pay(1, [[ADDR, 100n]], 1000)];
    start({ minAmountKoinu: 100n });
    await tick(0);
    expect(types()).toEqual(['detected', 'confirmed']);
    be.txs = [pay(1, [[ADDR, 100n]])];
    await tick();
    expect(of('reorged')[0]).toMatchObject({ txid: id(1), reason: 'unconfirmed', previousConfirmations: 1, confirmations: 0, amountKoinu: 100n });
    expect(w!.getState().confirmed).toBe(false);
    be.tip = 1001;
    be.txs = [pay(1, [[ADDR, 100n]], 1001, 'b2')];
    await tick();
    expect(types()).toEqual(['detected', 'confirmed', 'reorged', 'confirmation', 'confirmed']);
    expect(of('detected')).toHaveLength(1); // same tx is not re-detected
  });

  it('mined in a different block: reorged(block-changed)', async () => {
    be.txs = [pay(1, [[ADDR, 100n]], 1000, 'b1')];
    start({ confirmations: 2 });
    await tick(0);
    be.txs = [pay(1, [[ADDR, 100n]], 1000, 'b2')];
    await tick();
    expect(of('reorged')[0]).toMatchObject({ reason: 'block-changed' });
  });

  it('block-changed is detected by height when hashes are unavailable', async () => {
    const noHash = (h: number): Transaction => ({ ...pay(1, [[ADDR, 100n]], h), status: { confirmed: true, blockHeight: h } });
    be.txs = [noHash(1000)];
    start({ confirmations: 2 });
    await tick(0);
    be.txs = [noHash(999)];
    await tick();
    expect(of('reorged')[0]).toMatchObject({ reason: 'block-changed' });
  });

  it('a payment that vanishes (lookup says unknown) is reorged(disappeared), and is detected again if it returns', async () => {
    be.txs = [pay(1, [[ADDR, 100n]])];
    start({ minAmountKoinu: 100n, confirmations: 1 });
    await tick(0);
    be.txs = [];
    be.lookup.set(id(1), null);
    await tick();
    expect(of('reorged')[0]).toMatchObject({ txid: id(1), reason: 'disappeared', amountKoinu: 100n });
    expect(w!.getState().payments).toEqual([]);
    be.lookup.clear();
    be.txs = [pay(1, [[ADDR, 100n]])];
    await tick();
    expect(types()).toEqual(['detected', 'reorged', 'detected']);
  });

  it('confirmed payment that vanishes takes `confirmed` back', async () => {
    be.txs = [pay(1, [[ADDR, 100n]], 1000)];
    start({ minAmountKoinu: 100n });
    await tick(0);
    be.txs = [];
    be.lookup.set(id(1), null);
    await tick();
    expect(types()).toEqual(['detected', 'confirmed', 'reorged']);
    expect(w!.getState().confirmed).toBe(false);
  });

  it('a payment that merely fell out of the history window is NOT a reorg when getTransaction still finds it', async () => {
    be.txs = [pay(1, [[ADDR, 100n]], 900)];
    start({ minAmountKoinu: 100n });
    await tick(0);
    const old = pay(1, [[ADDR, 100n]], 900);
    be.txs = []; // window moved on
    be.lookup.set(id(1), old);
    await tick(); await tick();
    expect(types()).toEqual(['detected', 'confirmed']);
    expect(w!.getState().payments).toHaveLength(1);
  });

  it('without getTransaction, disappearance needs two consecutive misses', async () => {
    be.capabilities = { ...be.capabilities, getTransaction: false };
    be.txs = [pay(1, [[ADDR, 100n]])];
    start({ confirmations: 1 });
    await tick(0);
    be.txs = [];
    await tick();
    expect(of('reorged')).toHaveLength(0);
    be.txs = [pay(1, [[ADDR, 100n]])]; // came back: counter resets
    await tick();
    be.txs = [];
    await tick();
    expect(of('reorged')).toHaveLength(0);
    await tick();
    expect(of('reorged')).toHaveLength(1);
  });

  it('a lower confirmation count with the same block is server lag, not a reorg, and does not flap `confirmed`', async () => {
    be.txs = [pay(1, [[ADDR, 100n]], 1000)];
    be.tip = 1002; // 3 confs
    start({ confirmations: 3, minAmountKoinu: 100n });
    await tick(0);
    expect(types()).toEqual(['detected', 'confirmed']);
    be.tip = 1000; // a lagging server
    await tick();
    be.tip = 1002;
    await tick();
    expect(types()).toEqual(['detected', 'confirmed']);
  });
});

describe('failures, backoff and jitter', () => {
  it('emits error events and backs off exponentially up to the cap, then resets after success', async () => {
    be.fail = new BackendError('NETWORK', 'down');
    start({ pollSeconds: 10, maxBackoffSeconds: 100, random: () => 1 }); // random=1 -> top of the jitter range
    await tick(0);
    expect(of('error')[0]).toMatchObject({ consecutiveFailures: 1, retryInMs: 20_000 });
    await tick(20); expect(of('error')[1]).toMatchObject({ consecutiveFailures: 2, retryInMs: 40_000 });
    await tick(40); expect(of('error')[2]).toMatchObject({ consecutiveFailures: 3, retryInMs: 80_000 });
    await tick(80); expect(of('error')[3]).toMatchObject({ consecutiveFailures: 4, retryInMs: 100_000 }); // capped
    await tick(100); expect(of('error')[4]).toMatchObject({ consecutiveFailures: 5, retryInMs: 100_000 });
    expect(of('error')[0].error).toBeInstanceOf(BackendError);
    // actual poll times follow the schedule
    expect(be.historyCalls).toEqual([0, 20_000, 60_000, 140_000, 240_000]);
    be.fail = undefined;
    await tick(100);
    const n = be.historyCalls.length;
    await tick(11); // 10 s + 10% jitter (random=1)
    expect(be.historyCalls.length).toBe(n + 1); // back to normal 10 s cadence
    expect(of('error')).toHaveLength(5);
  });

  it('jitter keeps the retry delay within [exp/2, exp]', async () => {
    be.fail = new Error('x');
    for (const r of [0, 0.5, 0.999]) {
      log = [];
      w?.stop();
      start({ pollSeconds: 10, random: () => r });
      await tick(0);
      const ms = of('error')[0].retryInMs;
      expect(ms).toBeGreaterThanOrEqual(10_000);
      expect(ms).toBeLessThanOrEqual(20_000);
    }
  });

  it('normal polling uses pollSeconds plus up to 10% jitter', async () => {
    start({ pollSeconds: 10, random: () => 0.5 });
    await tick(0);
    await tick(10.4);
    expect(be.historyCalls).toHaveLength(1);
    await tick(0.7);
    expect(be.historyCalls).toEqual([0, 10_500]);
  });

  it('a failing getTipHeight (confirmed payment) is also a failure, and polling resumes', async () => {
    be.txs = [pay(1, [[ADDR, 100n]], 1000)];
    const tipFail = vi.spyOn(be, 'getTipHeight').mockRejectedValueOnce(new BackendError('TIMEOUT', 'slow'));
    start();
    await tick(0);
    expect(of('error')).toHaveLength(1);
    await tick(10); // random=0: retry after exp/2 = 10 s
    expect(tipFail).toHaveBeenCalledTimes(2);
    expect(types()).toContain('detected');
  });

  it('errors do not disturb tracked state', async () => {
    be.txs = [pay(1, [[ADDR, 100n]], 1000)];
    start({ minAmountKoinu: 100n });
    await tick(0);
    be.fail = new Error('x');
    await tick(); await tick(30);
    be.fail = undefined;
    await tick(60);
    expect(types().filter((t) => t === 'detected' || t === 'confirmed' || t === 'reorged')).toEqual(['detected', 'confirmed']);
  });
});

describe('stop, signal, visibility', () => {
  it('stop() halts polling, aborts the request in flight, resolves done and is idempotent', async () => {
    start();
    await tick(0);
    expect(be.historyCalls).toHaveLength(1);
    w!.stop();
    w!.stop();
    await tick(1000);
    expect(be.historyCalls).toHaveLength(1);
    await expect(w!.done).resolves.toBeUndefined();
    expect(w!.getState().stopped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(be.signals[0]!.aborted).toBe(true);
  });

  it('stopping during an in-flight request discards its result and emits nothing', async () => {
    be.hang = true;
    start();
    await tick(0);
    expect(be.signals[0]!.aborted).toBe(false);
    be.txs = [pay(1, [[ADDR, 100n]], 1000)];
    w!.stop();
    expect(be.signals[0]!.aborted).toBe(true);
    await tick(100);
    expect(log).toEqual([]);
  });

  it('a failure after stop() is not reported', async () => {
    const slow = new Fake();
    slow.getAddressTransactions = () => new Promise((_r, rej) => setTimeout(() => rej(new Error('late')), 5_000));
    start({}, slow);
    await tick(1);
    w!.stop();
    await tick(10);
    expect(log).toEqual([]);
  });

  it('AbortSignal option stops the watcher; an already aborted signal never polls', async () => {
    const ac = new AbortController();
    start({ signal: ac.signal });
    await tick(0);
    ac.abort();
    await tick(100);
    expect(be.historyCalls).toHaveLength(1);
    expect(w!.getState().stopped).toBe(true);
    const done = ac.signal;
    const w2 = watchAddress(be, { address: ADDR, signal: done });
    await tick(100);
    expect(be.historyCalls).toHaveLength(1);
    await expect(w2.done).resolves.toBeUndefined();
  });

  it('stopWhenConfirmed stops right after `confirmed`', async () => {
    be.txs = [pay(1, [[ADDR, 100n]], 1000)];
    start({ stopWhenConfirmed: true });
    await tick(0);
    expect(types()).toEqual(['detected', 'confirmed']);
    expect(w!.getState().stopped).toBe(true);
    await tick(100);
    expect(be.historyCalls).toHaveLength(1);
  });

  it('on() returns an unsubscribe function', async () => {
    const seen: string[] = [];
    be.txs = [pay(1, [[ADDR, 1n]])];
    const ww = watchAddress(be, { address: ADDR, pollSeconds: POLL, random: () => 0 });
    const off = ww.on('detected', (d) => seen.push(d.txid));
    off();
    await tick(0);
    expect(seen).toEqual([]);
    ww.stop();
  });

  it('pauses while document.hidden and polls immediately when the tab becomes visible', async () => {
    const doc = Object.assign(new EventTarget(), { hidden: true });
    (globalThis as any).document = doc;
    start();
    await tick(100);
    expect(be.historyCalls).toHaveLength(0);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await tick(0);
    expect(be.historyCalls).toEqual([100_000]);
    await tick(POLL);
    expect(be.historyCalls).toHaveLength(2);
  });

  it('stops polling when hidden mid-run, resumes on visibility, and removes its listener on stop()', async () => {
    const doc = Object.assign(new EventTarget(), { hidden: false });
    (globalThis as any).document = doc;
    const spy = vi.spyOn(doc, 'removeEventListener');
    start();
    await tick(0);
    await tick(POLL);
    expect(be.historyCalls).toHaveLength(2);
    doc.hidden = true;
    await tick(POLL * 5);
    expect(be.historyCalls).toHaveLength(2);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await tick(0);
    expect(be.historyCalls).toHaveLength(3);
    w!.stop();
    expect(spy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });

  it('pauseWhenHidden:false ignores document.hidden', async () => {
    (globalThis as any).document = Object.assign(new EventTarget(), { hidden: true });
    start({ pauseWhenHidden: false });
    await tick(0);
    expect(be.historyCalls).toHaveLength(1);
  });
});

describe('option validation', () => {
  it('rejects bad options and backends without address history', () => {
    const bad: Partial<Parameters<typeof watchAddress>[1]>[] = [
      { minAmountKoinu: 0n }, { minAmountKoinu: 5 as any }, { confirmations: -1 }, { confirmations: 1.5 }, { pollSeconds: 0 }, { pollSeconds: NaN },
      { maxBackoffSeconds: 0 }, { maxBackoffSeconds: NaN }, { since: NaN },
      // 0.2.0: { pollSeconds: 10, maxBackoffSeconds: 5 } is now ACCEPTED (it used to throw); see the backoff tests below.
    ];
    for (const o of bad) expect(() => watchAddress(be, { address: ADDR, ...o })).toThrow(RangeError);
    expect(() => watchAddress(be, { address: 'nope' })).toThrow(TypeError);
    const core = new Fake();
    core.capabilities = { ...core.capabilities, getAddressTransactions: false };
    expect(() => watchAddress(core, { address: ADDR })).toThrow(/no address index/);
  });
});
