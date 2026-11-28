import { addressForScriptHex, inputAddress, scriptHexForAddress } from './address.js';
import { BLOCKCYPHER_FREE_LIMITS, type BudgetStatus } from './budget.js';
import { BackendError } from './errors.js';
import { excerpt } from './http.js';
import { parseJsonExact, RawNumber, type JsonValue } from './json.js';
import { NULL_TXID, U32_MAX } from './esplora-parse.js';
import { decodeRawTx } from './rawtx.js';
import { ServiceClient, type PublicServiceClientOptions } from './service.js';
import { txidOfRawHex } from './sha256.js';
import type {
  AddressTransactionsOptions,
  BackendCapabilities,
  ChainBackend,
  DogeNetwork,
  FeeEstimateOptions,
  FeeEstimates,
  RequestOptions,
  Transaction,
  TxInput,
  TxOutput,
  TxStatus,
  Utxo,
} from './types.js';
import { asArray, asBool, asHex, asKoinu, asObject, asSafeInt, asString, asTxid, bad, isHex, MAX_MONEY, normalizeTxid, opt, type JsonObject } from './validate.js';

/*
 * BlockCypher Dogecoin API (https://api.blockcypher.com/v1/doge/main). Shapes as captured from a
 * browser on 2026-11-28 (see the package README, "Free public services"):
 *   GET /                                     {name:"DOGE.main", height, hash, time, previous_hash, ...}
 *   GET /addrs/:a/balance                     {address,total_received,total_sent,balance,unconfirmed_balance,final_balance,n_tx,unconfirmed_n_tx,final_n_tx}
 *   GET /addrs/:a?unspentOnly=true&includeScript=true&limit=N[&before=H]
 *                                             {address,balance,unconfirmed_balance,final_balance,n_tx,txrefs:[...],unconfirmed_txrefs?:[...],hasMore?}
 *       txref {tx_hash,block_height,tx_input_n:-1,tx_output_n,value,ref_balance,spent,confirmations,confirmed,double_spend,script}
 *   GET /txs/:hash?includeHex=true&limit=N    {hash,hex,block_hash?,block_height,confirmations,confirmed?,inputs:[...],outputs:[...],fees,vin_sz,vout_sz,...}
 *   GET /addrs/notanaddress/balance           404 {"error":"Wallet notanaddress not found"}
 *   POST /txs/push {"tx":hex}                 invalid tx: 400 {"error":"Error validating transaction: ..."}
 * Documented by BlockCypher but NOT exercised live by DogeJS:
 *   GET /addrs/:a/full?limit=N&includeHex=true[&before=H]   same envelope as /addrs/:a with txs:[<the /txs shape>]
 *   POST /txs/push success: 201 {"tx":{...,"hash"}};  batching "/addrs/a;b;c/balance" (an array).
 * Free limits (per IP, published): 3/s, 100/h, 1000/day; HTTP 429 above them. The rate-limit headers
 * are not readable from a page, so the client counts its own requests (RequestBudget).
 */

/** The public BlockCypher Dogecoin mainnet API. */
export const BLOCKCYPHER_MAINNET_URL = 'https://api.blockcypher.com/v1/doge/main';

/** Dogecoin Core's recommended fee rate: RECOMMENDED_MIN_TX_FEE = COIN / 100 per 1000 bytes (src/policy/policy.h:23). */
export const RECOMMENDED_FEE_KOINU_PER_KB = 1_000_000n;

const UTXO_PAGE = 200;
const UTXO_MAX_PAGES = 10;
const FULL_PAGE = 50;
const TIP_TTL_MS = 60_000;
const NET = 'mainnet' as const;

/** Settings of a {@link BlockCypherBackend}. */
export interface BlockCypherOptions extends PublicServiceClientOptions {
  /** How long a reported chain tip is reused (ms). Default 60000. */
  tipCacheMs?: number;
}

/** Balance of one address as BlockCypher reports it (koinu; exact for any size). */
export interface AddressBalance {
  address: string;
  /** Confirmed balance. */
  confirmedKoinu: bigint;
  /** Change from unconfirmed transactions: negative while a payment from the address is pending. */
  unconfirmedKoinu: bigint;
  /** confirmed + unconfirmed. */
  finalKoinu: bigint;
  totalReceivedKoinu: bigint;
  totalSentKoinu: bigint;
  /** Transactions (confirmed / unconfirmed). */
  txCount: number;
  unconfirmedTxCount: number;
}

/** A chain tip: height and block hash. */
export interface ChainTip {
  height: number;
  hash: string;
}

/**
 * ChainBackend for the free BlockCypher Dogecoin API (mainnet only; BlockCypher has no Dogecoin
 * test network). No API key: the browser calls it directly, so the limits apply to the visitor's IP.
 *
 * Nothing a response says about an address, script or amount is used without a local check:
 * - addresses are checked (Base58Check, mainnet version) before any request, and every response
 *   must name exactly the address asked for;
 * - every unspent output's script must be the script this package derives for that address;
 * - transactions come with their raw hex, which must hash to the txid; outputs (values, scripts,
 *   addresses) and input outpoints are read from that hex, and the JSON must agree with it;
 *   an input's owner is derived from its signature script (public key or redeem script hash);
 * - amounts are parsed from the JSON text with BigInt (exact above 2^53).
 * What cannot be checked here: whether an unspent output is really unspent, an input's previous
 * value, and confirmations (BlockCypher sends no block headers). See the README, "What you are trusting".
 *
 * Every request first takes a slot from the {@link RequestBudget} (`budget`), identical reads are
 * shared and cached briefly, and the chain tip is also learned from confirmation counts in answers.
 * There is no fee estimate: `getFeeEstimates` returns Dogecoin Core's recommended rate with `source: 'default'`.
 */
export class BlockCypherBackend implements ChainBackend {
  readonly name: string;
  readonly capabilities: BackendCapabilities = {
    getTipHeight: true,
    getAddressUtxos: true,
    getAddressTransactions: true,
    getTransaction: true,
    getRawTransaction: true,
    broadcastTransaction: true,
    // No estimate from the service: the recommended default rate is returned and marked as such.
    getFeeEstimates: true,
    getNetwork: true,
    getUtxo: false,
  };
  readonly http: ServiceClient;
  private readonly now: () => number;
  private readonly tipTtl: number;
  private tipHint: { height: number; at: number } | undefined;
  /** Verified raw hex by txid (immutable: kept for the session). */
  private readonly rawHex = new Map<string, string>();
  /** Parsed transactions by txid, with the time they were read. */
  private readonly txs = new Map<string, { tx: Transaction; at: number }>();
  /** Per address: a fingerprint of the newest history page, so an unchanged address reuses its UTXO list. */
  private readonly historyPrint = new Map<string, { print: string; at: number; seq: number }>();
  private readonly utxoMemo = new Map<string, { print: string; at: number; seq: number; utxos: Utxo[] }>();
  private printSeq = 0;

  constructor(options: BlockCypherOptions = {}) {
    this.http = new ServiceClient(options, { baseUrl: BLOCKCYPHER_MAINNET_URL, limits: BLOCKCYPHER_FREE_LIMITS, name: options.name ?? 'BlockCypher' });
    this.name = this.http.name;
    this.now = options.now ?? Date.now;
    this.tipTtl = options.tipCacheMs ?? TIP_TTL_MS;
  }

  /** Remaining requests (per second, hour and day) as counted on this device. */
  budgetStatus(): BudgetStatus {
    return this.http.budget.status();
  }

  /** The service's chain tip (height and hash) from `GET /`. */
  async getTip(opts: RequestOptions = {}): Promise<ChainTip> {
    const o = await this.getJson('/', 'GET /', opts, this.tipTtl);
    const name = asString(o.name, 'name', 40);
    if (name !== 'DOGE.main') return bad('name', '"DOGE.main" (this client serves the Dogecoin main network only)');
    const tip = { height: asSafeInt(o.height, 'height'), hash: asTxid(o.hash, 'hash') };
    this.noteTip(tip.height);
    return tip;
  }

  async getTipHeight(opts: RequestOptions = {}): Promise<number> {
    if (this.tipHint && this.now() - this.tipHint.at < this.tipTtl) return this.tipHint.height;
    return (await this.getTip(opts)).height;
  }

  /**
   * `mainnet` when the service names its chain "DOGE.main". BlockCypher offers no genesis-hash
   * route in the shapes DogeJS verified, so this is weaker than the Esplora check: it relies on the
   * service's chain name and URL. {@link PublicServiceBackend} adds a tip-hash comparison with Blockchair.
   */
  async getNetwork(opts: RequestOptions = {}): Promise<DogeNetwork> {
    const o = await this.getJson('/', 'GET /', opts, this.tipTtl);
    const name = asString(o.name, 'name', 40);
    if (name !== 'DOGE.main') return 'unknown';
    this.noteTip(asSafeInt(o.height, 'height'));
    asTxid(o.hash, 'hash');
    return 'mainnet';
  }

  /** Balance of one address (one request). */
  async getAddressBalance(address: string, opts: RequestOptions = {}): Promise<AddressBalance> {
    const list = await this.getAddressBalances([address], opts);
    return list[0] as AddressBalance;
  }

  /**
   * Balances of several addresses, batched three per HTTP call ("/addrs/a;b;c/balance"). Batching saves
   * round trips, not budget: each address counts as one request. Results are in the order asked.
   */
  async getAddressBalances(addresses: readonly string[], opts: RequestOptions = {}): Promise<AddressBalance[]> {
    if (!Array.isArray(addresses) || addresses.length === 0) throw new TypeError('addresses must be a non-empty list');
    for (const a of addresses) scriptFor(a);
    const unique = [...new Set(addresses)];
    const found = new Map<string, AddressBalance>();
    for (let i = 0; i < unique.length; i += 3) {
      const chunk = unique.slice(i, i + 3);
      const path = `/addrs/${chunk.map(encodeURIComponent).join(';')}/balance`;
      const r = await this.http.get(path, 'GET /addrs/:address/balance', { signal: opts.signal, cost: chunk.length });
      this.expectOk(r, 'GET /addrs/:address/balance');
      const json = parseJsonExact(r.text);
      const items = chunk.length === 1 && !Array.isArray(json) ? [json] : asArray(json, 'balance list');
      if (items.length !== chunk.length) return bad('balance list', `${chunk.length} entries, one per address asked`);
      for (const [k, item] of items.entries()) {
        const b = parseBalance(asObject(item, `balance[${k}]`), `balance[${k}]`);
        if (!chunk.includes(b.address) || found.has(b.address)) throw new BackendError('BAD_RESPONSE', `${this.name}: the balance answer names an address that was not asked for (or twice).`);
        found.set(b.address, b);
      }
    }
    return addresses.map((a) => found.get(a) as AddressBalance);
  }

  /**
   * Unspent outputs, confirmed and unconfirmed (`/addrs/:a?unspentOnly=true&includeScript=true`, 200
   * per page, at most 10 pages). Each output's script must be this address's script. When the list is
   * complete and nothing is pending, the values must add up to the reported balance.
   * The list is reused while the address's newest history page is unchanged (see getAddressTransactions).
   */
  async getAddressUtxos(address: string, opts: RequestOptions = {}): Promise<Utxo[]> {
    const script = scriptFor(address);
    const memo = this.utxoMemo.get(address);
    const print = this.historyPrint.get(address);
    if (memo && print && print.print === memo.print && print.at >= memo.at && print.seq > memo.seq && this.now() - print.at < 120_000) return memo.utxos.map((u) => ({ ...u, status: { ...u.status } }));
    const enc = encodeURIComponent(address);
    const byOutpoint = new Map<string, Utxo>();
    let before: number | undefined;
    let envelope: JsonObject | undefined;
    let complete = false;
    let pendingSeen = false;
    for (let page = 0; page < UTXO_MAX_PAGES; page++) {
      const q = `?unspentOnly=true&includeScript=true&limit=${UTXO_PAGE}${before !== undefined ? `&before=${before}` : ''}`;
      const o = await this.getJson(`/addrs/${enc}${q}`, 'GET /addrs/:address', opts);
      if (asString(o.address, 'address', 64) !== address) throw new BackendError('BAD_RESPONSE', `${this.name}: the answer is about a different address than the one asked for.`);
      envelope ??= o;
      const confirmedRefs = opt(o, 'txrefs') === undefined ? [] : asArray(o.txrefs, 'txrefs');
      const pendingRefs = opt(o, 'unconfirmed_txrefs') === undefined ? [] : asArray(o.unconfirmed_txrefs, 'unconfirmed_txrefs');
      let added = 0;
      let minHeight = Infinity;
      const take = (item: JsonValue, path: string, confirmedList: boolean): void => {
        const u = this.parseTxref(asObject(item, path), path, script, confirmedList);
        if (u === undefined) return;
        if (!confirmedList) pendingSeen = true;
        if (u.status.confirmed) minHeight = Math.min(minHeight, u.status.blockHeight as number);
        const key = `${u.txid}:${u.vout}`;
        const prev = byOutpoint.get(key);
        if (prev) {
          if (prev.valueKoinu !== u.valueKoinu || prev.status.confirmed !== u.status.confirmed) throw new BackendError('BAD_RESPONSE', `${this.name}: the same output was listed twice with different values.`);
          return;
        }
        byOutpoint.set(key, u);
        added++;
      };
      confirmedRefs.forEach((it, k) => take(it, `txrefs[${k}]`, true));
      pendingRefs.forEach((it, k) => take(it, `unconfirmed_txrefs[${k}]`, false));
      const more = opt(o, 'hasMore') === undefined ? false : asBool(o.hasMore, 'hasMore');
      if (!more) {
        complete = true;
        break;
      }
      if (confirmedRefs.length === 0 || minHeight === Infinity) return bad('txrefs', 'a non-empty page when hasMore is true');
      // `before` returns outputs BELOW a height; asking below minHeight+1 re-reads that block's outputs, so none are skipped.
      if (added === 0) throw new BackendError('BAD_RESPONSE', `${this.name}: the next page of unspent outputs brought nothing new (the listing does not end).`);
      before = minHeight + 1;
    }
    if (!complete) throw new BackendError('UNSUPPORTED', `${this.name}: this address has more than ${UTXO_PAGE * UTXO_MAX_PAGES} unspent outputs, too many for the free service. Use your own server.`);
    const utxos = [...byOutpoint.values()];
    const env = envelope as JsonObject;
    const unconfirmedBalance = asSignedBig(env.unconfirmed_balance, 'unconfirmed_balance');
    if (!pendingSeen && unconfirmedBalance === 0n) {
      const sum = utxos.reduce((s, u) => s + u.valueKoinu, 0n);
      const balance = asBig(env.balance, 'balance');
      if (sum !== balance) throw new BackendError('BAD_RESPONSE', `${this.name}: the unspent outputs (${sum} koinu) do not add up to the reported balance (${balance} koinu).`);
    }
    if (print) this.utxoMemo.set(address, { print: print.print, at: this.now(), seq: print.seq, utxos: utxos.map((u) => ({ ...u, status: { ...u.status } })) });
    return utxos;
  }

  private parseTxref(t: JsonObject, path: string, script: string, confirmedList: boolean): Utxo | undefined {
    const txid = asTxid(t.tx_hash, `${path}.tx_hash`);
    const inputN = asSignedInt(t.tx_input_n, `${path}.tx_input_n`);
    if (inputN !== -1) return bad(`${path}.tx_input_n`, '-1 (an output) in an unspent-only listing');
    const vout = asSafeInt(t.tx_output_n, `${path}.tx_output_n`);
    if (vout > U32_MAX) return bad(`${path}.tx_output_n`, 'an output index');
    const value = asKoinu(t.value, `${path}.value`);
    if (opt(t, 'spent') !== undefined && asBool(t.spent, `${path}.spent`)) return bad(`${path}.spent`, 'false in an unspent-only listing');
    const s = asHex(t.script, `${path}.script`, 10_000);
    if (s !== script) throw new BackendError('BAD_RESPONSE', `${this.name}: an unspent output's script is not the script of the address asked for.`);
    // A pending output that the service already sees double-spent is not counted.
    if (opt(t, 'double_spend') !== undefined && asBool(t.double_spend, `${path}.double_spend`)) return undefined;
    const status = parseStatusFields(t, path);
    if (confirmedList !== status.confirmed) return bad(`${path}.block_height`, confirmedList ? 'a block height for a confirmed output' : '-1 for an unconfirmed output');
    if (status.confirmed) this.noteTip((status.blockHeight as number) + asSafeInt(t.confirmations, `${path}.confirmations`) - 1);
    return { txid, vout, valueKoinu: value, status };
  }

  /**
   * Transactions touching an address, newest first, from `/addrs/:a/full?includeHex=true` (up to 50
   * per request; `limit` default 50). Every transaction is checked like {@link getTransaction}, and must
   * pay the address (an output with its script) or spend from it (an input whose owner, derived from its
   * signature script, is the address). When the service says there is nothing more, the count must match
   * the transaction count it reports for the address.
   */
  async getAddressTransactions(address: string, opts: AddressTransactionsOptions = {}): Promise<Transaction[]> {
    const script = scriptFor(address);
    const limit = opts.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('limit must be an integer from 1 to 1000');
    const enc = encodeURIComponent(address);
    const out: Transaction[] = [];
    const seen = new Set<string>();
    let before: number | undefined;
    let reported: number | undefined;
    let firstPage: string | undefined;
    for (let page = 0; page < Math.ceil(limit / FULL_PAGE) + 2 && out.length < limit; page++) {
      const q = `?limit=${page === 0 ? Math.min(FULL_PAGE, limit) : FULL_PAGE}&includeHex=true&txlimit=50${before !== undefined ? `&before=${before}` : ''}`;
      const o = await this.getJson(`/addrs/${enc}/full${q}`, 'GET /addrs/:address/full', opts);
      if (asString(o.address, 'address', 64) !== address) throw new BackendError('BAD_RESPONSE', `${this.name}: the answer is about a different address than the one asked for.`);
      if (reported === undefined) {
        reported = opt(o, 'final_n_tx') !== undefined ? asSafeInt(o.final_n_tx, 'final_n_tx') : asSafeInt(o.n_tx, 'n_tx') + (opt(o, 'unconfirmed_n_tx') !== undefined ? asSafeInt(o.unconfirmed_n_tx, 'unconfirmed_n_tx') : 0);
      }
      const list = opt(o, 'txs') === undefined ? [] : asArray(o.txs, 'txs');
      let added = 0;
      let minHeight = Infinity;
      for (const [k, item] of list.entries()) {
        const { tx, owners } = this.parseTxFull(item, `txs[${k}]`);
        if (!touches(tx, owners, script, address)) throw new BackendError('BAD_RESPONSE', `${this.name}: a listed transaction neither pays nor spends from the address asked for.`);
        if (tx.status.confirmed) minHeight = Math.min(minHeight, tx.status.blockHeight as number);
        if (seen.has(tx.txid)) continue;
        seen.add(tx.txid);
        out.push(tx);
        added++;
      }
      if (page === 0) firstPage = `${reported}|${asBig(o.balance ?? new RawNumber('0'), 'balance')}|${opt(o, 'unconfirmed_balance') === undefined ? '0' : asSignedBig(o.unconfirmed_balance, 'unconfirmed_balance')}|${out.map((t) => `${t.txid}@${t.status.blockHeight ?? -1}`).join(',')}`;
      const more = opt(o, 'hasMore') === undefined ? false : asBool(o.hasMore, 'hasMore');
      if (!more) {
        if (out.length < limit && reported !== undefined && seen.size !== reported) {
          throw new BackendError('BAD_RESPONSE', `${this.name}: the history is incomplete (${seen.size} transactions listed, ${reported} reported).`);
        }
        break;
      }
      if (out.length >= limit) break;
      if (list.length === 0 || minHeight === Infinity) return bad('txs', 'a non-empty page when hasMore is true');
      if (added === 0) throw new BackendError('BAD_RESPONSE', `${this.name}: the next history page brought nothing new (the listing does not end).`);
      before = minHeight + 1;
    }
    if (firstPage !== undefined) this.historyPrint.set(address, { print: firstPage, at: this.now(), seq: ++this.printSeq });
    out.sort((a, b) => (a.status.confirmed === b.status.confirmed ? (b.status.blockHeight ?? 0) - (a.status.blockHeight ?? 0) : a.status.confirmed ? 1 : -1));
    return out.slice(0, limit);
  }

  async getTransaction(txid: string, opts: RequestOptions = {}): Promise<Transaction | null> {
    const id = normalizeTxid(txid);
    const r = await this.http.get(`/txs/${id}?includeHex=true&limit=50`, 'GET /txs/:txid', { signal: opts.signal });
    if (r.status === 404) return null;
    this.expectOk(r, 'GET /txs/:txid');
    return this.parseTx(parseJsonExact(r.text), 'tx', id);
  }

  /** Raw hex, hash-checked. Served from transactions already read in this session when possible (no request). */
  async getRawTransaction(txid: string, opts: RequestOptions = {}): Promise<string | null> {
    const id = normalizeTxid(txid);
    const known = this.rawHex.get(id);
    if (known) return known;
    const tx = await this.getTransaction(id, opts);
    return tx === null ? null : (this.rawHex.get(id) as string);
  }

  /** The transaction as last read in this session (no request), with when it was read. */
  cachedTransaction(txid: string): { tx: Transaction; at: number } | undefined {
    return this.txs.get(txid.toLowerCase());
  }

  /** Raw hex already read and checked in this session (no request). */
  cachedRawTransaction(txid: string): string | undefined {
    return this.rawHex.get(txid.toLowerCase());
  }

  /**
   * POST /txs/push. The txid is computed here from the hex before sending; the service's answer must
   * name the same txid. HTTP 400 is REJECTED with the service's reason.
   */
  async broadcastTransaction(hex: string, opts: RequestOptions = {}): Promise<string> {
    if (typeof hex !== 'string' || hex.length === 0 || !isHex(hex)) throw new TypeError('hex must be a non-empty even-length hex string');
    const lower = hex.toLowerCase();
    decodeRawTx(lower);
    const expected = txidOfRawHex(lower);
    const r = await this.http.post('/txs/push', JSON.stringify({ tx: lower }), 'POST /txs/push', opts.signal);
    this.http.clearCache();
    this.historyPrint.clear();
    if (r.status === 400 || r.status === 422) throw new BackendError('REJECTED', `Broadcast rejected: ${errorText(r.text)}`, { status: r.status });
    this.expectOk(r, 'POST /txs/push');
    const o = asObject(parseJsonExact(r.text), 'push response');
    const tx = asObject(o.tx, 'push response.tx');
    const id = asTxid(tx.hash, 'push response.tx.hash');
    if (id !== expected) throw new BackendError('BAD_RESPONSE', 'Server returned a txid that does not match the transaction that was sent.');
    return id;
  }

  /**
   * BlockCypher gives no usable Dogecoin fee estimate. This returns Dogecoin Core's recommended rate
   * (0.01 DOGE per 1000 bytes, src/policy/policy.h:23) for every target, marked `source: 'default'`. No request.
   */
  async getFeeEstimates(opts: FeeEstimateOptions = {}): Promise<FeeEstimates> {
    const targets = opts.targets ?? [1, 3, 6, 25];
    const koinuPerKb: Record<number, bigint> = {};
    for (const t of targets) koinuPerKb[t] = RECOMMENDED_FEE_KOINU_PER_KB;
    return { koinuPerKb, source: 'default' };
  }

  // --- internals ---

  private noteTip(height: number): void {
    if (!Number.isSafeInteger(height) || height < 0) return;
    const now = this.now();
    if (!this.tipHint || now - this.tipHint.at >= this.tipTtl || height > this.tipHint.height) this.tipHint = { height, at: now };
  }

  private parseTx(v: JsonValue, path: string, expect?: string): Transaction {
    return this.parseTxFull(v, path, expect).tx;
  }

  private parseTxFull(v: JsonValue, path: string, expect?: string): { tx: Transaction; owners: InputOwner[] } {
    const o = asObject(v, path);
    const txid = asTxid(o.hash, `${path}.hash`);
    if (expect !== undefined && txid !== expect) throw new BackendError('BAD_RESPONSE', 'Server returned a different transaction than the one requested.');
    const hex = asHex(o.hex, `${path}.hex`);
    if (hex.length === 0 || txidOfRawHex(hex) !== txid) throw new BackendError('BAD_RESPONSE', 'Raw transaction does not hash to the requested txid.');
    const raw = decodeRawTx(hex);
    if (opt(o, 'vin_sz') !== undefined && asSafeInt(o.vin_sz, `${path}.vin_sz`) !== raw.inputs.length) return bad(`${path}.vin_sz`, 'the number of inputs in the raw transaction');
    if (opt(o, 'vout_sz') !== undefined && asSafeInt(o.vout_sz, `${path}.vout_sz`) !== raw.outputs.length) return bad(`${path}.vout_sz`, 'the number of outputs in the raw transaction');
    const outputs: TxOutput[] = raw.outputs.map((ro, index) => {
      if (ro.valueKoinu > MAX_MONEY) return bad(`${path}.hex`, 'outputs not above MAX_MONEY');
      const address = addressForScriptHex(ro.scriptHex, NET);
      return { index, valueKoinu: ro.valueKoinu, scriptPubKeyHex: ro.scriptHex, ...(address !== undefined ? { address } : {}) };
    });
    // The JSON outputs (possibly cut to `limit`) must say what the hex says.
    const jOut = opt(o, 'outputs') === undefined ? [] : asArray(o.outputs, `${path}.outputs`);
    if (jOut.length > outputs.length) return bad(`${path}.outputs`, 'no more outputs than the raw transaction has');
    jOut.forEach((item, k) => {
      const jo = asObject(item, `${path}.outputs[${k}]`);
      const ro = outputs[k] as TxOutput;
      if (asKoinu(jo.value, `${path}.outputs[${k}].value`) !== ro.valueKoinu) throw new BackendError('BAD_RESPONSE', `${this.name}: output ${k} value differs from the raw transaction.`);
      if (opt(jo, 'script') !== undefined && asHex(jo.script, `${path}.outputs[${k}].script`, 20_000) !== ro.scriptPubKeyHex) throw new BackendError('BAD_RESPONSE', `${this.name}: output ${k} script differs from the raw transaction.`);
    });
    const jIn = opt(o, 'inputs') === undefined ? [] : asArray(o.inputs, `${path}.inputs`);
    if (jIn.length > raw.inputs.length) return bad(`${path}.inputs`, 'no more inputs than the raw transaction has');
    const owners: InputOwner[] = [];
    const inputs: TxInput[] = raw.inputs.map((ri, k) => {
      const coinbase = ri.txid === NULL_TXID && ri.vout === U32_MAX;
      const input: TxInput = { txid: ri.txid, vout: ri.vout, coinbase, sequence: ri.sequence };
      const item = jIn[k];
      const owner: InputOwner = { claimed: [] };
      owners.push(owner);
      if (!coinbase) {
        const d = inputAddress(ri.scriptSigHex, NET);
        if (d !== undefined) owner.derived = d;
      }
      if (item !== undefined && !coinbase) {
        const ji = asObject(item, `${path}.inputs[${k}]`);
        if (opt(ji, 'prev_hash') !== undefined && asTxid(ji.prev_hash, `${path}.inputs[${k}].prev_hash`) !== ri.txid) throw new BackendError('BAD_RESPONSE', `${this.name}: input ${k} outpoint differs from the raw transaction.`);
        if (opt(ji, 'output_index') !== undefined && asSafeInt(ji.output_index, `${path}.inputs[${k}].output_index`) !== ri.vout) throw new BackendError('BAD_RESPONSE', `${this.name}: input ${k} outpoint differs from the raw transaction.`);
        if (opt(ji, 'script') !== undefined && asHex(ji.script, `${path}.inputs[${k}].script`, 20_000) !== ri.scriptSigHex) throw new BackendError('BAD_RESPONSE', `${this.name}: input ${k} script differs from the raw transaction.`);
        const derived = owner.derived;
        const claimed = claimedAddresses(ji, `${path}.inputs[${k}]`);
        owner.claimed = claimed;
        if (derived !== undefined && claimed.length === 1 && claimed[0] !== derived) throw new BackendError('BAD_RESPONSE', `${this.name}: input ${k} names an owner that its signature does not match.`);
        if (opt(ji, 'output_value') !== undefined) {
          // The previous output's value is the service's claim (it needs the previous transaction to check).
          input.prevout = { valueKoinu: asKoinu(ji.output_value, `${path}.inputs[${k}].output_value`), ...(derived !== undefined ? { address: derived } : {}) };
        }
      }
      return input;
    });
    const status = parseStatusFields(o, path);
    if (status.confirmed) this.noteTip((status.blockHeight as number) + asSafeInt(o.confirmations, `${path}.confirmations`) - 1);
    const tx: Transaction = { txid, outputs, inputs, status };
    if (!inputs.some((i) => i.coinbase) && inputs.every((i) => i.prevout !== undefined)) {
      const fee = inputs.reduce((s, i) => s + (i.prevout as { valueKoinu: bigint }).valueKoinu, 0n) - outputs.reduce((s, x) => s + x.valueKoinu, 0n);
      if (fee < 0n) return bad(`${path}.inputs`, 'previous values that cover the outputs');
      if (opt(o, 'fees') !== undefined && asKoinu(o.fees, `${path}.fees`) !== fee) return bad(`${path}.fees`, 'equal to the inputs minus the outputs');
      tx.feeKoinu = fee;
    }
    this.rawHex.set(txid, hex);
    this.txs.set(txid, { tx, at: this.now() });
    return { tx, owners };
  }

  private async getJson(path: string, what: string, opts: RequestOptions, ttl?: number): Promise<JsonObject> {
    const r = await this.http.get(path, what, { signal: opts.signal, ...(ttl !== undefined ? { ttl } : {}) });
    this.expectOk(r, what);
    return asObject(parseJsonExact(r.text), what);
  }

  private expectOk(r: { status: number; ok: boolean; text: string }, what: string): void {
    if (!r.ok) throw new BackendError('HTTP', `${this.name}: HTTP ${r.status} for ${what}: ${errorText(r.text)}`, { status: r.status });
  }
}

/* ---------------------------------------------------------------- helpers */

function scriptFor(address: string): string {
  if (typeof address !== 'string') throw new TypeError('address must be a string');
  try {
    return scriptHexForAddress(address, NET);
  } catch (e) {
    throw new TypeError(`address must be a valid Dogecoin mainnet address (this service serves mainnet only): ${(e as Error).message}`);
  }
}

/** `"error"` text of a BlockCypher error body, shortened; the raw excerpt when it is not JSON. */
function errorText(text: string): string {
  try {
    const v = parseJsonExact(text);
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof RawNumber) && typeof (v as JsonObject).error === 'string') return excerpt((v as JsonObject).error as string, 200);
  } catch {
    /* not JSON */
  }
  return excerpt(text);
}

function asSignedInt(v: JsonValue | undefined, path: string): number {
  if (!(v instanceof RawNumber) || !/^-?\d{1,16}$/.test(v.text)) return bad(path, 'an integer');
  const n = Number(v.text);
  if (!Number.isSafeInteger(n)) return bad(path, 'a safe integer');
  return n;
}

/** Non-negative integer of any size (address totals can exceed both 2^53 and MAX_MONEY over time). */
function asBig(v: JsonValue | undefined, path: string): bigint {
  if (!(v instanceof RawNumber) || !/^\d{1,30}$/.test(v.text)) return bad(path, 'a non-negative integer koinu amount');
  return BigInt(v.text);
}
function asSignedBig(v: JsonValue | undefined, path: string): bigint {
  if (!(v instanceof RawNumber) || !/^-?\d{1,30}$/.test(v.text)) return bad(path, 'an integer koinu amount');
  return BigInt(v.text);
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** Confirmation fields shared by txrefs and transactions: block_height (-1 = unconfirmed), block_hash, confirmations, confirmed. */
function parseStatusFields(o: JsonObject, path: string): TxStatus {
  const h = asSignedInt(o.block_height, `${path}.block_height`);
  const conf = opt(o, 'confirmations') === undefined ? undefined : asSafeInt(o.confirmations, `${path}.confirmations`);
  if (h < 0) {
    if (h !== -1) return bad(`${path}.block_height`, '-1 or a block height');
    if (conf !== undefined && conf !== 0) return bad(`${path}.confirmations`, '0 for an unconfirmed transaction');
    return { confirmed: false };
  }
  if (conf === undefined || conf < 1) return bad(`${path}.confirmations`, 'at least 1 for a transaction in a block');
  const status: TxStatus = { confirmed: true, blockHeight: h };
  const hash = opt(o, 'block_hash');
  if (hash !== undefined) status.blockHash = asTxid(hash, `${path}.block_hash`);
  const when = opt(o, 'confirmed');
  if (when !== undefined) {
    const s = asString(when, `${path}.confirmed`, 40);
    const ms = ISO.test(s) ? Date.parse(s) : NaN;
    if (!Number.isFinite(ms)) return bad(`${path}.confirmed`, 'an ISO time');
    status.blockTime = Math.floor(ms / 1000);
  }
  return status;
}

function claimedAddresses(o: JsonObject, path: string): string[] {
  const a = opt(o, 'addresses');
  if (a === undefined) return [];
  return asArray(a, `${path}.addresses`).map((x, k) => asString(x, `${path}.addresses[${k}]`, 64));
}

/**
 * The transaction pays the address (an output with its script) or spends from it (an input whose owner,
 * derived from the signature script, is the address). For an input whose owner cannot be derived (a
 * non-standard signature script), the service's claim is accepted, but only to list the transaction.
 */
interface InputOwner {
  /** Derived from the signature script (trusted). */
  derived?: string;
  /** What the service says (only used when nothing can be derived). */
  claimed: string[];
}

/**
 * The transaction pays the address (an output with its script) or spends from it (an input whose owner,
 * derived from the signature script, is the address). For an input whose owner cannot be derived (a
 * non-standard signature script), the service's claim is accepted, but only to list the transaction.
 */
function touches(tx: Transaction, owners: readonly InputOwner[], script: string, address: string): boolean {
  if (tx.outputs.some((o) => o.scriptPubKeyHex === script)) return true;
  return owners.some((w) => w.derived === address || (w.derived === undefined && w.claimed.includes(address)));
}

function parseBalance(o: JsonObject, path: string): AddressBalance {
  const b: AddressBalance = {
    address: asString(o.address, `${path}.address`, 64),
    confirmedKoinu: asBig(o.balance, `${path}.balance`),
    unconfirmedKoinu: asSignedBig(o.unconfirmed_balance, `${path}.unconfirmed_balance`),
    finalKoinu: asSignedBig(o.final_balance, `${path}.final_balance`),
    totalReceivedKoinu: asBig(o.total_received, `${path}.total_received`),
    totalSentKoinu: asBig(o.total_sent, `${path}.total_sent`),
    txCount: asSafeInt(o.n_tx, `${path}.n_tx`),
    unconfirmedTxCount: opt(o, 'unconfirmed_n_tx') === undefined ? 0 : asSafeInt(o.unconfirmed_n_tx, `${path}.unconfirmed_n_tx`),
  };
  if (b.confirmedKoinu + b.unconfirmedKoinu !== b.finalKoinu) return bad(`${path}.final_balance`, 'balance plus unconfirmed_balance');
  if (b.finalKoinu < 0n) return bad(`${path}.final_balance`, 'not negative');
  if (b.confirmedKoinu > b.totalReceivedKoinu) return bad(`${path}.balance`, 'at most total_received');
  if (opt(o, 'final_n_tx') !== undefined && asSafeInt(o.final_n_tx, `${path}.final_n_tx`) !== b.txCount + b.unconfirmedTxCount) return bad(`${path}.final_n_tx`, 'n_tx plus unconfirmed_n_tx');
  return b;
}
