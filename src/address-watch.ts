import { confirmationsOf, Poller, resolvePolling, type ErrorDetail, type PollDetail, type PollOptions } from './poller.js';
import type { BackendCapabilities, RequestOptions, Transaction, AddressTransactionsOptions } from './types.js';
import { assertAddress } from './validate.js';

export { WatchEvent } from './poller.js';
export type { ErrorDetail, PollDetail } from './poller.js';

/**
 * What the address watcher needs from a backend. Every `ChainBackend` fits, and so does the small
 * `EsploraLiteBackend` from `@dogejs/backends/lite`.
 */
export interface AddressWatchSource {
  readonly name: string;
  readonly capabilities: Partial<BackendCapabilities>;
  getAddressTransactions(address: string, opts?: AddressTransactionsOptions): Promise<Transaction[]>;
  getTipHeight(opts?: RequestOptions): Promise<number>;
  /** Used to confirm that a payment that left the history window really disappeared. Optional. */
  getTransaction?(txid: string, opts?: RequestOptions): Promise<Transaction | null>;
}

/**
 * Client-side payment detection. This is a CONVENIENCE for showing status in a page. It trusts whatever
 * backend it is given and runs in a browser tab the visitor controls, so it must never be the only
 * check before releasing goods of real value: confirm on the server side (your own node) as well.
 */

export interface WatchOptions extends PollOptions {
  address: string;
  /** Total koinu that must arrive (summed over all payments to the address) before `confirmed`. Default 1n. */
  minAmountKoinu?: bigint;
  /** Confirmations a payment needs to count towards `confirmed`. Default 1. 0 accepts unconfirmed payments (unsafe). */
  confirmations?: number;
  /** Ignore confirmed transactions whose block time is before this unix time (seconds). Unconfirmed ones are always seen. */
  since?: number;
  /** How many recent transactions to read per poll. Default 50. */
  historyLimit?: number;
  /** Call stop() right after the first `confirmed` event. Default false. */
  stopWhenConfirmed?: boolean;
}

/**
 * Why a watcher reports a reorg: the transaction `disappeared`, went back to `unconfirmed`, or its
 * block changed (`block-changed`).
 */
export type ReorgReason = 'disappeared' | 'unconfirmed' | 'block-changed';

/** Payload of the address watcher's `detected` event: a new payment (amount in koinu) and the running total. */
export interface DetectedDetail {
  txid: string;
  /** Koinu this transaction pays to the address (all its outputs to the address summed). */
  amountKoinu: bigint;
  confirmations: number;
  /** Sum over all currently tracked payments, including this one. */
  totalKoinu: bigint;
  /** totalKoinu >= minAmountKoinu (counting unconfirmed payments). False means underpayment so far. */
  satisfied: boolean;
  transaction: Transaction;
}
/**
 * Payload of the address watcher's `confirmation` event: the payment and its current confirmation
 * count (amount in koinu).
 */
export interface ConfirmationDetail {
  txid: string;
  amountKoinu: bigint;
  confirmations: number;
}
/**
 * Payload of the address watcher's `confirmed` event: the payments that satisfied the requirement
 * and their total in koinu.
 */
export interface ConfirmedDetail {
  /** The payment that completed the requirement (the one with the fewest confirmations). */
  txid: string;
  /** Every payment counted. */
  txids: string[];
  /** Total koinu of the counted payments. */
  amountKoinu: bigint;
  confirmations: number;
}
/**
 * Payload of the address watcher's `reorged` event: a payment that was lost or moved, why, and its
 * confirmations before and after.
 */
export interface ReorgedDetail {
  txid: string;
  reason: ReorgReason;
  amountKoinu: bigint;
  previousConfirmations: number;
  confirmations: number;
}

/** The events of an address watcher and their payloads: detected, confirmation, confirmed, reorged, poll, error. */
export interface WatchEventMap {
  detected: DetectedDetail;
  confirmation: ConfirmationDetail;
  confirmed: ConfirmedDetail;
  reorged: ReorgedDetail;
  /** After every successful poll, also when nothing changed: use it for "last checked". */
  poll: PollDetail;
  error: ErrorDetail;
}

/** Snapshot of an address watcher: the tracked payments (koinu), their total and whether the requirement is met. */
export interface WatchState {
  address: string;
  stopped: boolean;
  /** True after `confirmed` fired and until a reorg takes it back. */
  confirmed: boolean;
  totalKoinu: bigint;
  payments: { txid: string; amountKoinu: bigint; confirmations: number }[];
}

interface Tracked {
  amount: bigint;
  /** Latest observed. */
  confirmations: number;
  /** Highest since last reorg; used for decisions so a lagging server cannot flap the state. */
  depth: number;
  blockHash: string | undefined;
  blockHeight: number | undefined;
  missing: number;
}

interface Sight {
  amount: bigint;
  confirmations: number;
  blockHash: string | undefined;
  blockHeight: number | undefined;
  tx: Transaction;
}

/**
 * Polls `backend.getAddressTransactions` and emits events. EventTarget based: use `on()` (returns an
 * unsubscribe function) or `addEventListener` (events are {@link WatchEvent} with a typed `detail`).
 *
 * Semantics:
 *  - Payments are cumulative: all transactions paying the address are tracked; `confirmed` fires once
 *    when the sum of payments with enough confirmations reaches `minAmountKoinu`. Underpayments emit
 *    `detected` with `satisfied: false` and never `confirmed` until topped up.
 *  - Each txid is reported by `detected` once while it stays known. The first `confirmation` event for a
 *    payment comes when its depth grows after detection (its depth at detection is in `detected`).
 *  - `reorged`: a known payment vanished (checked with getTransaction when supported, otherwise missing
 *    for 2 polls), went back to unconfirmed, or moved to a different block. State then resets for that
 *    payment: `confirmed` can fire again, and a re-appearing txid is `detected` again. A pure drop in
 *    the confirmation count with the same block is treated as server lag, not as a reorg.
 *  - A tx older than `historyLimit` newer ones can fall out of the history window; use a backend with
 *    getTransaction so that is not mistaken for a disappearance.
 */
export class AddressWatcher extends Poller<WatchEventMap> {
  private readonly tracked = new Map<string, Tracked>();
  private readonly o: ResolvedAddressOptions;
  private confirmedFired = false;

  constructor(private readonly backend: AddressWatchSource, options: WatchOptions) {
    super(resolvePolling(options));
    this.o = resolveAddressOptions(backend, options);
    this.begin(options.signal);
  }

  getState(): WatchState {
    let total = 0n;
    const payments = [...this.tracked].map(([txid, t]) => {
      total += t.amount;
      return { txid, amountKoinu: t.amount, confirmations: t.confirmations };
    });
    return { address: this.o.address, stopped: this.stopped, confirmed: this.confirmedFired, totalKoinu: total, payments };
  }

  protected async poll(signal: AbortSignal): Promise<boolean> {
    const { address } = this.o;
    const txs = await this.backend.getAddressTransactions(address, { limit: this.o.historyLimit, signal });
    if (this.stopped) return false;
    const current = new Map<string, Sight>();
    for (const tx of txs) {
      if (current.has(tx.txid)) continue;
      const amount = sumTo(tx, address);
      if (amount === 0n) continue;
      if (this.o.since !== undefined && tx.status.confirmed && (tx.status.blockTime ?? 0) < this.o.since) continue;
      current.set(tx.txid, { amount, confirmations: 0, blockHash: undefined, blockHeight: undefined, tx });
    }
    // Tracked payments that left the history window: verify before calling them gone.
    const missing: string[] = [];
    for (const txid of this.tracked.keys()) if (!current.has(txid)) missing.push(txid);
    const gone: string[] = [];
    for (const txid of missing) {
      const t = this.tracked.get(txid) as Tracked;
      if (this.backend.capabilities.getTransaction && this.backend.getTransaction) {
        const found = await this.backend.getTransaction(txid, { signal });
        if (this.stopped) return false;
        if (found === null) gone.push(txid);
        else {
          const amount = sumTo(found, address);
          if (amount > 0n) current.set(txid, { amount, confirmations: 0, blockHash: undefined, blockHeight: undefined, tx: found });
          else gone.push(txid);
        }
      } else if (++t.missing >= 2) gone.push(txid);
    }
    const needTip = [...current.values()].some((s) => s.tx.status.confirmed);
    const tip = needTip ? await this.backend.getTipHeight({ signal }) : undefined;
    if (this.stopped) return false;
    for (const s of current.values()) {
      const st = s.tx.status;
      s.blockHash = st.blockHash;
      s.blockHeight = st.blockHeight;
      s.confirmations = confirmationsOf(st, tip);
    }

    const target = this.o.confirmations;
    const reorgs: ReorgedDetail[] = [];
    const confs: ConfirmationDetail[] = [];
    const detected: string[] = [];
    for (const txid of gone) {
      const t = this.tracked.get(txid) as Tracked;
      reorgs.push({ txid, reason: 'disappeared', amountKoinu: t.amount, previousConfirmations: t.confirmations, confirmations: 0 });
      this.tracked.delete(txid);
    }
    for (const [txid, cur] of current) {
      const prev = this.tracked.get(txid);
      if (!prev) {
        this.tracked.set(txid, { amount: cur.amount, confirmations: cur.confirmations, depth: cur.confirmations, blockHash: cur.blockHash, blockHeight: cur.blockHeight, missing: 0 });
        detected.push(txid);
        continue;
      }
      prev.missing = 0;
      let reason: ReorgReason | undefined;
      if (prev.confirmations > 0 || prev.depth > 0) {
        if (cur.confirmations === 0) reason = 'unconfirmed';
        else if (prev.blockHash !== undefined && cur.blockHash !== undefined) {
          if (prev.blockHash !== cur.blockHash) reason = 'block-changed';
        } else if (prev.blockHeight !== undefined && cur.blockHeight !== undefined && prev.blockHeight !== cur.blockHeight) reason = 'block-changed';
      }
      if (reason) {
        reorgs.push({ txid, reason, amountKoinu: prev.amount, previousConfirmations: prev.confirmations, confirmations: cur.confirmations });
        prev.depth = cur.confirmations;
      } else if (cur.confirmations > prev.depth) {
        if (prev.depth < target) confs.push({ txid, amountKoinu: cur.amount, confirmations: cur.confirmations });
        prev.depth = cur.confirmations;
      }
      prev.amount = cur.amount;
      prev.confirmations = cur.confirmations;
      prev.blockHash = cur.blockHash ?? prev.blockHash;
      prev.blockHeight = cur.blockHeight ?? prev.blockHeight;
      if (reason) {
        prev.blockHash = cur.blockHash;
        prev.blockHeight = cur.blockHeight;
      }
    }

    // Aggregate state after all updates.
    let total = 0n;
    const counted: [string, Tracked][] = [];
    let countedTotal = 0n;
    for (const [txid, t] of this.tracked) {
      total += t.amount;
      if (t.depth >= target) {
        counted.push([txid, t]);
        countedTotal += t.amount;
      }
    }
    for (const r of reorgs) this.emit('reorged', r);
    for (const txid of detected) {
      const t = this.tracked.get(txid) as Tracked;
      const cur = current.get(txid) as Sight;
      this.emit('detected', { txid, amountKoinu: t.amount, confirmations: t.confirmations, totalKoinu: total, satisfied: total >= this.o.minAmountKoinu, transaction: cur.tx });
    }
    for (const c of confs) this.emit('confirmation', c);
    const ok = countedTotal >= this.o.minAmountKoinu;
    if (!ok) this.confirmedFired = false;
    else if (!this.confirmedFired) {
      this.confirmedFired = true;
      const last = counted.reduce((a, b) => (b[1].depth < a[1].depth ? b : a));
      this.emit('confirmed', { txid: last[0], txids: counted.map((c) => c[0]), amountKoinu: countedTotal, confirmations: last[1].depth });
      if (this.o.stopWhenConfirmed) this.stop();
    }
    return true;
  }
}

function sumTo(tx: Transaction, address: string): bigint {
  let total = 0n;
  for (const out of tx.outputs) if (out.address === address) total += out.valueKoinu;
  return total;
}

/** Starts watching an address. Returns immediately; the first poll runs on the next tick. */
export function watchAddress(backend: AddressWatchSource, options: WatchOptions): AddressWatcher {
  return new AddressWatcher(backend, options);
}

interface ResolvedAddressOptions {
  address: string;
  minAmountKoinu: bigint;
  confirmations: number;
  since: number | undefined;
  historyLimit: number;
  stopWhenConfirmed: boolean;
}

function resolveAddressOptions(backend: AddressWatchSource, options: WatchOptions): ResolvedAddressOptions {
  assertAddress(options.address);
  const o: ResolvedAddressOptions = {
    address: options.address,
    minAmountKoinu: options.minAmountKoinu ?? 1n,
    confirmations: options.confirmations ?? 1,
    since: options.since,
    historyLimit: options.historyLimit ?? 50,
    stopWhenConfirmed: options.stopWhenConfirmed ?? false,
  };
  if (typeof o.minAmountKoinu !== 'bigint' || o.minAmountKoinu < 1n) throw new RangeError('minAmountKoinu must be a bigint >= 1');
  if (!Number.isInteger(o.confirmations) || o.confirmations < 0) throw new RangeError('confirmations must be an integer >= 0');
  if (o.since !== undefined && !Number.isFinite(o.since)) throw new RangeError('since must be a unix time in seconds');
  if (!backend.capabilities.getAddressTransactions) {
    throw new RangeError(`watchAddress needs a backend with address history; "${backend.name}" has none (Core has no address index). Use EsploraBackend, or a FallbackBackend containing one.`);
  }
  return o;
}
