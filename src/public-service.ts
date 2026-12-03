import { BlockCypherBackend, type AddressBalance, type BlockCypherOptions, type ChainTip } from './blockcypher.js';
import { BlockchairBackend } from './blockchair.js';
import type { BudgetStatus } from './budget.js';
import { DogechainBackend, type DogechainOptions } from './dogechain.js';
import { BackendError, isBackendError, type DisagreementGroup } from './errors.js';
import type { PublicServiceClientOptions, ServiceClient } from './service.js';
import { SoChainBackend, type SoChainOptions } from './sochain.js';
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

/** The free services a {@link PublicServiceBackend} can use. */
export type PublicServiceId = 'sochain' | 'dogechain' | 'blockcypher' | 'blockchair';

/** Settings of a {@link PublicServiceBackend}. */
export interface PublicServiceOptions {
  /**
   * `mainnet` (default) or `testnet`. On testnet only SoChain (network DOGETEST) is used: balances, history and
   * transactions, no sending (UNSUPPORTED: the free services cannot send on the test network).
   */
  network?: 'mainnet' | 'testnet';
  /** The BlockCypher client, or options for a new one. Mainnet only (never called on testnet). */
  blockcypher?: BlockCypherBackend | BlockCypherOptions;
  /** The Blockchair client, options for a new one, or false for none (tip cross-check and independent raw copies). */
  blockchair?: BlockchairBackend | PublicServiceClientOptions | false;
  /**
   * The SoChain client, options for a new one, or true for a default one. Default on mainnet: not used (0.3
   * callers keep contacting only the hosts their pages allow); always used on testnet.
   */
  sochain?: SoChainBackend | SoChainOptions | boolean;
  /** The Dogechain.com client, options for a new one, or true for a default one (mainnet only). Default: not used. */
  dogechain?: DogechainBackend | DogechainOptions | boolean;
  /** Preference orders. Defaults: unspent outputs and raw data SoChain, BlockCypher; balances, history and transactions SoChain, Dogechain, BlockCypher. */
  order?: { utxos?: readonly PublicServiceId[]; reads?: readonly PublicServiceId[] };
  /** Tips further apart than this many blocks are a disagreement. Default 3. */
  tipTolerance?: number;
  /** How often the tip is cross-checked while in use (ms). Default 120000. */
  crossCheckMs?: number;
  /** The same when the second tip has to come from BlockCypher (its hourly allowance is small). Default 600000. */
  crossCheckBlockCypherMs?: number;
  /** A confirmed transaction with at least this many confirmations that Blockchair does not know is a disagreement. Default 3. */
  absentAfterConfirmations?: number;
  /** A service that failed is skipped for this long, doubling on repeats (ms). Default 60000. */
  backoffMs?: number;
  /** Longest skip after failures, and the pause after a Blockchair refusal (402/429/430) (ms). Default 900000. */
  maxBackoffMs?: number;
  name?: string;
  now?: () => number;
}

/** One chain tip in a cross-check, and who said it. */
export interface CrossCheckTip {
  service: PublicServiceId;
  name: string;
  height: number;
  /** Absent when only the height was compared. */
  hash?: string;
}

/** Last comparison of two services' chain tips. */
export interface CrossCheck {
  at: number;
  /** true: they agree; false: they disagree; undefined: no second service could be asked. */
  agree: boolean | undefined;
  /** BlockCypher's tip, when it took part. */
  blockcypher?: ChainTip;
  /** Blockchair's tip, when it took part. */
  blockchair?: ChainTip;
  /** The two tips compared (the first alone when no second service answered). */
  tips?: CrossCheckTip[];
}

/** What a page can show about one free service. */
export interface PublicServiceStatus {
  id: PublicServiceId;
  name: string;
  /**
   * `ok`: answered last time; `paused`: over its allowance (or, for BlockCypher, not answering from this
   * connection) until `retryAt`; `down`: failed, skipped until `retryAt` (or tried again on the next call);
   * `unused`: not asked yet in this page.
   */
  state: 'ok' | 'paused' | 'down' | 'unused';
  retryAt?: number;
  /** Requests left in `per` (the service's own count when it sends one, else this device's count). */
  remaining?: number;
  limit?: number;
  per?: string;
  /** What this service is used for here. */
  roles: ('reads' | 'utxos' | 'tip' | 'send')[];
}

/** Snapshot of the free services: each one's state, who answered last, and whether sending is possible. */
export interface PublicPoolStatus {
  network: 'mainnet' | 'testnet';
  services: PublicServiceStatus[];
  /** Name of the service that answered the last balance, history, unspent-output or transaction read. */
  lastRead?: string;
  /** Name of the service that gave the last chain tip. */
  lastTip?: string;
  sending: { available: boolean; retryAt?: number };
  crossCheck?: CrossCheck;
}

interface Health {
  downUntil: number;
  downMs: number;
  pausedUntil: number;
  last?: 'ok' | 'fail';
}

type Outcome = { id: PublicServiceId; kind: 'paused'; retryAt: number; error?: BackendError } | { id: PublicServiceId; kind: 'error'; error: BackendError };

/** No answer from this service for this call (try the next one), without counting it as a failure. */
class Skip {}
/** An answer that must fail the whole call (a lie, not an outage): no other service is asked. */
class Fatal {
  constructor(readonly error: unknown) {}
}

const OPERATOR: Record<PublicServiceId, string> = { sochain: 'blockio', dogechain: 'blockio', blockcypher: 'blockcypher', blockchair: 'blockchair' };
const ALL: readonly PublicServiceId[] = ['sochain', 'dogechain', 'blockcypher', 'blockchair'];
const PAUSE_SLACK_MS = 2000;

/**
 * The free public services as one ChainBackend, with automatic fall-back:
 *
 * - reads go to the first service in a preference order that is configured, offers the call, and is neither
 *   paused (over its allowance) nor down (failed recently): unspent outputs and raw data SoChain, then
 *   BlockCypher; balances, history and transactions SoChain, Dogechain, then BlockCypher. A definite answer
 *   (including "not found") from one service is the answer. A failure moves on to the next service, and the
 *   failing one is skipped for a while (60 s, doubling up to 15 minutes);
 * - sending goes through BlockCypher, the only one of them that can. When it is paused or not answering the
 *   call fails with RATE_LIMITED and `retryAt`, saying sending is paused; nothing was sent. The returned txid
 *   must equal the txid of the bytes sent (BlockCypherBackend checks);
 * - the chain tip is cross-checked between two services, preferably of different operators (SoChain and
 *   Dogechain are both Block.io): when two report the same height with different block hashes, or heights
 *   further apart than `tipTolerance`, calls fail with BAD_RESPONSE and `disagreement` (which blocks sending
 *   in the DogeJS wallet). With only one service reachable, `lastCrossCheck.agree` is undefined;
 * - BlockCypher's over-limit answers carry no CORS headers, so a page sees them as a network failure. While
 *   this device's count says requests remain, such a failure is reported as RATE_LIMITED ("not answering from
 *   this connection") and BlockCypher is paused, instead of as a connection problem. Blockchair's refusals
 *   (HTTP 402, 429, 430) pause it for 15 minutes; they are never shown as errors.
 *
 * SoChain and Dogechain are used only when passed (`sochain: true`, `dogechain: true`); without them this
 * behaves exactly as in 0.3 (BlockCypher, cross-checked with Blockchair). `status()` gives one snapshot for
 * a calm status line. Every raw transaction is hash-checked against its txid by the client that read it.
 */
export class PublicServiceBackend implements ChainBackend {
  readonly name: string;
  readonly network: 'mainnet' | 'testnet';
  readonly capabilities: BackendCapabilities;
  /** The BlockCypher client (on testnet it exists but is never called). */
  readonly blockcypher: BlockCypherBackend;
  readonly blockchair: BlockchairBackend | undefined;
  readonly sochain: SoChainBackend | undefined;
  readonly dogechain: DogechainBackend | undefined;
  /** The last tip comparison, if any. */
  lastCrossCheck: CrossCheck | undefined;
  private readonly tol: number;
  private readonly crossMs: number;
  private readonly crossBcMs: number;
  private readonly absentAfter: number;
  private readonly backoff: number;
  private readonly maxBackoff: number;
  private readonly now: () => number;
  private readonly independent = new Set<string>();
  private readonly health = new Map<PublicServiceId, Health>();
  private readonly utxoOrder: readonly PublicServiceId[];
  private readonly readOrder: readonly PublicServiceId[];
  private lastRead: PublicServiceId | undefined;
  private lastTip: PublicServiceId | undefined;
  private crossUsedBlockCypher = false;

  constructor(options: PublicServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.network = options.network ?? 'mainnet';
    if (this.network !== 'mainnet' && this.network !== 'testnet') throw new TypeError('network must be "mainnet" or "testnet"');
    const test = this.network === 'testnet';
    const bc = options.blockcypher;
    this.blockcypher = bc instanceof BlockCypherBackend ? bc : new BlockCypherBackend({ now: this.now, ...(bc ?? {}) });
    const ch = options.blockchair;
    this.blockchair = test || ch === false ? undefined : ch instanceof BlockchairBackend ? ch : new BlockchairBackend({ now: this.now, ...(ch ?? {}) });
    const so = options.sochain ?? test;
    this.sochain = so === false ? undefined : so instanceof SoChainBackend ? so : new SoChainBackend({ now: this.now, ...(so === true ? {} : so), network: this.network });
    if (this.sochain && this.sochain.network !== this.network) throw new TypeError('the SoChain client serves another network');
    const dc = options.dogechain ?? false;
    this.dogechain = test || dc === false ? undefined : dc instanceof DogechainBackend ? dc : new DogechainBackend({ now: this.now, ...(dc === true ? {} : dc) });
    const multi = this.sochain !== undefined || this.dogechain !== undefined;
    this.name = options.name ?? (test ? 'free public service (SoChain, test network)' : multi ? 'free public services' : 'free public service (BlockCypher)');
    this.capabilities = test
      ? { getTipHeight: true, getAddressUtxos: true, getAddressTransactions: true, getTransaction: true, getRawTransaction: true, broadcastTransaction: false, getFeeEstimates: true, getNetwork: true, getUtxo: false }
      : { ...this.blockcypher.capabilities };
    this.tol = options.tipTolerance ?? 3;
    this.crossMs = options.crossCheckMs ?? 120_000;
    this.crossBcMs = Math.max(this.crossMs, options.crossCheckBlockCypherMs ?? 600_000);
    this.absentAfter = options.absentAfterConfirmations ?? 3;
    this.backoff = options.backoffMs ?? 60_000;
    this.maxBackoff = options.maxBackoffMs ?? 900_000;
    this.utxoOrder = options.order?.utxos ?? ['sochain', 'blockcypher'];
    this.readOrder = options.order?.reads ?? ['sochain', 'dogechain', 'blockcypher'];
  }

  /** Remaining requests of each service, as counted on this device. */
  budget(): { blockcypher: BudgetStatus; blockchair?: BudgetStatus; sochain?: BudgetStatus; dogechain?: BudgetStatus } {
    return {
      blockcypher: this.blockcypher.budgetStatus(),
      ...(this.blockchair ? { blockchair: this.blockchair.budgetStatus() } : {}),
      ...(this.sochain ? { sochain: this.sochain.budgetStatus() } : {}),
      ...(this.dogechain ? { dogechain: this.dogechain.budgetStatus() } : {}),
    };
  }

  /** Requests actually sent to each service in this page (not answered from a cache). */
  sent(): Record<PublicServiceId, number> {
    return { blockcypher: this.blockcypher.http.sent, blockchair: this.blockchair?.http.sent ?? 0, sochain: this.sochain?.http.sent ?? 0, dogechain: this.dogechain?.http.sent ?? 0 };
  }

  /**
   * True when some service that serves reads can take `n` more requests now (its allowance: this device's count
   * and any pause the service asked for; a service that merely failed recently still counts). The DogeJS wallet
   * asks before a refresh, so that nothing is sent when every allowance is used up.
   */
  canAfford(n: number): boolean {
    return this.readers().some((id) => this.h(id).pausedUntil <= this.now() && this.client(id).budget.canAfford(n));
  }

  /** When `n` requests next fit a service that serves reads (unix ms). */
  whenFits(n: number): number {
    const at = this.readers().map((id) => Math.max(this.client(id).budget.whenFits(n), this.h(id).pausedUntil));
    return at.length ? Math.min(...at) : this.now();
  }

  /** One snapshot of every configured service, for a status line. */
  status(): PublicPoolStatus {
    const services: PublicServiceStatus[] = [];
    for (const id of this.configured()) {
      const h = this.h(id);
      const paused = this.pausedUntil(id);
      const roles: PublicServiceStatus['roles'] = [];
      if (this.readOrder.includes(id) && this.offers(id, 'getAddressTransactions')) roles.push('reads');
      if (this.utxoOrder.includes(id) && this.offers(id, 'getAddressUtxos')) roles.push('utxos');
      roles.push('tip');
      if (id === 'blockcypher' && this.network === 'mainnet') roles.push('send');
      const s: PublicServiceStatus = { id, name: this.client(id).name, roles, state: paused ? 'paused' : this.isDown(id) || h.last === 'fail' ? 'down' : h.last === 'ok' ? 'ok' : 'unused' };
      if (paused) s.retryAt = paused;
      else if (this.isDown(id)) s.retryAt = h.downUntil;
      Object.assign(s, this.allowance(id));
      services.push(s);
    }
    const bcPaused = this.network === 'mainnet' ? this.pausedUntil('blockcypher') : 0;
    const bcDown = this.network === 'mainnet' && this.isDown('blockcypher');
    const sending = this.network === 'testnet' ? { available: false } : bcPaused ? { available: false, retryAt: bcPaused } : bcDown ? { available: false, retryAt: this.h('blockcypher').downUntil } : { available: true };
    return {
      network: this.network,
      services,
      ...(this.lastRead ? { lastRead: this.client(this.lastRead).name } : {}),
      ...(this.lastTip ? { lastTip: this.client(this.lastTip).name } : {}),
      sending,
      ...(this.lastCrossCheck ? { crossCheck: this.lastCrossCheck } : {}),
    };
  }

  /** The network, after a tip cross-check between two services (a disagreement throws). */
  async getNetwork(opts: RequestOptions = {}): Promise<DogeNetwork> {
    if (this.network === 'mainnet' && !this.sochain && !this.dogechain) {
      // 0.3 behaviour: BlockCypher's chain name, then the tip compared with Blockchair.
      const net = await this.blockcypher.getNetwork(opts);
      if (net !== 'mainnet') return net;
      await this.crossCheck(true, opts);
      return net;
    }
    if (this.crossDue()) await this.crossCheck(true, opts);
    else await this.firstTip(true, opts);
    return this.network;
  }

  async getTipHeight(opts: RequestOptions = {}): Promise<number> {
    const first = await this.firstTip(false, opts);
    if (this.crossDue()) await this.crossCheck(false, opts, first.tip.height, first);
    return first.tip.height;
  }

  /**
   * Compares the tips of two services. `full`: reads the first tip with its hash (one request unless cached);
   * otherwise a known height may be used. A second service failing is not an error (recorded as undefined).
   */
  async crossCheck(full: boolean, opts: RequestOptions = {}, knownHeight?: number, known?: { id: PublicServiceId; tip: { height: number; hash?: string } }): Promise<CrossCheck> {
    const at = this.now();
    const first = full || knownHeight === undefined ? await this.firstTip(true, opts) : (known ?? { id: this.lastTip ?? (this.network === 'testnet' ? 'sochain' : 'blockcypher'), tip: { height: knownHeight } });
    const firstTip: CrossCheckTip = { service: first.id, name: this.client(first.id).name, height: first.tip.height, ...(first.tip.hash ? { hash: first.tip.hash } : {}) };
    const record = (second?: CrossCheckTip, agree?: boolean): CrossCheck => {
      const cc: CrossCheck = { at, agree, tips: second ? [firstTip, second] : [firstTip] };
      for (const x of cc.tips ?? []) if ((x.service === 'blockcypher' || x.service === 'blockchair') && x.hash) cc[x.service] = { height: x.height, hash: x.hash };
      this.lastCrossCheck = cc;
      return cc;
    };
    let theirs: CrossCheckTip | undefined;
    for (const id of this.secondCandidates(first.id)) {
      try {
        const tip = await this.tipOf(id, true, opts);
        this.markOk(id);
        theirs = { service: id, name: this.client(id).name, height: tip.height, hash: tip.hash as string };
        break;
      } catch (e) {
        if (opts.signal?.aborted || !isBackendError(e)) throw e;
        this.classify(id, e);
      }
    }
    this.crossUsedBlockCypher = theirs?.service === 'blockcypher' || first.id === 'blockcypher';
    if (!theirs) return record(undefined, undefined);
    const height = first.tip.height;
    let problem: string | undefined;
    if (first.tip.hash && height === theirs.height && first.tip.hash !== theirs.hash) problem = `both report block ${height} but with different hashes`;
    else if (Math.abs(height - theirs.height) > this.tol) problem = `their latest blocks are ${Math.abs(height - theirs.height)} apart (${height} and ${theirs.height})`;
    record(theirs, problem === undefined);
    if (problem) {
      const disagreement: DisagreementGroup[] = [
        { backends: [firstTip.name], summary: first.tip.hash ? `block ${height} ${first.tip.hash.slice(0, 16)}...` : `block ${height}` },
        { backends: [theirs.name], summary: `block ${theirs.height} ${(theirs.hash ?? '').slice(0, 16)}...` },
      ];
      throw new BackendError('BAD_RESPONSE', `${this.name}: the two services did not reach agreement on the chain tip: ${problem}.`, { disagreement });
    }
    return this.lastCrossCheck as CrossCheck;
  }

  getAddressUtxos(address: string, opts: RequestOptions = {}): Promise<Utxo[]> {
    return this.read(this.utxoOrder, 'getAddressUtxos', 'unspent outputs', (id) => (this.reader(id) as ChainBackend).getAddressUtxos(address, opts), opts);
  }

  getAddressTransactions(address: string, opts: AddressTransactionsOptions = {}): Promise<Transaction[]> {
    return this.read(this.readOrder, 'getAddressTransactions', 'address history', (id) => (this.reader(id) as ChainBackend).getAddressTransactions(address, opts), opts);
  }

  getTransaction(txid: string, opts: RequestOptions = {}): Promise<Transaction | null> {
    const id = normalizeTxid(txid);
    return this.read(this.readOrder, 'getTransaction', 'a transaction', (s) => (this.reader(s) as ChainBackend).getTransaction(id, opts), opts);
  }

  /**
   * Balance of one address. BlockCypher's figures are complete; SoChain's and Dogechain's are confirmed totals
   * (`totalSentKoinu` derived, `unconfirmedTxCount` 0; see their clients).
   */
  getAddressBalance(address: string, opts: RequestOptions = {}): Promise<AddressBalance> {
    return this.read(this.readOrder, 'getAddressTransactions', 'an address balance', (id) => (this.reader(id) as unknown as { getAddressBalance(a: string, o: RequestOptions): Promise<AddressBalance> }).getAddressBalance(address, opts), opts);
  }

  /** True when the raw transaction was also served by Blockchair (an indexer independent of the others). */
  independentlySeen(txid: string): boolean {
    return this.independent.has(txid.toLowerCase());
  }

  /**
   * Raw hex, hash-checked, as cheaply as possible: a copy already read in this page (no request), else
   * SoChain, Blockchair, BlockCypher in that order (each skipped when paused or down). For coins you are
   * about to spend use {@link crossFetchRawTransaction}, which insists on the independent copy when it can.
   */
  async getRawTransaction(txid: string, opts: RequestOptions = {}): Promise<string | null> {
    const id = normalizeTxid(txid);
    return this.cachedRaw(id) ?? this.rawVia(['sochain', 'blockchair', 'blockcypher'], id, opts);
  }

  /**
   * Raw hex of a previous transaction before signing: from Blockchair (an indexer independent of the others)
   * when it can be asked, else the copy of the service that listed it. Every copy must hash to the txid, so
   * a second copy adds no integrity; what it adds is evidence that another indexer knows the transaction. A
   * transaction reported with `absentAfterConfirmations`+ confirmations that Blockchair says it does not know
   * is a disagreement (BAD_RESPONSE with `disagreement`). `independentlySeen(txid)` tells which kind was used.
   */
  async crossFetchRawTransaction(txid: string, opts: RequestOptions = {}): Promise<string | null> {
    const id = normalizeTxid(txid);
    if (this.blockchair && !this.pausedUntil('blockchair') && !this.isDown('blockchair')) {
      let hex: string | null | undefined;
      try {
        hex = await this.blockchair.getRawTransaction(id, opts);
        this.markOk('blockchair');
      } catch (e) {
        if (!isBackendError(e) || opts.signal?.aborted) throw e;
        // A copy that does not hash to the txid is a lie, not an outage.
        if (e.code === 'BAD_RESPONSE') throw e;
        this.classify('blockchair', e);
        hex = undefined;
      }
      if (hex) {
        const mine = this.cachedRaw(id);
        // Both hash to the txid, so they are the same bytes; checked anyway.
        if (mine !== undefined && mine !== hex) throw new BackendError('BAD_RESPONSE', `${this.name}: two services sent different bytes for transaction ${id.slice(0, 12)}...`);
        this.independent.add(id);
        return hex;
      }
      if (hex === null) {
        const seen = this.blockcypher.cachedTransaction(id)?.tx ?? this.sochain?.cachedTransaction(id) ?? (await this.getTransaction(id, opts));
        if (seen === null) return null;
        if (seen.status.confirmed) {
          const tip = await this.getTipHeight(opts);
          const conf = tip - (seen.status.blockHeight as number) + 1;
          if (conf >= this.absentAfter) {
            const who = this.lastRead ? this.client(this.lastRead).name : this.blockcypher.name;
            throw new BackendError('BAD_RESPONSE', `${this.name}: the services did not reach agreement on transaction ${id.slice(0, 12)}...: ${who} reports it with ${conf} confirmations, Blockchair does not know it.`, {
              disagreement: [
                { backends: [who], summary: `known, ${conf} confirmations` },
                { backends: [this.blockchair.name], summary: 'not known' },
              ],
            });
          }
        }
      }
    }
    return this.cachedRaw(id) ?? this.rawVia(['sochain', 'blockcypher'], id, opts);
  }

  /**
   * Broadcast through BlockCypher; the returned txid must equal the one computed from the hex. When BlockCypher
   * is paused (its allowance) or not answering from this connection, fails with RATE_LIMITED and `retryAt`:
   * nothing was sent. On testnet: UNSUPPORTED (the free services cannot send there).
   */
  async broadcastTransaction(hex: string, opts: RequestOptions = {}): Promise<string> {
    if (this.network === 'testnet') throw new BackendError('UNSUPPORTED', `${this.name}: the free services cannot send on the test network. Sending needs a community server or your own.`);
    const paused = this.pausedUntil('blockcypher') || (this.isDown('blockcypher') ? this.h('blockcypher').downUntil : 0);
    if (paused) throw this.sendPaused(paused, 'Sending is paused');
    try {
      const id = await this.blockcypher.broadcastTransaction(hex, opts);
      this.markOk('blockcypher');
      this.sochain?.http.clearCache();
      this.dogechain?.http.clearCache();
      return id;
    } catch (e) {
      if (!isBackendError(e) || opts.signal?.aborted) throw e;
      if (e.code === 'RATE_LIMITED') {
        const until = this.markPaused('blockcypher', e.retryAt ?? this.now() + this.backoff);
        throw this.sendPaused(until, 'Sending is paused to stay within BlockCypher\'s limits', e);
      }
      if (e.code === 'NETWORK' && this.blockcypher.http.budget.canAfford(1, 0)) {
        const until = this.markPaused('blockcypher', this.nextBackoff('blockcypher'));
        throw this.sendPaused(until, 'BlockCypher, the free sending service, is not answering from this connection (its hourly limit may be used up by other pages)', e);
      }
      throw e;
    }
  }

  /** No estimate is used from the free services here: Dogecoin Core's recommended rate, marked `source: 'default'` (no request). */
  getFeeEstimates(opts: FeeEstimateOptions = {}): Promise<FeeEstimates> {
    return this.blockcypher.getFeeEstimates(opts);
  }

  // --- internals ---

  private configured(): PublicServiceId[] {
    return ALL.filter((id) => (id === 'blockcypher' ? this.network === 'mainnet' : this.reader(id) !== undefined));
  }

  private readers(): PublicServiceId[] {
    return this.readOrder.filter((id) => this.configured().includes(id));
  }

  private reader(id: PublicServiceId): ChainBackend | undefined {
    return id === 'sochain' ? this.sochain : id === 'dogechain' ? this.dogechain : id === 'blockcypher' ? this.blockcypher : this.blockchair;
  }

  private client(id: PublicServiceId): ServiceClient & { name: string } {
    return (this.reader(id) as unknown as { http: ServiceClient }).http;
  }

  private offers(id: PublicServiceId, method: keyof BackendCapabilities): boolean {
    return this.configured().includes(id) && this.reader(id)?.capabilities[method] === true;
  }

  private h(id: PublicServiceId): Health {
    let h = this.health.get(id);
    if (!h) {
      h = { downUntil: 0, downMs: 0, pausedUntil: 0 };
      this.health.set(id, h);
    }
    return h;
  }

  /** End of a pause (this pool's or the budget's), or 0 when the service may be asked now. */
  private pausedUntil(id: PublicServiceId): number {
    const now = this.now();
    const own = this.h(id).pausedUntil;
    const budget = this.client(id).budget.whenFits(1);
    const at = Math.max(own > now ? own : 0, budget - now > PAUSE_SLACK_MS ? budget : 0);
    return at;
  }

  private isDown(id: PublicServiceId): boolean {
    return this.h(id).downUntil > this.now();
  }

  private nextBackoff(id: PublicServiceId): number {
    const h = this.h(id);
    h.downMs = h.downMs > 0 ? Math.min(h.downMs * 2, this.maxBackoff) : this.backoff;
    return this.now() + h.downMs;
  }

  private markOk(id: PublicServiceId): void {
    const h = this.h(id);
    h.last = 'ok';
    h.downMs = 0;
    h.downUntil = 0;
    if (h.pausedUntil <= this.now()) h.pausedUntil = 0;
  }

  private markDown(id: PublicServiceId): void {
    const h = this.h(id);
    h.last = 'fail';
    h.downUntil = this.nextBackoff(id);
  }

  private markPaused(id: PublicServiceId, until: number): number {
    const h = this.h(id);
    h.pausedUntil = Math.max(h.pausedUntil, until);
    return h.pausedUntil;
  }

  /** Records what a failure means for the service: paused, down, or nothing (UNSUPPORTED). Returns the outcome. */
  private classify(id: PublicServiceId, e: BackendError): Outcome {
    const now = this.now();
    if (e.code === 'UNSUPPORTED') return { id, kind: 'error', error: e };
    if (e.code === 'RATE_LIMITED') return { id, kind: 'paused', retryAt: this.markPaused(id, e.retryAt ?? now + this.backoff), error: e };
    if (id === 'blockchair' && e.code === 'HTTP' && (e.status === 402 || e.status === 429 || e.status === 430)) {
      return { id, kind: 'paused', retryAt: this.markPaused(id, now + this.maxBackoff), error: e };
    }
    if (id === 'blockcypher' && e.code === 'NETWORK' && this.blockcypher.http.budget.canAfford(1, 0)) {
      // An over-limit refusal without CORS headers looks exactly like this.
      const until = this.markPaused(id, this.nextBackoff(id));
      const err = new BackendError('RATE_LIMITED', `BlockCypher is not answering from this connection (its hourly limit may be used up by other pages). Next try at ${new Date(until).toISOString()}.`, { retryAt: until, service: 'BlockCypher', cause: e });
      return { id, kind: 'paused', retryAt: until, error: err };
    }
    this.markDown(id);
    return { id, kind: 'error', error: e };
  }

  /** Tries the services in order; see the class notes. */
  private async read<T>(order: readonly PublicServiceId[], method: keyof BackendCapabilities, what: string, fn: (id: PublicServiceId) => Promise<T>, opts: RequestOptions): Promise<T> {
    const outcomes: Outcome[] = [];
    const candidates: PublicServiceId[] = [];
    for (const id of order) {
      if (!this.offers(id, method)) continue;
      const paused = this.pausedUntil(id);
      if (paused) outcomes.push({ id, kind: 'paused', retryAt: paused });
      else candidates.push(id);
    }
    // A service that failed recently is skipped while another can be asked; when every one has failed, the
    // one due first is tried again (so a single service, or all of them after an outage, is never shut out).
    let alive = candidates.filter((id) => !this.isDown(id));
    if (alive.length === 0 && candidates.length > 0) alive = [[...candidates].sort((a, b) => this.h(a).downUntil - this.h(b).downUntil)[0] as PublicServiceId];
    for (const id of candidates) if (!alive.includes(id)) outcomes.push({ id, kind: 'paused', retryAt: this.h(id).downUntil });
    let tried = 0;
    for (const id of alive) {
      tried++;
      try {
        const v = await fn(id);
        this.markOk(id);
        this.lastRead = id;
        return v;
      } catch (e) {
        if (e instanceof Skip) continue;
        if (e instanceof Fatal) throw e.error;
        // Bad input (TypeError) and the caller's abort are not the service's fault.
        if (!isBackendError(e) || opts.signal?.aborted) throw e;
        if (e.disagreement) throw e;
        const o = this.classify(id, e);
        // The only service asked, and nothing else in the way: its own error, unchanged but for `service` (0.3 behaviour).
        if (alive.length === 1 && outcomes.length === 0 && o.kind === 'error') throw withService(e, this.client(id).name);
        outcomes.push(o);
      }
    }
    throw this.allFailed(what, outcomes, tried);
  }

  private allFailed(what: string, outcomes: Outcome[], tried: number): BackendError {
    const errors = outcomes.filter((o): o is Extract<Outcome, { kind: 'error' }> => o.kind === 'error' && o.error.code !== 'UNSUPPORTED');
    const paused = outcomes.filter((o): o is Extract<Outcome, { kind: 'paused' }> => o.kind === 'paused');
    const names = (os: Outcome[]) => [...new Set(os.map((o) => this.client(o.id).name))].join(', ');
    if (errors.length === 0 && paused.length > 0) {
      const retryAt = Math.min(...paused.map((o) => o.retryAt));
      const only = paused.length === 1 ? paused[0] : undefined;
      if (only?.error && only.error.code === 'RATE_LIMITED') return new BackendError('RATE_LIMITED', only.error.message, { retryAt, service: only.error.service ?? this.client(only.id).name, ...(only.error.status ? { status: only.error.status } : {}) });
      return new BackendError('RATE_LIMITED', `${this.name}: ${names(paused)} ${paused.length === 1 ? 'is' : 'are'} paused for now (${what}); next try at ${new Date(retryAt).toISOString()}. Nothing was sent.`, { retryAt, service: paused.length === 1 ? this.client((paused[0] as Outcome).id).name : 'all' });
    }
    if (errors.length > 0) {
      const last = (errors[errors.length - 1] as { error: BackendError }).error;
      const detail = errors.map((o) => `${this.client(o.id).name}: ${o.error.message}`).join(' | ');
      return new BackendError(last.code, `${this.name}: no free service could answer (${what}). ${detail}`, {
        causes: outcomes.map((o) => o.error).filter((x) => x !== undefined),
        service: errors.length === 1 && tried === 1 && paused.length === 0 ? this.client((errors[0] as Outcome).id).name : 'all',
        ...(last.status !== undefined ? { status: last.status } : {}),
      });
    }
    const unsupported = outcomes.find((o) => o.kind === 'error');
    return new BackendError('UNSUPPORTED', unsupported?.error?.message ?? `${this.name}: none of the free services in use offers ${what}.`, { service: 'all' });
  }

  private cachedRaw(id: string): string | undefined {
    return this.sochain?.cachedRawTransaction(id) ?? this.blockcypher.cachedRawTransaction(id);
  }

  private rawVia(order: readonly PublicServiceId[], id: string, opts: RequestOptions): Promise<string | null> {
    return this.read(order, 'getRawTransaction', 'a raw transaction', async (s) => {
      if (s !== 'blockchair') return (this.reader(s) as ChainBackend).getRawTransaction(id, opts);
      try {
        const hex = await (this.blockchair as BlockchairBackend).getRawTransaction(id, opts);
        // Blockchair not knowing a (recent) transaction is not a definite answer: ask the next service.
        if (hex === null) throw new Skip();
        this.independent.add(id);
        return hex;
      } catch (e) {
        // A copy that does not hash to the txid is a lie, not an outage (0.3 behaviour).
        if (isBackendError(e) && e.code === 'BAD_RESPONSE') throw new Fatal(e);
        throw e;
      }
    }, opts);
  }

  /** The first tip: from the services in read order (Blockchair only cross-checks). */
  private async firstTip(needHash: boolean, opts: RequestOptions): Promise<{ id: PublicServiceId; tip: { height: number; hash?: string } }> {
    const order = this.readOrder.filter((id) => id !== 'blockchair');
    let used: PublicServiceId = order[0] as PublicServiceId;
    const tip = await this.read(order, 'getTipHeight', 'the chain tip', async (id) => {
      used = id;
      return this.tipOf(id, needHash, opts);
    }, opts);
    this.lastTip = used;
    return { id: used, tip };
  }

  private async tipOf(id: PublicServiceId, needHash: boolean, opts: RequestOptions): Promise<{ height: number; hash?: string }> {
    if (id === 'blockcypher') return needHash ? this.blockcypher.getTip(opts) : { height: await this.blockcypher.getTipHeight(opts) };
    if (id === 'blockchair') return (this.blockchair as BlockchairBackend).getTip(opts);
    if (id === 'sochain') return (this.sochain as SoChainBackend).getTip(opts);
    return (this.dogechain as DogechainBackend).getTip(opts);
  }

  /** Second services for a cross-check: another operator first; among those, the one with the most room. */
  private secondCandidates(first: PublicServiceId): PublicServiceId[] {
    const rank: Record<PublicServiceId, number> = { blockchair: 0, sochain: 1, dogechain: 2, blockcypher: 3 };
    return this.configured()
      .filter((id) => id !== first && !this.pausedUntil(id) && !this.isDown(id))
      .sort((a, b) => Number(OPERATOR[a] === OPERATOR[first]) - Number(OPERATOR[b] === OPERATOR[first]) || rank[a] - rank[b]);
  }

  private crossDue(): boolean {
    const cc = this.lastCrossCheck;
    if (!cc || cc.agree === false) return true;
    const every = this.crossUsedBlockCypher && (this.sochain || this.dogechain) ? this.crossBcMs : this.crossMs;
    return this.now() - cc.at >= every;
  }

  private allowance(id: PublicServiceId): { remaining?: number; limit?: number; per?: string } {
    if (id === 'sochain' && this.sochain?.serverLimit) {
      const l = this.sochain.serverLimit;
      const counted = this.sochain.http.budget.remaining('day');
      // The service's own count was read at `l.at`; requests since then are in this device's count.
      return { remaining: Math.max(0, Math.min(l.remaining, counted ?? l.remaining)), limit: l.limit, per: 'day' };
    }
    const per = id === 'blockcypher' ? 'hour' : id === 'sochain' ? 'day' : 'minute';
    const w = this.client(id).budget.status().windows.find((x) => x.label === per);
    return w ? { remaining: w.remaining, limit: w.max, per } : {};
  }

  private sendPaused(until: number, what: string, cause?: unknown): BackendError {
    const hhmm = new Date(until).toTimeString().slice(0, 5);
    return new BackendError('RATE_LIMITED', `${what} until ${hhmm}. Your payment was not sent.`, { retryAt: until, service: 'BlockCypher', ...(cause !== undefined ? { cause } : {}) });
  }
}

function withService(e: BackendError, service: string): BackendError {
  return new BackendError(e.code, e.message, {
    ...(e.status !== undefined ? { status: e.status } : {}),
    ...(e.rpcCode !== undefined ? { rpcCode: e.rpcCode } : {}),
    ...(e.causes !== undefined ? { causes: e.causes } : {}),
    ...(e.retryAt !== undefined ? { retryAt: e.retryAt } : {}),
    ...(e.cause !== undefined ? { cause: e.cause } : {}),
    service,
  });
}
