import { BackendError, isBackendError } from './errors.js';
import type {
  AddressTransactionsOptions,
  BackendCapabilities,
  BackendMethod,
  ChainBackend,
  DogeNetwork,
  FeeEstimateOptions,
  FeeEstimates,
  RequestOptions,
  Transaction,
  Utxo,
  UtxoLookup,
} from './types.js';
import type { DisagreementGroup } from './errors.js';

/** Reads that can be cross-checked between backends. Raw transactions are self-verifying (hash == txid) and are never compared. */
export type AgreementMethod = 'getTransaction' | 'getAddressUtxos' | 'getTipHeight' | 'getAddressTransactions' | 'getUtxo';

/**
 * Makes a {@link FallbackBackend} ask several backends and compare answers: how many must agree
 * and which reads need it.
 */
export interface AgreementOptions {
  /** How many backends must return the same answer. Must be between 2 and the number of backends. */
  quorum: number;
  /**
   * Which reads require agreement. Default: getTransaction, getAddressUtxos and getUtxo.
   *
   * `getAddressTransactions` is opt-in because of its cost: every agreeing backend must serve the whole
   * history window, so with quorum N you pay about N times the requests and bandwidth (each backend
   * also pages through `/txs/chain/...`, 25 transactions per request) and the call is as slow as the
   * slowest backend asked. The benefit: a single server cannot hide, add or alter a transaction
   * (outputs, input outpoints, confirmation block) without being outvoted. Two honest servers at
   * different tips can disagree for a block or two, so expect an occasional BAD_RESPONSE and retry.
   * The answers are compared as sets: order does not matter, `fee` and block time are ignored.
   */
  critical?: readonly AgreementMethod[];
  /** Backends' tips may differ by a block or two; heights within this distance agree. Default 1. */
  tipHeightTolerance?: number;
}

/** Settings of a {@link FallbackBackend}: optional agreement between backends and network checking. */
export interface FallbackOptions {
  /** Require N backends to agree on critical reads. Omit for plain fail-over. */
  agreement?: AgreementOptions;
  /**
   * Check every backend's network (genesis hash) before it serves a request, and refuse with
   * WRONG_NETWORK when backends report different networks. Default true. A backend whose network
   * cannot be read yet (offline) is skipped for that call and checked again on the next one; a backend
   * without `getNetwork` (a custom ChainBackend) is used unchecked unless `expectedNetwork` is set.
   * Cost: one extra small request per backend on the first call (Core: two RPC calls), cached afterwards.
   */
  verifyNetwork?: boolean;
  /** Require all backends to serve this network (implies the check above, and refuses backends that cannot report theirs). */
  expectedNetwork?: Exclude<DogeNetwork, 'unknown'>;
  name?: string;
}

const DEFAULT_CRITICAL: readonly AgreementMethod[] = ['getTransaction', 'getAddressUtxos', 'getUtxo'];

/**
 * Wraps several backends.
 *
 * Plain mode: each call goes to the first backend that supports the method and succeeds; failures
 * (network, HTTP, timeout, malformed response) fall through to the next one. UNSUPPORTED backends are
 * skipped silently. This is for AVAILABILITY only: the first answer is trusted as much as that server.
 *
 * Agreement mode (`agreement.quorum = N`): critical reads are sent to backends in order until N of
 * them return an identical answer; if that is impossible the call fails with BAD_RESPONSE instead of
 * guessing. This protects against ONE lying or stale server, not against several colluding servers or
 * servers sharing the same upstream. Disagreement can also be harmless lag (one server has seen a
 * block the other has not), so expect occasional failures and retry.
 *
 * broadcastTransaction goes to the backends in order until one accepts; it never needs agreement
 * (the txid is checked against the transaction you sent).
 */
export class FallbackBackend implements ChainBackend {
  readonly name: string;
  readonly capabilities: BackendCapabilities;
  private readonly backends: readonly ChainBackend[];
  private readonly quorum: number;
  private readonly critical: ReadonlySet<AgreementMethod>;
  private readonly tol: number;
  private readonly verifyNetwork: boolean;
  private readonly expected: DogeNetwork | undefined;
  private readonly nets = new Map<ChainBackend, DogeNetwork>();
  private readonly netPending = new Map<ChainBackend, Promise<DogeNetwork>>();

  constructor(backends: readonly ChainBackend[], options: FallbackOptions = {}) {
    if (!Array.isArray(backends) || backends.length === 0) throw new TypeError('FallbackBackend needs at least one backend');
    this.backends = [...backends];
    this.name = options.name ?? `fallback(${backends.map((b) => b.name).join(',')})`;
    const a = options.agreement;
    this.quorum = a?.quorum ?? 1;
    if (!Number.isInteger(this.quorum) || this.quorum < 1 || this.quorum > backends.length) {
      throw new RangeError('agreement.quorum must be an integer between 1 and the number of backends');
    }
    this.critical = new Set(this.quorum > 1 ? a?.critical ?? DEFAULT_CRITICAL : []);
    this.tol = a?.tipHeightTolerance ?? 1;
    this.expected = options.expectedNetwork;
    if (this.expected !== undefined && !['mainnet', 'testnet', 'regtest'].includes(this.expected)) throw new TypeError("expectedNetwork must be 'mainnet', 'testnet' or 'regtest'");
    this.verifyNetwork = options.verifyNetwork ?? true;
    const caps = {} as BackendCapabilities;
    for (const m of METHODS) caps[m] = backends.some((b) => b.capabilities[m] === true);
    this.capabilities = caps;
  }

  getTipHeight(opts: RequestOptions = {}): Promise<number> {
    return this.critical.has('getTipHeight')
      ? this.agree('getTipHeight', (b) => b.getTipHeight(opts), tipKey, (v) => tipGroups(v, this.tol), tipReduce)
      : this.first('getTipHeight', (b) => b.getTipHeight(opts));
  }

  getAddressUtxos(address: string, opts: RequestOptions = {}): Promise<Utxo[]> {
    return this.critical.has('getAddressUtxos')
      ? this.agree('getAddressUtxos', (b) => b.getAddressUtxos(address, opts), utxosKey)
      : this.first('getAddressUtxos', (b) => b.getAddressUtxos(address, opts));
  }

  getAddressTransactions(address: string, opts: AddressTransactionsOptions = {}): Promise<Transaction[]> {
    return this.critical.has('getAddressTransactions')
      ? this.agree('getAddressTransactions', (b) => b.getAddressTransactions(address, opts), historyKey, undefined, undefined, historyExplain, (v) => `${v.length} transaction${v.length === 1 ? '' : 's'}`)
      : this.first('getAddressTransactions', (b) => b.getAddressTransactions(address, opts));
  }

  getTransaction(txid: string, opts: RequestOptions = {}): Promise<Transaction | null> {
    return this.critical.has('getTransaction')
      ? this.agree('getTransaction', (b) => b.getTransaction(txid, opts), txKey)
      : this.first('getTransaction', (b) => b.getTransaction(txid, opts));
  }

  getRawTransaction(txid: string, opts: RequestOptions = {}): Promise<string | null> {
    return this.first('getRawTransaction', (b) => b.getRawTransaction(txid, opts));
  }

  async broadcastTransaction(hex: string, opts: RequestOptions = {}): Promise<string> {
    const { list, errors } = await this.usable(opts);
    for (const b of list) {
      if (!b.capabilities.broadcastTransaction) continue;
      try {
        return await b.broadcastTransaction(hex, opts);
      } catch (e) {
        if (isTypeError(e)) throw e;
        errors.push(e);
      }
    }
    throw this.combine('broadcastTransaction', errors);
  }

  getFeeEstimates(opts: FeeEstimateOptions = {}): Promise<FeeEstimates> {
    return this.first('getFeeEstimates', (b) => b.getFeeEstimates(opts));
  }

  getUtxo(txid: string, vout: number, opts: RequestOptions = {}): Promise<UtxoLookup> {
    const run = (b: ChainBackend): Promise<UtxoLookup> => (b.getUtxo as NonNullable<ChainBackend['getUtxo']>)(txid, vout, opts);
    return this.critical.has('getUtxo')
      ? this.agree('getUtxo', run, utxoKey, undefined, undefined, undefined, (v) => v.state)
      : this.first('getUtxo', run);
  }

  /**
   * The one network all backends agree on. Asks every backend that can report it (cached after the first
   * success). Throws WRONG_NETWORK when they differ (or differ from `expectedNetwork`). Backends that
   * report `unknown` agree only with each other. UNSUPPORTED when no backend can report a network.
   */
  async getNetwork(opts: RequestOptions = {}): Promise<DogeNetwork> {
    const { errors } = await this.checkNetworks(opts);
    const seen = [...this.nets.values()];
    if (seen.length === 0) {
      throw errors.length ? this.combine('getNetwork', errors) : new BackendError('UNSUPPORTED', `${this.name}: no backend can report its network.`);
    }
    return seen[0] as DogeNetwork;
  }

  /**
   * Backends allowed to serve the next call: network known and consistent, or (when checking is off or
   * the backend cannot report one) unchecked. Throws WRONG_NETWORK on a mix.
   */
  private async usable(opts: RequestOptions = {}): Promise<{ list: ChainBackend[]; errors: unknown[] }> {
    if (!this.verifyNetwork && this.expected === undefined) return { list: [...this.backends], errors: [] };
    const { errors, failed, unverifiable } = await this.checkNetworks(opts);
    const list = this.backends.filter((b) => !failed.has(b) && !(this.expected !== undefined && unverifiable.has(b)));
    return { list, errors };
  }

  private async checkNetworks(opts: RequestOptions): Promise<{ errors: unknown[]; failed: Set<ChainBackend>; unverifiable: Set<ChainBackend> }> {
    const errors: unknown[] = [];
    const failed = new Set<ChainBackend>();
    const unverifiable = new Set<ChainBackend>();
    await Promise.all(
      this.backends.map(async (b) => {
        if (typeof b.getNetwork !== 'function' || b.capabilities.getNetwork === false) {
          unverifiable.add(b);
          return;
        }
        if (this.nets.has(b)) return;
        let p = this.netPending.get(b);
        if (!p) {
          p = b.getNetwork(opts.signal ? { signal: opts.signal } : {}).finally(() => this.netPending.delete(b));
          this.netPending.set(b, p);
        }
        try {
          this.nets.set(b, await p);
        } catch (e) {
          if (isTypeError(e)) throw e;
          if (isBackendError(e) && e.code === 'UNSUPPORTED') {
            unverifiable.add(b);
            return;
          }
          failed.add(b);
          errors.push(e);
        }
      }),
    );
    // Conflicts: group by reported network.
    const byNet = new Map<DogeNetwork, string[]>();
    for (const [b, n] of this.nets) byNet.set(n, [...(byNet.get(n) ?? []), b.name]);
    const wrong = this.expected === undefined ? byNet.size > 1 : [...byNet.keys()].some((n) => n !== this.expected);
    if (wrong) {
      const parts = [...byNet].map(([n, names]) => `${names.join(', ')} report${names.length === 1 ? 's' : ''} ${n}`).join('; ');
      const lead = this.expected === undefined ? 'backends serve different networks' : `expected ${this.expected} but not every backend serves it`;
      throw new BackendError('WRONG_NETWORK', `${this.name}: ${lead} (${parts}). Fix the endpoint list: a FallbackBackend never mixes networks.`, {
        ...(this.expected !== undefined ? { expectedNetwork: this.expected } : {}),
        ...(byNet.size === 1 ? { actualNetwork: [...byNet.keys()][0] as string } : {}),
        disagreement: [...byNet].map(([n, names]) => ({ backends: names, summary: n })),
      });
    }
    return { errors, failed, unverifiable };
  }

  private async first<T>(method: BackendMethod, run: (b: ChainBackend) => Promise<T>): Promise<T> {
    const { list, errors } = await this.usable();
    for (const b of list) {
      if (!b.capabilities[method]) continue;
      try {
        return await run(b);
      } catch (e) {
        if (isTypeError(e)) throw e;
        errors.push(e);
      }
    }
    throw this.combine(method, errors);
  }

  private async agree<T>(
    method: BackendMethod,
    run: (b: ChainBackend) => Promise<T>,
    key: (v: T) => string,
    grouper?: (values: T[]) => T[][],
    reduce: (group: T[]) => T = (g) => g[0] as T,
    explain?: (answers: { backend: string; value: T }[]) => string,
    summarize: (v: T) => string = (v) => key(v).slice(0, 60),
  ): Promise<T> {
    const { list, errors } = await this.usable();
    const answers: { backend: string; value: T }[] = [];
    const capable = list.filter((b) => b.capabilities[method]);
    if (capable.length < this.quorum) {
      if (errors.length > 0) throw this.combine(method, errors);
      throw new BackendError('UNSUPPORTED', `${this.name}: ${method} needs ${this.quorum} agreeing backends but only ${capable.length} support it.`);
    }
    const groupsOf = (): T[][] => (grouper ? grouper(answers.map((a) => a.value)) : groupByKey(answers.map((a) => a.value), key));
    for (let i = 0; i < capable.length; i++) {
      const b = capable[i] as ChainBackend;
      try {
        answers.push({ backend: b.name, value: await run(b) });
      } catch (e) {
        if (isTypeError(e)) throw e;
        errors.push(e);
      }
      const groups = groupsOf();
      const hit = groups.find((g) => g.length >= this.quorum);
      if (hit) return reduce(hit);
      const best = groups.reduce((m, g) => Math.max(m, g.length), 0);
      if (best + (capable.length - i - 1) < this.quorum) break; // quorum can no longer be reached
    }
    if (answers.length === 0) throw this.combine(method, errors);
    // Name which backends gave which answer (strict key equality; for tip heights the clusters are the grouper's).
    const named = new Map<string, { backends: string[]; value: T }>();
    for (const a of answers) {
      const k = key(a.value);
      const g = named.get(k);
      if (g) g.backends.push(a.backend);
      else named.set(k, { backends: [a.backend], value: a.value });
    }
    const disagreement: DisagreementGroup[] = [...named.values()].map((g) => ({ backends: g.backends, summary: summarize(g.value) }));
    const detail = explain ? explain(answers) : [...named.values()].map((g) => `${g.backends.join('+')}=${key(g.value).slice(0, 60)}`).join('; ');
    const who = disagreement.map((g) => `[${g.backends.join(', ')}] answered ${g.summary}`).join(' but ');
    throw new BackendError(
      'BAD_RESPONSE',
      `${this.name}: backends did not reach agreement on ${method} (need ${this.quorum}; ${answers.length} answered${errors.length ? `, ${errors.length} failed` : ''}): ${detail}${explain ? ` | ${who}` : ''}`,
      { causes: errors, disagreement },
    );
  }

  private combine(method: BackendMethod, errors: unknown[]): BackendError {
    if (errors.length === 0) return new BackendError('UNSUPPORTED', `${this.name}: no backend supports ${method}.`);
    const be = errors.filter(isBackendError);
    if (be.length === errors.length && be.every((e) => e.code === 'UNSUPPORTED')) {
      return new BackendError('UNSUPPORTED', `${this.name}: no backend supports ${method}.`, { causes: errors });
    }
    const rejected = be.find((e) => e.code === 'REJECTED');
    const lead = rejected ?? be.find((e) => e.code !== 'UNSUPPORTED') ?? be[0];
    return new BackendError(lead?.code ?? 'NETWORK', `${this.name}: all backends failed for ${method}; first error: ${lead?.message ?? String(errors[0])}`, {
      causes: errors,
      ...(lead?.status !== undefined ? { status: lead.status } : {}),
      ...(lead?.rpcCode !== undefined ? { rpcCode: lead.rpcCode } : {}),
      ...(lead?.retryAt !== undefined ? { retryAt: lead.retryAt } : {}),
    });
  }
}

const METHODS: readonly BackendMethod[] = [
  'getTipHeight',
  'getAddressUtxos',
  'getAddressTransactions',
  'getTransaction',
  'getRawTransaction',
  'broadcastTransaction',
  'getFeeEstimates',
  'getNetwork',
  'getUtxo',
];

/** Programmer errors (bad arguments) must not be retried on other backends. */
function isTypeError(e: unknown): boolean {
  return e instanceof TypeError || e instanceof RangeError;
}

const json = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

function txKey(t: Transaction | null): string {
  if (t === null) return 'not-found';
  return json({
    txid: t.txid,
    outputs: t.outputs.map((o) => [o.index, o.valueKoinu, o.address ?? null, o.scriptPubKeyHex ?? null]),
    // inputs: outpoints always; the previous output's value/address/script when the server gave them.
    inputs: t.inputs ? t.inputs.map((i) => [i.txid, i.vout, i.coinbase, i.prevout ? [i.prevout.valueKoinu, i.prevout.address ?? null, i.prevout.scriptPubKeyHex ?? null] : null]) : null,
    confirmed: t.status.confirmed,
    // block identity (hash, else height) pins the confirmation depth; time and fee are not compared.
    block: t.status.confirmed ? t.status.blockHash ?? t.status.blockHeight ?? null : null,
    height: t.status.confirmed ? t.status.blockHeight ?? null : null,
  });
}

function utxosKey(list: Utxo[]): string {
  return json(
    list
      .map((u) => [u.txid, u.vout, u.valueKoinu, u.status.confirmed])
      .sort((a, b) => (String(a[0]) + String(a[1]) < String(b[0]) + String(b[1]) ? -1 : 1)),
  );
}

/** Conservative tip: the lowest height among the agreeing set (fewer confirmations, never more). */
function tipReduce(g: number[]): number {
  return Math.min(...g);
}

function groupByKey<T>(values: T[], key: (v: T) => string): T[][] {
  const map = new Map<string, T[]>();
  for (const v of values) {
    const k = key(v);
    const g = map.get(k);
    if (g) g.push(v);
    else map.set(k, [v]);
  }
  return [...map.values()];
}

function tipKey(h: number): string {
  return String(h);
}

/** Groups heights into clusters whose members are within `tol` of the cluster's lowest member. */
function tipGroups(heights: number[], tol: number): number[][] {
  const sorted = [...heights].sort((a, b) => a - b);
  const groups: number[][] = [];
  for (const h of sorted) {
    const g = groups.find((x) => h - (x[0] as number) <= tol);
    if (g) g.push(h);
    else groups.push([h]);
  }
  return groups;
}

/** Order-independent identity of a history: one entry per transaction. */
function historyKey(list: Transaction[]): string {
  return json(list.map((t) => txKey(t)).sort());
}

function utxoKey(r: UtxoLookup): string {
  if (r.state === 'unknown') return 'unknown';
  if (r.state === 'spent') return json({ state: 'spent', by: r.spentBy ? [r.spentBy.txid, r.spentBy.vin] : null });
  const u = r.utxo;
  return json({
    state: 'unspent',
    value: u.valueKoinu,
    address: u.address ?? null,
    script: u.scriptPubKeyHex ?? null,
    confirmed: u.status.confirmed,
    height: u.status.confirmed ? u.status.blockHeight ?? null : null,
  });
}

/** Lists which backend reports, lacks or alters which transaction (at most 5 lines). */
function historyExplain(answers: { backend: string; value: Transaction[] }[]): string {
  const perTx = new Map<string, Map<string, string[]>>(); // txid -> key -> backends
  for (const a of answers) {
    for (const t of a.value) {
      const m = perTx.get(t.txid) ?? new Map<string, string[]>();
      const k = txKey(t);
      m.set(k, [...(m.get(k) ?? []), a.backend]);
      perTx.set(t.txid, m);
    }
  }
  const lines: string[] = [];
  for (const [txid, m] of perTx) {
    const reporters = [...m.values()].flat();
    const missing = answers.map((a) => a.backend).filter((n) => !reporters.includes(n));
    if (missing.length > 0) lines.push(`${txid.slice(0, 12)}... reported by ${reporters.join(', ')} but not by ${missing.join(', ')}`);
    else if (m.size > 1) lines.push(`${txid.slice(0, 12)}... differs: ${[...m.values()].map((b) => b.join('+')).join(' vs ')} disagree on its contents or confirmation`);
  }
  if (lines.length === 0) return 'the lists differ';
  return lines.slice(0, 5).join('; ') + (lines.length > 5 ? `; and ${lines.length - 5} more` : '');
}
