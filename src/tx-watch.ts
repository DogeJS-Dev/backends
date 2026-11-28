import { confirmationsOf, Poller, resolvePolling, type ErrorDetail, type PollDetail, type PollOptions } from './poller.js';
import type { BackendCapabilities, RequestOptions, Transaction } from './types.js';
import { normalizeTxid } from './validate.js';
import type { ReorgReason } from './address-watch.js';

/**
 * What the transaction watcher needs. Every `ChainBackend` fits, and so does the `EsploraLiteBackend`
 * from `@dogejs/backends/lite`.
 */
export interface TransactionWatchSource {
  readonly name: string;
  readonly capabilities: Partial<BackendCapabilities>;
  getTransaction(txid: string, opts?: RequestOptions): Promise<Transaction | null>;
  getTipHeight(opts?: RequestOptions): Promise<number>;
}

/** Options for watching one transaction: its txid, the confirmations that count as done, and polling settings. */
export interface TxWatchOptions extends PollOptions {
  /** The transaction to follow, for example one you just broadcast. */
  txid: string;
  /** Confirmations that count as done. Default 1. 0 reports `confirmed` as soon as the backend knows the transaction (unsafe). */
  confirmations?: number;
  /**
   * How many polls in a row must NOT find a transaction that was seen before, before `reorged` with
   * reason `disappeared` is reported. Default 2: one lagging server should not look like a dropped transaction.
   */
  missingPolls?: number;
  /** Call stop() right after the first `confirmed` event. Default false. */
  stopWhenConfirmed?: boolean;
}

/** Payload of the transaction watcher's `seen` event: the transaction as the backend reports it. */
export interface TxSeenDetail {
  txid: string;
  confirmations: number;
  transaction: Transaction;
}
/** Payload of the transaction watcher's `confirmation` event. */
export interface TxConfirmationDetail {
  txid: string;
  confirmations: number;
}
/** Payload of the transaction watcher's `confirmed` event, with the block when the backend reports it. */
export interface TxConfirmedDetail {
  txid: string;
  confirmations: number;
  blockHeight: number | undefined;
  blockHash: string | undefined;
}
/** Payload of the transaction watcher's `reorged` event. */
export interface TxReorgedDetail {
  txid: string;
  reason: ReorgReason;
  previousConfirmations: number;
  confirmations: number;
}

/** The events of a transaction watcher and their payloads: seen, confirmation, confirmed, reorged, poll, error. */
export interface TxWatchEventMap {
  /** The backend knows the transaction (first time, or again after it had disappeared). */
  seen: TxSeenDetail;
  /** Confirmation depth grew (only while below the target). */
  confirmation: TxConfirmationDetail;
  /** Depth reached the target. Fires once, and again only after a reorg took it back. */
  confirmed: TxConfirmedDetail;
  /** The transaction vanished, went back to unconfirmed, or moved to a different block. */
  reorged: TxReorgedDetail;
  /** After every successful poll, also when the transaction is not known (yet). */
  poll: PollDetail;
  error: ErrorDetail;
}

/** Snapshot of a transaction watcher: whether the transaction was seen and confirmed, and its confirmation count. */
export interface TxWatchState {
  txid: string;
  stopped: boolean;
  /** The backend currently knows the transaction. */
  seen: boolean;
  confirmed: boolean;
  confirmations: number;
}

/**
 * Follows one transaction you sent until it has enough confirmations.
 *
 * Follows ONE transaction until it has enough confirmations, for payments the user SENT (for
 * payments RECEIVED by an address use {@link AddressWatcher}). Polls `getTransaction`, plus
 * `getTipHeight` once the transaction is confirmed.
 *
 *  - `seen`: the backend knows the transaction. Before that nothing is emitted (a just-broadcast
 *    transaction is often unknown to the server for a moment); `poll` events still show the checks.
 *  - `confirmation` / `confirmed`: depth is `tip - blockHeight + 1`. The depth that counts is the highest seen
 *    since the last reorg, so a lagging server cannot flap the state.
 *  - `reorged`: the transaction went back to unconfirmed (`unconfirmed`), moved to a different block
 *    (`block-changed`, by block hash, else by height) or was not found `missingPolls` times in a row
 *    after being seen (`disappeared`). `confirmed` can then fire again. A pure drop of the confirmation
 *    count in the same block is treated as server lag, not as a reorg.
 *
 * Like the address watcher, this trusts the backend and is not proof of payment.
 */
export class TransactionWatcher extends Poller<TxWatchEventMap> {
  private readonly txid: string;
  private readonly target: number;
  private readonly missingLimit: number;
  private readonly stopWhenConfirmed: boolean;
  private seen = false;
  private confirmedFired = false;
  private confirmations = 0;
  private depth = 0;
  private missing = 0;
  private blockHash: string | undefined;
  private blockHeight: number | undefined;

  constructor(private readonly backend: TransactionWatchSource, options: TxWatchOptions) {
    super(resolvePolling(options));
    this.txid = normalizeTxid(options.txid);
    this.target = options.confirmations ?? 1;
    if (!Number.isInteger(this.target) || this.target < 0) throw new RangeError('confirmations must be an integer >= 0');
    this.missingLimit = options.missingPolls ?? 2;
    if (!Number.isInteger(this.missingLimit) || this.missingLimit < 1) throw new RangeError('missingPolls must be an integer >= 1');
    this.stopWhenConfirmed = options.stopWhenConfirmed ?? false;
    if (!backend.capabilities.getTransaction) {
      throw new RangeError(`watchTransaction needs a backend that can look up transactions; "${backend.name}" cannot.`);
    }
    this.begin(options.signal);
  }

  getState(): TxWatchState {
    return { txid: this.txid, stopped: this.stopped, seen: this.seen, confirmed: this.confirmedFired, confirmations: this.confirmations };
  }

  protected async poll(signal: AbortSignal): Promise<boolean> {
    const tx = await this.backend.getTransaction(this.txid, { signal });
    if (this.stopped) return false;
    if (tx === null) {
      if (this.seen && ++this.missing >= this.missingLimit) {
        const previous = this.confirmations;
        this.seen = false;
        this.confirmedFired = false;
        this.confirmations = 0;
        this.depth = 0;
        this.blockHash = undefined;
        this.blockHeight = undefined;
        this.missing = 0;
        this.emit('reorged', { txid: this.txid, reason: 'disappeared', previousConfirmations: previous, confirmations: 0 });
      }
      return true;
    }
    this.missing = 0;
    const tip = tx.status.confirmed ? await this.backend.getTipHeight({ signal }) : undefined;
    if (this.stopped) return false;
    const confirmations = confirmationsOf(tx.status, tip);
    const hash = tx.status.blockHash;
    const height = tx.status.blockHeight;

    let reorg: ReorgReason | undefined;
    if (!this.seen) {
      this.seen = true;
      this.confirmations = confirmations;
      this.depth = confirmations;
      this.blockHash = hash;
      this.blockHeight = height;
      this.emit('seen', { txid: this.txid, confirmations, transaction: tx });
    } else {
      if (this.confirmations > 0 || this.depth > 0) {
        if (confirmations === 0) reorg = 'unconfirmed';
        else if (this.blockHash !== undefined && hash !== undefined) {
          if (this.blockHash !== hash) reorg = 'block-changed';
        } else if (this.blockHeight !== undefined && height !== undefined && this.blockHeight !== height) reorg = 'block-changed';
      }
      const previous = this.confirmations;
      if (reorg) {
        this.confirmedFired = false;
        this.depth = confirmations;
        this.blockHash = hash;
        this.blockHeight = height;
        this.emit('reorged', { txid: this.txid, reason: reorg, previousConfirmations: previous, confirmations });
      } else if (confirmations > this.depth) {
        if (this.depth < this.target) this.emit('confirmation', { txid: this.txid, confirmations });
        this.depth = confirmations;
      }
      this.confirmations = confirmations;
      this.blockHash = hash ?? this.blockHash;
      this.blockHeight = height ?? this.blockHeight;
    }

    if (!this.confirmedFired && this.depth >= this.target) {
      this.confirmedFired = true;
      this.emit('confirmed', { txid: this.txid, confirmations: this.depth, blockHeight: this.blockHeight, blockHash: this.blockHash });
      if (this.stopWhenConfirmed) this.stop();
    }
    return true;
  }
}

/** Starts watching one transaction. Returns immediately; the first poll runs on the next tick. */
export function watchTransaction(backend: TransactionWatchSource, options: TxWatchOptions): TransactionWatcher {
  return new TransactionWatcher(backend, options);
}
