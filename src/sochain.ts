import { addressForScriptHex, inputAddress, scriptHexForAddress } from './address.js';
import type { AddressBalance, ChainTip } from './blockcypher.js';
import { SOCHAIN_FREE_LIMITS, type BudgetStatus } from './budget.js';
import { BackendError } from './errors.js';
import { NULL_TXID, U32_MAX } from './esplora-parse.js';
import { excerpt, type HttpResult } from './http.js';
import { parseJsonExact, type JsonValue } from './json.js';
import { decodeRawTx, type RawTx } from './rawtx.js';
import { retryAfterSeconds, ServiceClient, type PublicServiceClientOptions } from './service.js';
import { bytesToHex, hexToBytes, txidOfRawHex } from './sha256.js';
import type {
  AddressTransactionsOptions,
  BackendCapabilities,
  ChainBackend,
  DogeNetwork,
  FeeEstimates,
  RequestOptions,
  Transaction,
  TxInput,
  TxOutput,
  TxStatus,
  Utxo,
} from './types.js';
import { asArray, asHex, asObject, asSafeInt, asString, asTxid, bad, decimalToScaled, MAX_MONEY, normalizeTxid, opt, type JsonObject } from './validate.js';

/*
 * SoChain API v3 (https://sochain.com/api/v3 ; chain.so redirects there). Keyless: 2,500 lookups a day per IP,
 * then 429 with Retry-After (seconds to 00:00 UTC). CORS "*", and the rate-limit headers are exposed:
 * X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset (seconds), Retry-After.
 * Shapes as captured from a browser on 2026-12-03 (test/fixtures/free/so-*.json):
 *   GET /network_info/{net}                    {status:"success", data:{block_count, best_block_hash, hashrate, mempool:{...}}}
 *   GET /balance/{net}/{a}                     {data:{confirmed:"1.00000000", unconfirmed:"0.00000000"}}
 *   GET /address_summary/{net}/{a}             {data:{txs_sent, txs_received, txs_total, confirmed_balance, unconfirmed_balance, confirmed_received, first_active, last_active}}
 *   GET /unspent_outputs/{net}/{a}/{page}      {data:{outputs:[{hash, index, script, address, value, block, tx_hex}]}}   10 a page, oldest first
 *   GET /transactions/{net}/{a}/{page}         {data:{transactions:[{hash, value_sent, value_received, balance_change, time, block, price}]}}  10 a page, newest first
 *   GET /transaction/{net}/{txid}              {data:{hash, confirmations, version, locktime, block_hash, block_height, time, inputs_n, outputs_n, fee,
 *                                                     inputs:[{index, value, address, scriptSig:{hex}, witness:[], previous_output:{hash,index}, sequence}],
 *                                                     outputs:[{index, value, address, type, script:{hex}, spent}]}}
 *   errors                                     404 {status:"fail", data:{error_message:"Transaction data not found."}}
 * Documented (sochain.com/docs) but not captured: `block` is null for an unconfirmed output or transaction;
 * a coinbase input has a null previous_output. There is no raw-hex route and no broadcast in v3.
 */

/** The SoChain v3 API root. */
export const SOCHAIN_URL = 'https://sochain.com/api/v3';

const PAGE = 10;
const UTXO_MAX_PAGES = 50;
const HISTORY_MAX_PAGES = 100;
const RAW_CACHE_MAX = 2000;
const TIP_TTL_MS = 30_000;
const DOGE = /^\d{1,11}\.\d{8}$/;
const SIGNED_DOGE = /^-?\d{1,11}\.\d{8}$/;

/** Settings of a {@link SoChainBackend}. */
export interface SoChainOptions extends PublicServiceClientOptions {
  /** `mainnet` (network code DOGE, the default) or `testnet` (DOGETEST). */
  network?: 'mainnet' | 'testnet';
  /** How long a reported chain tip is reused (ms). Default 30000. */
  tipCacheMs?: number;
}

/** What SoChain's own rate-limit headers said last (they count every DogeJS page on this IP address). */
export interface ServiceLimit {
  limit: number;
  remaining: number;
  /** Unix ms when the allowance resets, when the service said. */
  resetAt?: number;
  /** When this was read (unix ms). */
  at: number;
}

/** Balance of one address as SoChain reports it (koinu). */
export interface SoChainBalance {
  address: string;
  confirmedKoinu: bigint;
  /** Negative while a payment from the address is pending. */
  unconfirmedKoinu: bigint;
}

/**
 * ChainBackend for SoChain's free keyless API, main or test network. Like the BlockCypher client, nothing a
 * response says is used without a local check:
 * - addresses are checked (Base58Check, network version) before any request;
 * - every unspent output's script must be the script derived here for the address, and its `tx_hex` (the
 *   whole previous transaction) must hash to its txid and carry that output with that value; the verified
 *   hex is kept in memory, so `getRawTransaction` for those txids costs no request;
 * - a transaction's JSON is serialized back to raw bytes here (Dogecoin has no segwit), which must hash to
 *   the txid: outputs, scripts, outpoints and values are then exactly what the transaction says;
 * - the transactions listed for an address must pay it or spend from it (input owner derived from the
 *   signature script).
 * What cannot be checked here: whether an output is still unspent, confirmations (no block headers), and an
 * input's previous value (the service's claim, `prevout`). History costs one request per page of ten plus
 * one per transaction not yet seen in this session (confirmed transactions are kept in memory).
 * No broadcast (SoChain v3 has none) and no fee estimate: both throw UNSUPPORTED.
 */
export class SoChainBackend implements ChainBackend {
  readonly name: string;
  readonly network: 'mainnet' | 'testnet';
  readonly capabilities: BackendCapabilities = {
    getTipHeight: true,
    getAddressUtxos: true,
    getAddressTransactions: true,
    getTransaction: true,
    getRawTransaction: true,
    broadcastTransaction: false,
    getFeeEstimates: false,
    getNetwork: true,
    getUtxo: false,
  };
  readonly http: ServiceClient;
  /** The service's own rate-limit headers, as last read. */
  serverLimit: ServiceLimit | undefined;
  private readonly code: 'DOGE' | 'DOGETEST';
  private readonly now: () => number;
  private readonly tipTtl: number;
  private readonly rawHex = new Map<string, string>();
  /** Confirmed transactions by txid (their bytes never change; the block is re-checked against each listing). */
  private readonly txs = new Map<string, Transaction>();
  /** Input owners derived from the signature scripts, per parsed transaction. */
  private readonly owners = new WeakMap<Transaction, (string | undefined)[]>();

  constructor(options: SoChainOptions = {}) {
    this.network = options.network ?? 'mainnet';
    if (this.network !== 'mainnet' && this.network !== 'testnet') throw new TypeError('network must be "mainnet" or "testnet"');
    this.code = this.network === 'mainnet' ? 'DOGE' : 'DOGETEST';
    this.http = new ServiceClient(options, { baseUrl: SOCHAIN_URL, limits: SOCHAIN_FREE_LIMITS, name: options.name ?? (this.network === 'mainnet' ? 'SoChain' : 'SoChain (testnet)') });
    this.name = this.http.name;
    this.now = options.now ?? Date.now;
    this.tipTtl = options.tipCacheMs ?? TIP_TTL_MS;
    this.http.observe = (r) => this.readLimits(r);
  }

  /** Remaining requests as counted on this device. */
  budgetStatus(): BudgetStatus {
    return this.http.budget.status();
  }

  /** Best block height and hash from `GET /network_info/{net}`. */
  async getTip(opts: RequestOptions = {}): Promise<ChainTip> {
    const d = await this.getData(`/network_info/${this.code}`, 'GET /network_info', opts, this.tipTtl);
    return { height: asSafeInt(d.block_count, 'data.block_count'), hash: asTxid(d.best_block_hash, 'data.best_block_hash') };
  }

  async getTipHeight(opts: RequestOptions = {}): Promise<number> {
    return (await this.getTip(opts)).height;
  }

  /**
   * The network this client asks for (DOGE or DOGETEST in the URL), once the service has answered for it.
   * SoChain offers no genesis-hash route, so this is weaker than the Esplora check: it relies on the
   * service's network code. {@link PublicServiceBackend} adds a tip comparison with another service on mainnet.
   */
  async getNetwork(opts: RequestOptions = {}): Promise<DogeNetwork> {
    await this.getTip(opts);
    return this.network;
  }

  /** Confirmed and unconfirmed balance of one address (one request). */
  async getBalance(address: string, opts: RequestOptions = {}): Promise<SoChainBalance> {
    this.scriptFor(address);
    const d = await this.getData(`/balance/${this.code}/${encodeURIComponent(address)}`, 'GET /balance', opts);
    const confirmedKoinu = doge(d.confirmed, 'data.confirmed');
    const unconfirmedKoinu = signedDoge(d.unconfirmed, 'data.unconfirmed');
    if (confirmedKoinu + unconfirmedKoinu < 0n) return bad('data.unconfirmed', 'not more negative than the confirmed balance');
    return { address, confirmedKoinu, unconfirmedKoinu };
  }

  /**
   * Balance and totals of one address from `GET /address_summary` (one request), in the shape BlockCypher's
   * client uses. SoChain reports confirmed totals only: `totalSentKoinu` is confirmed_received minus
   * confirmed_balance, `txCount` is its txs_total, and `unconfirmedTxCount` is 0 (not reported).
   */
  async getAddressBalance(address: string, opts: RequestOptions = {}): Promise<AddressBalance> {
    this.scriptFor(address);
    const d = await this.getData(`/address_summary/${this.code}/${encodeURIComponent(address)}`, 'GET /address_summary', opts);
    return summaryToBalance(address, d, 'data');
  }

  /**
   * Unspent outputs, every page (`/unspent_outputs/{net}/{a}/{page}`, ten a page; a shorter page is the
   * last). Each output's script must be this address's script and its `tx_hex` must hash to its txid and
   * hold that output. When nothing is pending, the values must add up to the confirmed balance (one more
   * request), so a listing that skipped an output is caught.
   */
  async getAddressUtxos(address: string, opts: RequestOptions = {}): Promise<Utxo[]> {
    const script = this.scriptFor(address);
    const enc = encodeURIComponent(address);
    const byOutpoint = new Map<string, Utxo>();
    let pending = false;
    let complete = false;
    for (let page = 1; page <= UTXO_MAX_PAGES; page++) {
      const d = await this.getData(`/unspent_outputs/${this.code}/${enc}/${page}`, 'GET /unspent_outputs', opts);
      const list = asArray(d.outputs, 'data.outputs');
      if (list.length > PAGE) return bad('data.outputs', `at most ${PAGE} outputs a page`);
      let added = 0;
      for (const [k, item] of list.entries()) {
        const u = this.parseOutput(asObject(item, `data.outputs[${k}]`), `data.outputs[${k}]`, address, script);
        if (!u.status.confirmed) pending = true;
        const key = `${u.txid}:${u.vout}`;
        const prev = byOutpoint.get(key);
        if (prev) {
          if (prev.valueKoinu !== u.valueKoinu) throw new BackendError('BAD_RESPONSE', `${this.name}: the same output was listed twice with different values.`);
          continue;
        }
        byOutpoint.set(key, u);
        added++;
      }
      if (list.length < PAGE) {
        complete = true;
        break;
      }
      if (added === 0) throw new BackendError('BAD_RESPONSE', `${this.name}: the next page of unspent outputs brought nothing new (the listing does not end).`);
    }
    if (!complete) throw new BackendError('UNSUPPORTED', `${this.name}: this address has more than ${PAGE * UTXO_MAX_PAGES} unspent outputs, too many for the free service.`);
    const utxos = [...byOutpoint.values()];
    if (!pending) {
      const bal = await this.getBalance(address, opts);
      if (bal.unconfirmedKoinu === 0n) {
        const sum = utxos.reduce((s, u) => s + u.valueKoinu, 0n);
        if (sum !== bal.confirmedKoinu) throw new BackendError('BAD_RESPONSE', `${this.name}: the unspent outputs (${sum} koinu) do not add up to the reported balance (${bal.confirmedKoinu} koinu).`);
      }
    }
    return utxos;
  }

  private parseOutput(o: JsonObject, path: string, address: string, script: string): Utxo {
    const txid = asTxid(o.hash, `${path}.hash`);
    const vout = asSafeInt(o.index, `${path}.index`);
    if (vout > U32_MAX) return bad(`${path}.index`, 'an output index');
    if (asString(o.address, `${path}.address`, 64) !== address) throw new BackendError('BAD_RESPONSE', `${this.name}: an unspent output belongs to another address than the one asked for.`);
    if (asHex(o.script, `${path}.script`, 10_000) !== script) throw new BackendError('BAD_RESPONSE', `${this.name}: an unspent output's script is not the script of the address asked for.`);
    const value = doge(o.value, `${path}.value`);
    const hex = asHex(o.tx_hex, `${path}.tx_hex`);
    // The whole previous transaction: it must hash to the txid (the same rule as every raw transaction).
    if (hex.length === 0 || txidOfRawHex(hex) !== txid) throw new BackendError('BAD_RESPONSE', 'Raw transaction does not hash to the requested txid.');
    const raw = decodeRawTx(hex);
    const out = raw.outputs[vout];
    if (!out || out.valueKoinu !== value || out.scriptHex !== script) throw new BackendError('BAD_RESPONSE', `${this.name}: an unspent output differs from its own transaction.`);
    this.keepRaw(txid, hex);
    const block = opt(o, 'block');
    const status: TxStatus = block === undefined ? { confirmed: false } : { confirmed: true, blockHeight: asSafeInt(block, `${path}.block`) };
    return { txid, vout, valueKoinu: value, status };
  }

  /**
   * Transactions touching an address, newest first (`/transactions/{net}/{a}/{page}`, ten a page; `limit`
   * default 50). The listing gives only ids and blocks, so each transaction is read once with
   * {@link getTransaction} (checked against its own bytes) and must pay the address or spend from it.
   */
  async getAddressTransactions(address: string, opts: AddressTransactionsOptions = {}): Promise<Transaction[]> {
    const script = this.scriptFor(address);
    const limit = opts.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('limit must be an integer from 1 to 1000');
    const enc = encodeURIComponent(address);
    const rows = new Map<string, number | null>();
    for (let page = 1; page <= HISTORY_MAX_PAGES && rows.size < limit; page++) {
      const d = await this.getData(`/transactions/${this.code}/${enc}/${page}`, 'GET /transactions', opts);
      const list = asArray(d.transactions, 'data.transactions');
      if (list.length > PAGE) return bad('data.transactions', `at most ${PAGE} transactions a page`);
      let added = 0;
      for (const [k, item] of list.entries()) {
        const r = asObject(item, `data.transactions[${k}]`);
        const id = asTxid(r.hash, `data.transactions[${k}].hash`);
        const block = opt(r, 'block');
        const height = block === undefined ? null : asSafeInt(block, `data.transactions[${k}].block`);
        // A new transaction moves the pages down by one: the same row can come twice.
        if (rows.has(id)) continue;
        rows.set(id, height);
        added++;
      }
      if (list.length < PAGE) break;
      if (added === 0) throw new BackendError('BAD_RESPONSE', `${this.name}: the next history page brought nothing new (the listing does not end).`);
    }
    const out: Transaction[] = [];
    for (const [id, height] of [...rows].slice(0, limit)) {
      const cached = this.txs.get(id);
      // A confirmed transaction read before is reused while the listing still puts it in the same block.
      const tx = cached && height !== null && cached.status.blockHeight === height ? cached : await this.getTransaction(id, opts);
      if (tx === null) throw new BackendError('BAD_RESPONSE', `${this.name}: a listed transaction is not known to the same service.`);
      if (!this.touches(tx, script, address)) throw new BackendError('BAD_RESPONSE', `${this.name}: a listed transaction neither pays nor spends from the address asked for.`);
      out.push(tx);
    }
    out.sort((a, b) => (a.status.confirmed === b.status.confirmed ? (b.status.blockHeight ?? 0) - (a.status.blockHeight ?? 0) : a.status.confirmed ? 1 : -1));
    return out;
  }

  /**
   * One transaction from `GET /transaction/{net}/{txid}`, or null when the service does not know it. Its
   * JSON is serialized back to raw bytes, which must hash to the txid; outputs (values, scripts, addresses)
   * and input outpoints are read from those bytes.
   */
  async getTransaction(txid: string, opts: RequestOptions = {}): Promise<Transaction | null> {
    const id = normalizeTxid(txid);
    const r = await this.http.get(`/transaction/${this.code}/${id}`, 'GET /transaction', { signal: opts.signal });
    if (r.status === 404) return null;
    const d = this.dataOf(r, 'GET /transaction');
    const tx = this.parseTransaction(d, 'data', id);
    if (tx.status.confirmed) this.txs.set(id, tx);
    else this.txs.delete(id);
    return tx;
  }

  /** Raw hex, hash-checked: from memory when an unspent-output listing or a transaction read already brought it (no request). */
  async getRawTransaction(txid: string, opts: RequestOptions = {}): Promise<string | null> {
    const id = normalizeTxid(txid);
    const known = this.rawHex.get(id);
    if (known) return known;
    const tx = await this.getTransaction(id, opts);
    return tx === null ? null : (this.rawHex.get(id) as string);
  }

  /** Raw hex already read and checked in this session (no request). */
  cachedRawTransaction(txid: string): string | undefined {
    return this.rawHex.get(txid.toLowerCase());
  }

  /** A confirmed transaction already read in this session (no request). */
  cachedTransaction(txid: string): Transaction | undefined {
    return this.txs.get(txid.toLowerCase());
  }

  async broadcastTransaction(): Promise<string> {
    throw new BackendError('UNSUPPORTED', `${this.name}: SoChain cannot send transactions (its API has no broadcast).`);
  }

  /** The service's fee figures are not documented in units this package can check: not offered. */
  async getFeeEstimates(): Promise<FeeEstimates> {
    throw new BackendError('UNSUPPORTED', `${this.name}: fee estimates are not used from this service.`);
  }

  // --- internals ---

  private scriptFor(address: string): string {
    if (typeof address !== 'string') throw new TypeError('address must be a string');
    try {
      return scriptHexForAddress(address, this.network);
    } catch (e) {
      throw new TypeError(`address must be a valid Dogecoin ${this.network} address: ${(e as Error).message}`);
    }
  }

  private keepRaw(txid: string, hex: string): void {
    if (this.rawHex.has(txid)) return;
    if (this.rawHex.size >= RAW_CACHE_MAX) this.rawHex.delete(this.rawHex.keys().next().value as string);
    this.rawHex.set(txid, hex);
  }

  private touches(tx: Transaction, script: string, address: string): boolean {
    if (tx.outputs.some((o) => o.scriptPubKeyHex === script)) return true;
    return (this.owners.get(tx) ?? []).some((a) => a === address);
  }

  private parseTransaction(d: JsonObject, path: string, expect: string): Transaction {
    if (asTxid(d.hash, `${path}.hash`) !== expect) throw new BackendError('BAD_RESPONSE', 'Server returned a different transaction than the one requested.');
    const version = asSafeInt(d.version, `${path}.version`);
    const locktime = asSafeInt(d.locktime, `${path}.locktime`);
    if (version > U32_MAX || locktime > U32_MAX) return bad(`${path}.version`, 'a 32-bit value');
    const jIn = asArray(d.inputs, `${path}.inputs`);
    const jOut = asArray(d.outputs, `${path}.outputs`);
    if (opt(d, 'inputs_n') !== undefined && asSafeInt(d.inputs_n, `${path}.inputs_n`) !== jIn.length) return bad(`${path}.inputs_n`, 'the number of inputs listed');
    if (opt(d, 'outputs_n') !== undefined && asSafeInt(d.outputs_n, `${path}.outputs_n`) !== jOut.length) return bad(`${path}.outputs_n`, 'the number of outputs listed');
    const raw: RawTx = { version, locktime, inputs: [], outputs: [] };
    const claims: { value?: bigint; address?: string }[] = [];
    jIn.forEach((item, k) => {
      const p = `${path}.inputs[${k}]`;
      const ji = asObject(item, p);
      if (asSafeInt(ji.index, `${p}.index`) !== k) return bad(`${p}.index`, 'the input position');
      const w = opt(ji, 'witness');
      if (w !== undefined && asArray(w, `${p}.witness`).length > 0) return bad(`${p}.witness`, 'empty (Dogecoin has no segwit)');
      const prev = opt(ji, 'previous_output');
      const scriptSigHex = asHex(asObject(ji.scriptSig, `${p}.scriptSig`).hex, `${p}.scriptSig.hex`, 20_000);
      const sequence = asSafeInt(ji.sequence, `${p}.sequence`);
      if (sequence > U32_MAX) return bad(`${p}.sequence`, 'a 32-bit value');
      if (prev === undefined) {
        raw.inputs.push({ txid: NULL_TXID, vout: U32_MAX, scriptSigHex, sequence });
        claims.push({});
        return;
      }
      const po = asObject(prev, `${p}.previous_output`);
      const vout = asSafeInt(po.index, `${p}.previous_output.index`);
      if (vout > U32_MAX) return bad(`${p}.previous_output.index`, 'an output index');
      raw.inputs.push({ txid: asTxid(po.hash, `${p}.previous_output.hash`), vout, scriptSigHex, sequence });
      const v = opt(ji, 'value');
      const a = opt(ji, 'address');
      claims.push({ ...(v !== undefined ? { value: doge(v, `${p}.value`) } : {}), ...(a !== undefined ? { address: asString(a, `${p}.address`, 100) } : {}) });
    });
    jOut.forEach((item, k) => {
      const p = `${path}.outputs[${k}]`;
      const jo = asObject(item, p);
      if (asSafeInt(jo.index, `${p}.index`) !== k) return bad(`${p}.index`, 'the output position');
      raw.outputs.push({ valueKoinu: doge(jo.value, `${p}.value`), scriptHex: asHex(asObject(jo.script, `${p}.script`).hex, `${p}.script.hex`, 20_000) });
    });
    if (raw.inputs.length === 0) return bad(`${path}.inputs`, 'at least one input');
    const hex = encodeRawTx(raw);
    // The JSON, written back as bytes, must BE the transaction: same hash as the txid.
    if (txidOfRawHex(hex) !== expect) throw new BackendError('BAD_RESPONSE', `${this.name}: the transaction's details do not hash to its txid.`);
    const outputs: TxOutput[] = raw.outputs.map((ro, index) => {
      if (ro.valueKoinu > MAX_MONEY) return bad(`${path}.outputs[${index}].value`, 'not above MAX_MONEY');
      const address = addressForScriptHex(ro.scriptHex, this.network);
      return { index, valueKoinu: ro.valueKoinu, scriptPubKeyHex: ro.scriptHex, ...(address !== undefined ? { address } : {}) };
    });
    const owners: (string | undefined)[] = [];
    const inputs: TxInput[] = raw.inputs.map((ri, k) => {
      const coinbase = ri.txid === NULL_TXID && ri.vout === U32_MAX;
      const input: TxInput = { txid: ri.txid, vout: ri.vout, coinbase, sequence: ri.sequence };
      const derived = coinbase ? undefined : inputAddress(ri.scriptSigHex, this.network);
      const claim = (claims[k] ?? {}) as { value?: bigint; address?: string };
      // A signature script that names no owner (non-standard): the service's claim, only to list the transaction.
      owners.push(coinbase ? undefined : (derived ?? claim.address));
      if (coinbase) return input;
      if (derived !== undefined && claim.address !== undefined && claim.address !== derived) throw new BackendError('BAD_RESPONSE', `${this.name}: input ${k} names an owner that its signature does not match.`);
      // The previous output's value is the service's claim (checking it needs the previous transaction).
      if (claim.value !== undefined) input.prevout = { valueKoinu: claim.value, ...(derived !== undefined ? { address: derived } : {}) };
      return input;
    });
    const status = this.parseStatus(d, path);
    const tx: Transaction = { txid: expect, outputs, inputs, status };
    this.owners.set(tx, owners);
    if (!inputs.some((i) => i.coinbase) && inputs.every((i) => i.prevout !== undefined)) {
      const fee = inputs.reduce((s, i) => s + (i.prevout as { valueKoinu: bigint }).valueKoinu, 0n) - outputs.reduce((s, x) => s + x.valueKoinu, 0n);
      if (fee < 0n) return bad(`${path}.inputs`, 'previous values that cover the outputs');
      if (opt(d, 'fee') !== undefined && doge(d.fee, `${path}.fee`) !== fee) return bad(`${path}.fee`, 'equal to the inputs minus the outputs');
      tx.feeKoinu = fee;
    }
    this.keepRaw(expect, hex);
    return tx;
  }

  private parseStatus(d: JsonObject, path: string): TxStatus {
    const h = opt(d, 'block_height');
    const conf = opt(d, 'confirmations') === undefined ? 0 : asSafeInt(d.confirmations, `${path}.confirmations`);
    if (h === undefined) {
      if (conf !== 0) return bad(`${path}.confirmations`, '0 for an unconfirmed transaction');
      return { confirmed: false };
    }
    if (conf < 1) return bad(`${path}.confirmations`, 'at least 1 for a transaction in a block');
    const status: TxStatus = { confirmed: true, blockHeight: asSafeInt(h, `${path}.block_height`) };
    const hash = opt(d, 'block_hash');
    if (hash !== undefined) status.blockHash = asTxid(hash, `${path}.block_hash`);
    // SoChain: "when it was first seen or confirmed". Shown as the date of a confirmed transaction only.
    const time = opt(d, 'time');
    if (time !== undefined) status.blockTime = asSafeInt(time, `${path}.time`);
    return status;
  }

  private readLimits(r: HttpResult): void {
    const num = (k: string): number | undefined => {
      const v = r.headers?.get(k);
      return v !== null && v !== undefined && /^\s*\d{1,9}\s*$/.test(v) ? Number(v) : undefined;
    };
    const limit = num('x-ratelimit-limit');
    const remaining = num('x-ratelimit-remaining');
    const reset = num('x-ratelimit-reset');
    const at = this.now();
    if (limit !== undefined && remaining !== undefined) {
      this.serverLimit = { limit, remaining, at, ...(reset !== undefined ? { resetAt: at + reset * 1000 } : {}) };
      // Used up (by any page on this connection): nothing more until the service's reset.
      if (remaining === 0 && reset !== undefined && r.status !== 429) this.http.budget.pauseUntil(at + reset * 1000);
    }
  }

  private async getData(path: string, what: string, opts: RequestOptions, ttl?: number): Promise<JsonObject> {
    const r = await this.http.get(path, what, { signal: opts.signal, ...(ttl !== undefined ? { ttl } : {}) });
    return this.dataOf(r, what);
  }

  private dataOf(r: HttpResult, what: string): JsonObject {
    if (r.status === 401) {
      // The documented over-limit answer for keyed use; with a readable Retry-After it is a pause, not a fault.
      const ra = retryAfterSeconds(r);
      if (ra !== undefined) {
        const until = this.http.budget.pauseUntil(this.now() + Math.max(1, ra) * 1000);
        throw new BackendError('RATE_LIMITED', `${this.name}: the service says the allowance is used up. Paused until ${new Date(until).toISOString()}.`, { status: 401, retryAt: until });
      }
    }
    if (!r.ok) throw new BackendError('HTTP', `${this.name}: HTTP ${r.status} for ${what}: ${failText(r.text)}`, { status: r.status });
    const root = asObject(parseJsonExact(r.text), what);
    if (root.status !== 'success') throw new BackendError('HTTP', `${this.name}: ${what} failed: ${failText(r.text)}`, { status: r.status });
    return asObject(root.data, `${what}.data`);
  }
}

/* ---------------------------------------------------------------- helpers shared with the Dogechain client */

/** Serializes a (non-segwit) transaction: what Dogecoin hashes for its txid. */
export function encodeRawTx(tx: RawTx): string {
  const parts: string[] = [u32le(tx.version), varint(tx.inputs.length)];
  for (const i of tx.inputs) {
    parts.push(bytesToHex(Uint8Array.from(hexToBytes(i.txid)).reverse()), u32le(i.vout), varint(i.scriptSigHex.length / 2), i.scriptSigHex, u32le(i.sequence));
  }
  parts.push(varint(tx.outputs.length));
  for (const o of tx.outputs) {
    let v = o.valueKoinu;
    let le = '';
    for (let k = 0; k < 8; k++) {
      le += Number(v & 0xffn).toString(16).padStart(2, '0');
      v >>= 8n;
    }
    parts.push(le, varint(o.scriptHex.length / 2), o.scriptHex);
  }
  parts.push(u32le(tx.locktime));
  return parts.join('');
}

function u32le(n: number): string {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return bytesToHex(b);
}

function varint(n: number): string {
  if (n < 0xfd) return n.toString(16).padStart(2, '0');
  if (n <= 0xffff) return 'fd' + bytesToHex(Uint8Array.of(n & 0xff, n >> 8));
  return 'fe' + u32le(n);
}

/** A DOGE amount as these services write it: a decimal string with exactly 8 decimals. Exact, in koinu. */
export function doge(v: JsonValue | undefined, path: string): bigint {
  const s = asString(v, path, 40);
  if (!DOGE.test(s)) return bad(path, 'a DOGE amount with 8 decimals');
  const k = decimalToScaled(s, 8, 'exact', path);
  if (k > MAX_MONEY) return bad(path, 'an amount not above MAX_MONEY');
  return k;
}

/** The same, possibly negative (an unconfirmed balance change). */
export function signedDoge(v: JsonValue | undefined, path: string): bigint {
  const s = asString(v, path, 40);
  if (!SIGNED_DOGE.test(s)) return bad(path, 'a DOGE amount with 8 decimals');
  return s.startsWith('-') ? -doge(s.slice(1), path) : doge(s, path);
}

/** SoChain's address_summary and Dogechain's address summary have the same fields. */
export function summaryToBalance(address: string, o: JsonObject, path: string): AddressBalance {
  const confirmed = doge(o.confirmed_balance, `${path}.confirmed_balance`);
  const unconfirmed = signedDoge(o.unconfirmed_balance, `${path}.unconfirmed_balance`);
  const received = doge(o.confirmed_received, `${path}.confirmed_received`);
  if (confirmed > received) return bad(`${path}.confirmed_balance`, 'at most confirmed_received');
  if (confirmed + unconfirmed < 0n) return bad(`${path}.unconfirmed_balance`, 'not more negative than the confirmed balance');
  return {
    address,
    confirmedKoinu: confirmed,
    unconfirmedKoinu: unconfirmed,
    finalKoinu: confirmed + unconfirmed,
    totalReceivedKoinu: received,
    totalSentKoinu: received - confirmed,
    txCount: asSafeInt(o.txs_total, `${path}.txs_total`),
    unconfirmedTxCount: 0,
  };
}

/** `data.error_message` of a `{status:"fail"}` body, shortened; the raw excerpt otherwise. */
export function failText(text: string): string {
  try {
    const v = parseJsonExact(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const d = (v as JsonObject).data;
      if (d && typeof d === 'object' && !Array.isArray(d) && typeof (d as JsonObject).error_message === 'string') return excerpt((d as JsonObject).error_message as string, 200);
    }
  } catch {
    /* not JSON */
  }
  return excerpt(text);
}
