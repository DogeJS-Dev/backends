import { BlockCypherBackend, type BlockCypherOptions, type ChainTip } from './blockcypher.js';
import { BlockchairBackend } from './blockchair.js';
import type { BudgetStatus } from './budget.js';
import { BackendError, isBackendError, type DisagreementGroup } from './errors.js';
import type { PublicServiceClientOptions } from './service.js';
import type {
  AddressTransactionsOptions,
  BackendCapabilities,
  ChainBackend,
  DogeNetwork,
  FeeEstimateOptions,
  FeeEstimates,
  RequestOptions,
  Transaction,
  Utxo,
} from './types.js';
import { normalizeTxid } from './validate.js';

/** Settings of a {@link PublicServiceBackend}. */
export interface PublicServiceOptions {
  /** The BlockCypher client, or options for a new one. */
  blockcypher?: BlockCypherBackend | BlockCypherOptions;
  /** The Blockchair client, options for a new one, or false for none (no cross-check, no independent copies). */
  blockchair?: BlockchairBackend | PublicServiceClientOptions | false;
  /** Tips further apart than this many blocks are a disagreement. Default 3. */
  tipTolerance?: number;
  /** How often the tip is cross-checked with Blockchair while in use (ms). Default 120000 (2 minutes; it costs Blockchair requests only). */
  crossCheckMs?: number;
  /** A confirmed transaction with at least this many confirmations that Blockchair does not know is a disagreement. Default 3. */
  absentAfterConfirmations?: number;
  name?: string;
  now?: () => number;
}

/** Last comparison of the two services' chain tips. */
export interface CrossCheck {
  at: number;
  /** true: they agree; false: they disagree; undefined: Blockchair could not be asked. */
  agree: boolean | undefined;
  blockcypher?: ChainTip;
  blockchair?: ChainTip;
}

/**
 * The free public service as one ChainBackend: BlockCypher serves everything (balances, unspent
 * outputs, history, transactions, broadcast); Blockchair, a second independent service, is used to
 *
 * - cross-check the chain tip: when the two report the same height with different block hashes, or
 *   heights further apart than `tipTolerance`, calls fail with BAD_RESPONSE and `disagreement` (the
 *   existing "servers disagree" mechanism, which blocks sending in the DogeJS wallet);
 * - fetch raw previous transactions independently: `crossFetchRawTransaction` asks Blockchair first.
 *   Every copy must hash to its txid either way, so a second copy adds no integrity; what it adds is
 *   evidence that an indexer other than BlockCypher knows the transaction. A confirmed transaction (3+
 *   confirmations by BlockCypher) that Blockchair does not know is a disagreement. When Blockchair cannot
 *   be reached or is out of budget, BlockCypher's hash-checked copy is used and `independentlySeen()`
 *   says so. (`getRawTransaction` prefers a copy already in memory, to save the allowance.)
 *
 * `getNetwork` is BlockCypher's chain name plus the tip cross-check: no genesis-hash route was
 * available in the shapes DogeJS verified. Mainnet only.
 */
export class PublicServiceBackend implements ChainBackend {
  readonly name: string;
  readonly capabilities: BackendCapabilities;
  readonly blockcypher: BlockCypherBackend;
  readonly blockchair: BlockchairBackend | undefined;
  /** The last tip comparison, if any. */
  lastCrossCheck: CrossCheck | undefined;
  private readonly tol: number;
  private readonly crossMs: number;
  private readonly absentAfter: number;
  private readonly now: () => number;
  private readonly independent = new Set<string>();

  constructor(options: PublicServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    const bc = options.blockcypher;
    this.blockcypher = bc instanceof BlockCypherBackend ? bc : new BlockCypherBackend({ now: this.now, ...(bc ?? {}) });
    const ch = options.blockchair;
    this.blockchair = ch === false ? undefined : ch instanceof BlockchairBackend ? ch : new BlockchairBackend({ now: this.now, ...(ch ?? {}) });
    this.name = options.name ?? 'free public service (BlockCypher)';
    this.capabilities = { ...this.blockcypher.capabilities };
    this.tol = options.tipTolerance ?? 3;
    this.crossMs = options.crossCheckMs ?? 120_000;
    this.absentAfter = options.absentAfterConfirmations ?? 3;
  }

  /** Remaining requests of each service, as counted on this device. */
  budget(): { blockcypher: BudgetStatus; blockchair?: BudgetStatus } {
    return { blockcypher: this.blockcypher.budgetStatus(), ...(this.blockchair ? { blockchair: this.blockchair.budgetStatus() } : {}) };
  }

  /** BlockCypher's network, after a tip cross-check with Blockchair (a disagreement throws). */
  async getNetwork(opts: RequestOptions = {}): Promise<DogeNetwork> {
    const net = await this.blockcypher.getNetwork(opts);
    if (net !== 'mainnet') return net;
    await this.crossCheck(true, opts);
    return net;
  }

  async getTipHeight(opts: RequestOptions = {}): Promise<number> {
    const h = await this.blockcypher.getTipHeight(opts);
    if (!this.lastCrossCheck || this.now() - this.lastCrossCheck.at >= this.crossMs) await this.crossCheck(false, opts, h);
    return h;
  }

  /**
   * Compares the tips. `full`: reads BlockCypher's tip with its hash (one request unless cached);
   * otherwise uses the height already known. Blockchair failing is not an error (recorded as undefined).
   */
  async crossCheck(full: boolean, opts: RequestOptions = {}, knownHeight?: number): Promise<CrossCheck> {
    const at = this.now();
    if (!this.blockchair) {
      this.lastCrossCheck = { at, agree: undefined };
      return this.lastCrossCheck;
    }
    const mine: ChainTip | undefined = full || knownHeight === undefined ? await this.blockcypher.getTip(opts) : undefined;
    let theirs: ChainTip;
    try {
      theirs = await this.blockchair.getTip(opts);
    } catch (e) {
      if (e instanceof TypeError || (isBackendError(e) && e.code === 'NETWORK' && opts.signal?.aborted)) throw e;
      this.lastCrossCheck = { at, agree: undefined, ...(mine ? { blockcypher: mine } : {}) };
      return this.lastCrossCheck;
    }
    const height = mine?.height ?? (knownHeight as number);
    let problem: string | undefined;
    if (mine && mine.height === theirs.height && mine.hash !== theirs.hash) problem = `both report block ${height} but with different hashes`;
    else if (Math.abs(height - theirs.height) > this.tol) problem = `their latest blocks are ${Math.abs(height - theirs.height)} apart (${height} and ${theirs.height})`;
    this.lastCrossCheck = { at, agree: problem === undefined, ...(mine ? { blockcypher: mine } : {}), blockchair: theirs };
    if (problem) {
      const disagreement: DisagreementGroup[] = [
        { backends: [this.blockcypher.name], summary: mine ? `block ${mine.height} ${mine.hash.slice(0, 16)}...` : `block ${height}` },
        { backends: [this.blockchair.name], summary: `block ${theirs.height} ${theirs.hash.slice(0, 16)}...` },
      ];
      throw new BackendError('BAD_RESPONSE', `${this.name}: the two services did not reach agreement on the chain tip: ${problem}.`, { disagreement });
    }
    return this.lastCrossCheck;
  }

  getAddressUtxos(address: string, opts: RequestOptions = {}): Promise<Utxo[]> {
    return this.blockcypher.getAddressUtxos(address, opts);
  }

  getAddressTransactions(address: string, opts: AddressTransactionsOptions = {}): Promise<Transaction[]> {
    return this.blockcypher.getAddressTransactions(address, opts);
  }

  getTransaction(txid: string, opts: RequestOptions = {}): Promise<Transaction | null> {
    return this.blockcypher.getTransaction(txid, opts);
  }

  /** Balance of one address (BlockCypher). */
  getAddressBalance(address: string, opts: RequestOptions = {}): ReturnType<BlockCypherBackend['getAddressBalance']> {
    return this.blockcypher.getAddressBalance(address, opts);
  }

  /** True when the raw transaction was also served by Blockchair (an indexer independent of BlockCypher). */
  independentlySeen(txid: string): boolean {
    return this.independent.has(txid.toLowerCase());
  }

  /**
   * Raw hex, hash-checked, as cheaply as possible: a copy BlockCypher already sent in this session (no
   * request), else Blockchair (its own allowance), else BlockCypher. For coins you are about to spend use
   * {@link crossFetchRawTransaction}, which insists on the independent copy when it can get one.
   */
  async getRawTransaction(txid: string, opts: RequestOptions = {}): Promise<string | null> {
    const id = normalizeTxid(txid);
    const known = this.blockcypher.cachedRawTransaction(id);
    if (known) return known;
    if (this.blockchair) {
      try {
        const hex = await this.blockchair.getRawTransaction(id, opts);
        if (hex) {
          this.independent.add(id);
          return hex;
        }
      } catch (e) {
        if (e instanceof TypeError) throw e;
        if (isBackendError(e) && e.code === 'BAD_RESPONSE') throw e;
      }
    }
    return this.blockcypher.getRawTransaction(id, opts);
  }

  /**
   * Raw hex of a previous transaction before signing: from Blockchair (an indexer independent of
   * BlockCypher) when it can be asked, else BlockCypher's copy. Every copy must hash to the txid, so a
   * second copy adds no integrity; what it adds is evidence that another indexer knows the
   * transaction. A transaction BlockCypher reports with `absentAfterConfirmations`+ confirmations that
   * Blockchair says it does not know is a disagreement (BAD_RESPONSE with `disagreement`).
   * `independentlySeen(txid)` tells afterwards which kind of copy was used.
   */
  async crossFetchRawTransaction(txid: string, opts: RequestOptions = {}): Promise<string | null> {
    const id = normalizeTxid(txid);
    if (this.blockchair) {
      let hex: string | null | undefined;
      try {
        hex = await this.blockchair.getRawTransaction(id, opts);
      } catch (e) {
        if (e instanceof TypeError) throw e;
        // A copy that does not hash to the txid is a lie, not an outage.
        if (isBackendError(e) && e.code === 'BAD_RESPONSE') throw e;
        hex = undefined;
      }
      if (hex) {
        const mine = this.blockcypher.cachedRawTransaction(id);
        // Both hash to the txid, so they are the same bytes; checked anyway.
        if (mine !== undefined && mine !== hex) throw new BackendError('BAD_RESPONSE', `${this.name}: the two services sent different bytes for transaction ${id.slice(0, 12)}...`);
        this.independent.add(id);
        return hex;
      }
      if (hex === null) {
        const seen = this.blockcypher.cachedTransaction(id)?.tx ?? (await this.blockcypher.getTransaction(id, opts));
        if (seen === null) return null;
        if (seen.status.confirmed) {
          const tip = await this.blockcypher.getTipHeight(opts);
          const conf = tip - (seen.status.blockHeight as number) + 1;
          if (conf >= this.absentAfter) {
            throw new BackendError('BAD_RESPONSE', `${this.name}: the two services did not reach agreement on transaction ${id.slice(0, 12)}...: BlockCypher reports it with ${conf} confirmations, Blockchair does not know it.`, {
              disagreement: [
                { backends: [this.blockcypher.name], summary: `known, ${conf} confirmations` },
                { backends: [this.blockchair.name], summary: 'not known' },
              ],
            });
          }
        }
      }
    }
    return this.blockcypher.getRawTransaction(id, opts);
  }

  /** Broadcast through BlockCypher; the returned txid must equal the one computed from the hex. */
  broadcastTransaction(hex: string, opts: RequestOptions = {}): Promise<string> {
    return this.blockcypher.broadcastTransaction(hex, opts);
  }

  /** No estimate from either service: Dogecoin Core's recommended rate, marked `source: 'default'`. */
  getFeeEstimates(opts: FeeEstimateOptions = {}): Promise<FeeEstimates> {
    return this.blockcypher.getFeeEstimates(opts);
  }
}
