import { BackendError } from './errors.js';
import { checkTimeout, excerpt, httpRequest, parseBaseUrl, resolveFetch, type FetchLike } from './http.js';
import { parseJsonExact, type JsonValue } from './json.js';
import { networkFromGenesisHash } from './networks.js';
import { parseTransaction } from './esplora-parse.js';
import type { AddressTransactionsOptions, BackendCapabilities, DogeNetwork, RequestOptions, Transaction } from './types.js';
import { asArray, asTxid, assertAddress, bad, normalizeTxid } from './validate.js';

/*
 * Endpoint and field facts (confirmed from the electrs-doge sources, commit f446785, src/rest.rs):
 *   GET  /blocks/tip/height                       text/plain decimal                (rest.rs:613)
 *   GET  /address/:a/utxo                          [{txid, vout, status, value}]     (rest.rs:845-866, UtxoValue rest.rs:~350)
 *   GET  /address/:a/txs                           up to 50 mempool + first 25 confirmed (rest.rs:~744-780)
 *   GET  /address/:a/txs/chain/:last_seen_txid     next 25 confirmed after the txid  (rest.rs:~783-813)
 *   GET  /tx/:txid                                 TransactionValue                  (rest.rs:875)
 *   GET  /tx/:txid/hex                             text/plain hex                    (rest.rs:887)
 *   POST /tx   (body = raw hex)                    text/plain txid; errors are HTTP 400 text (rest.rs:978-992)
 *   GET  /fee-estimates                            {"<blocks>": <float sat/vB>}      (rest.rs:1008; daemon.rs:555 multiplies BTC/kB by 100000)
 *   TransactionStatus {confirmed, block_height?, block_hash?, block_time?}           (src/util/transaction.rs:19)
 *   TxOutValue {scriptpubkey, scriptpubkey_asm, scriptpubkey_type, scriptpubkey_address?, value u64} (rest.rs:~265-345)
 *   GET  /block-height/:h                          text/plain block hash             (rest.rs:623-631; 404 "Block not found")
 *   GET  /tx/:txid/outspend/:vout                  {spent, txid?, vin?, status?}     (rest.rs:947-963; spent:false also for unknown outpoints)
 *   Errors are text/plain bodies with the status from HttpError (rest.rs:496-515); 404 "Transaction not found".
 *   CHAIN_TXS_PER_PAGE = 25, MAX_MEMPOOL_TXS = 50 (rest.rs:42-43).
 */

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_PAGE_SIZE = 25;
const MAX_LIMIT = 1000;

/** Settings of an {@link EsploraBackend} or {@link EsploraLiteBackend}. `baseUrl` is required: there is no default endpoint. */
export interface EsploraOptions {
  /** Base URL of an Esplora-compatible API, e.g. your own electrs-doge. Required: DogeJS ships no default endpoint. */
  baseUrl: string;
  /** Per-request deadline covering headers and body. Default 15000. */
  timeoutMs?: number;
  /** Largest accepted response body (characters). Default 8 MiB. */
  maxResponseBytes?: number;
  /** Confirmed transactions per history page; electrs-doge uses 25 (CHAIN_TXS_PER_PAGE). */
  chainPageSize?: number;
  /** Extra request headers (e.g. an API key for a hosted explorer). Never logged. */
  headers?: Record<string, string>;
  /** Fail with BAD_RESPONSE when a transaction has no `vin` (electrs-doge always sends it). Default false: `inputs` is then left undefined. */
  requireInputs?: boolean;
  /** Custom fetch (tests, proxies). Defaults to global fetch. */
  fetch?: FetchLike;
  /** Label used in errors. Default "esplora". */
  name?: string;
}

/**
 * The small Esplora client: only tip height, address history, single transactions and the network check.
 * It is what `@dogejs/backends/lite` exports for web components such as a pay button. It uses the SAME
 * parsers and validation as {@link EsploraBackend} (which extends it): nothing is weakened, the
 * unused methods (UTXOs, raw transactions with SHA-256, broadcast, fee estimates, outspends) are just not here.
 * It is not a full ChainBackend, but it is accepted by `watchAddress`.
 */
export class EsploraLiteBackend {
  readonly name: string;
  readonly capabilities: Partial<BackendCapabilities> = {
    getTipHeight: true,
    getAddressTransactions: true,
    getTransaction: true,
    getNetwork: true,
  };
  protected readonly base: string;
  protected readonly timeoutMs: number;
  protected readonly maxBytes: number;
  protected readonly pageSize: number;
  protected readonly requireInputs: boolean;
  protected readonly headers: Record<string, string>;
  protected readonly fetchImpl: FetchLike;

  constructor(options: EsploraOptions | string) {
    const o: EsploraOptions = typeof options === 'string' ? { baseUrl: options } : options;
    if (!o || typeof o.baseUrl !== 'string') throw new TypeError('EsploraBackend: baseUrl is required (bring your own endpoint).');
    this.base = parseBaseUrl(o.baseUrl, 'EsploraBackend baseUrl');
    this.timeoutMs = checkTimeout(o.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.maxBytes = o.maxResponseBytes ?? DEFAULT_MAX_BYTES;
    this.pageSize = o.chainPageSize ?? DEFAULT_PAGE_SIZE;
    if (!Number.isInteger(this.pageSize) || this.pageSize < 1) throw new RangeError('chainPageSize must be a positive integer');
    this.requireInputs = o.requireInputs === true;
    this.headers = { ...(o.headers ?? {}) };
    this.fetchImpl = resolveFetch(o.fetch);
    this.name = o.name ?? 'esplora';
  }

  async getTipHeight(opts: RequestOptions = {}): Promise<number> {
    const r = await this.send('GET', '/blocks/tip/height', undefined, opts);
    this.expectOk(r, 'GET /blocks/tip/height');
    const text = r.text.trim();
    if (!/^\d{1,10}$/.test(text)) return bad('tip height response', 'a decimal block height');
    return Number(text);
  }

  /**
   * Which network this server indexes: the hash of its block at height 0 (`GET /block-height/0`)
   * compared with the three genesis hashes taken from Dogecoin Core's chainparams.cpp.
   */
  async getNetwork(opts: RequestOptions = {}): Promise<DogeNetwork> {
    const r = await this.send('GET', '/block-height/0', undefined, opts);
    this.expectOk(r, 'GET /block-height/0');
    return networkFromGenesisHash(asTxid(r.text.trim(), 'genesis block hash'));
  }

  async getAddressTransactions(address: string, opts: AddressTransactionsOptions = {}): Promise<Transaction[]> {
    assertAddress(address);
    const limit = opts.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new RangeError(`limit must be an integer from 1 to ${MAX_LIMIT}`);
    const enc = encodeURIComponent(address);
    const out: Transaction[] = [];
    const seen = new Set<string>();
    const add = (list: Transaction[]): number => {
      let newConfirmed = 0;
      for (const tx of list) {
        if (seen.has(tx.txid)) continue;
        seen.add(tx.txid);
        out.push(tx);
        if (tx.status.confirmed) newConfirmed++;
      }
      return newConfirmed;
    };
    // First page: mempool transactions (up to 50) followed by the first page of confirmed ones.
    let page = this.parseTxList(await this.getJson(`/address/${enc}/txs`, opts));
    let confirmedInPage = page.filter((t) => t.status.confirmed);
    let added = add(page);
    // Further pages: /txs/chain/:last_seen_txid, 25 confirmed per page, until a short or empty page.
    const maxPages = Math.ceil(limit / this.pageSize) + 2; // bounds a server that never ends or loops
    for (let n = 0; n < maxPages && out.length < limit; n++) {
      if (confirmedInPage.length < this.pageSize || added === 0) break;
      const last = confirmedInPage[confirmedInPage.length - 1] as Transaction;
      page = this.parseTxList(await this.getJson(`/address/${enc}/txs/chain/${last.txid}`, opts));
      confirmedInPage = page.filter((t) => t.status.confirmed);
      if (confirmedInPage.length !== page.length) return bad('chain page', 'confirmed transactions only');
      added = add(page);
    }
    return out.slice(0, limit);
  }

  async getTransaction(txid: string, opts: RequestOptions = {}): Promise<Transaction | null> {
    const id = normalizeTxid(txid);
    const r = await this.send('GET', `/tx/${id}`, undefined, opts);
    if (r.status === 404 && /^transaction not found/i.test(r.text.trim())) return null;
    this.expectOk(r, 'GET /tx/:txid');
    const tx = parseTransaction(parseJsonExact(r.text), 'tx', this.requireInputs);
    if (tx.txid !== id) throw new BackendError('BAD_RESPONSE', 'Server returned a different transaction than the one requested.');
    return tx;
  }

  // --- internals ---

  protected parseTxList(json: JsonValue): Transaction[] {
    return asArray(json, 'transaction list').map((item, i) => parseTransaction(item, `txs[${i}]`, this.requireInputs));
  }

  protected async getJson(path: string, opts: RequestOptions): Promise<JsonValue> {
    const r = await this.send('GET', path, undefined, opts);
    this.expectOk(r, `GET ${path.replace(/\/[1-9A-HJ-NP-Za-km-z]{25,64}(?=\/|$)/g, '/:address').replace(/[0-9a-f]{64}/g, ':txid').replace(/\/outspend\/\d+$/, '/outspend/:vout')}`);
    return parseJsonExact(r.text);
  }

  protected send(method: 'GET' | 'POST', path: string, body: string | undefined, opts: RequestOptions) {
    const init: RequestInit = {
      method,
      headers: { accept: method === 'GET' ? 'application/json, text/plain' : 'text/plain', ...(body !== undefined ? { 'content-type': 'text/plain' } : {}), ...this.headers },
      credentials: 'omit',
      cache: 'no-store',
      ...(body !== undefined ? { body } : {}),
    };
    return httpRequest(this.fetchImpl, this.base + path, init, { timeoutMs: this.timeoutMs, maxBytes: this.maxBytes, signal: opts.signal }, `${this.name} ${method}`);
  }

  protected expectOk(r: { status: number; ok: boolean; text: string }, what: string): void {
    if (!r.ok) throw new BackendError('HTTP', `${this.name}: HTTP ${r.status} for ${what}: ${excerpt(r.text)}`, { status: r.status });
  }
}
