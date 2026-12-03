import { scriptHexForAddress } from './address.js';
import type { AddressBalance, ChainTip } from './blockcypher.js';
import { DOGECHAIN_FREE_LIMITS, type BudgetStatus } from './budget.js';
import { BackendError } from './errors.js';
import { NULL_TXID, U32_MAX } from './esplora-parse.js';
import type { HttpResult } from './http.js';
import { parseJsonExact, RawNumber } from './json.js';
import { ServiceClient, type PublicServiceClientOptions } from './service.js';
import { doge, failText, summaryToBalance } from './sochain.js';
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
import { asArray, asObject, asSafeInt, asString, asTxid, bad, decimalToScaled, normalizeTxid, opt, type JsonObject } from './validate.js';

/*
 * Dogechain.com API v3 (https://dogechain.com/api/v3), read-only, keyless, main network only. Published
 * limit: 120 requests a minute per client address, bursts of 30; over that 429 with Retry-After (the only
 * header a page can read). Shapes as captured on 2026-12-03 (test/fixtures/free/dc-*.json) and its OpenAPI:
 *   GET /network          {status, data:{info:{block_count, best_block_hash, hashrate, mempool}, network:"DOGE", price_usd}}
 *   GET /address/{a}?page=N  {status, data:{address, label, page, summary:{txs_sent, txs_received, txs_total, confirmed_balance,
 *                                            unconfirmed_balance, confirmed_received}, transactions:[{hash, value_sent, value_received,
 *                                            balance_change, time, block (null in the mempool), price, p2pk?}]}}   10 rows a page
 *   GET /tx/{txid}        {status, data:{explain, transaction:{hash, confirmations, block_hash, block_height, time, inputs_n, outputs_n, fee,
 *                                            inputs:[{index, value, address, previous_output}], outputs:[{index, value, address, type, spent}]}, warnings}}
 *   GET /fees             {status, data:{suggested_fee_rate_koinu_per_byte, least_fee_rate_koinu_per_byte, ...}}
 *   errors                400 {"status":"fail","data":{"error_message":"invalid address"}}, 404 {..."not found"}
 * No unspent outputs, no scripts, no raw transactions, no broadcast. Its terms allow personal and commercial
 * use; data is "as is" (nothing here presents it as verified by Dogechain).
 */

/** The Dogechain.com v3 API root. */
export const DOGECHAIN_URL = 'https://dogechain.com/api/v3';

const PAGE = 10;
const HISTORY_MAX_PAGES = 100;
const TIP_TTL_MS = 30_000;

/** Settings of a {@link DogechainBackend}. */
export interface DogechainOptions extends PublicServiceClientOptions {
  /** How long a reported chain tip is reused (ms). Default 30000. */
  tipCacheMs?: number;
}

/**
 * A read-only free service: chain tip, address balance, address history and transaction status. It sends
 * neither scripts nor raw transactions, so what it says about outputs and inputs is the SERVICE'S CLAIM
 * (outputs carry its address and value but no `scriptPubKeyHex`; inputs their outpoint and, as `prevout`,
 * its claimed value and address). Use it for status and listings; anything you spend or sign must still be
 * checked against raw transactions from elsewhere (the DogeJS wallet rebuilds its history from hash-checked
 * raw transactions when a listing has no scripts). Unspent outputs, raw transactions and broadcast: UNSUPPORTED.
 */
export class DogechainBackend implements ChainBackend {
  readonly name: string;
  readonly capabilities: BackendCapabilities = {
    getTipHeight: true,
    getAddressUtxos: false,
    getAddressTransactions: true,
    getTransaction: true,
    getRawTransaction: false,
    broadcastTransaction: false,
    getFeeEstimates: true,
    getNetwork: true,
    getUtxo: false,
  };
  readonly http: ServiceClient;
  private readonly tipTtl: number;
  /** Confirmed transactions by txid (reused while a listing still puts them in the same block). */
  private readonly txs = new Map<string, Transaction>();

  constructor(options: DogechainOptions = {}) {
    this.http = new ServiceClient(options, { baseUrl: DOGECHAIN_URL, limits: DOGECHAIN_FREE_LIMITS, name: options.name ?? 'Dogechain' });
    this.name = this.http.name;
    this.tipTtl = options.tipCacheMs ?? TIP_TTL_MS;
  }

  budgetStatus(): BudgetStatus {
    return this.http.budget.status();
  }

  /** Best block height and hash from `GET /network`. */
  async getTip(opts: RequestOptions = {}): Promise<ChainTip> {
    const d = await this.getData('/network', 'GET /network', opts, this.tipTtl);
    if (asString(d.network, 'data.network', 20) !== 'DOGE') return bad('data.network', '"DOGE"');
    const info = asObject(d.info, 'data.info');
    return { height: asSafeInt(info.block_count, 'data.info.block_count'), hash: asTxid(info.best_block_hash, 'data.info.best_block_hash') };
  }

  async getTipHeight(opts: RequestOptions = {}): Promise<number> {
    return (await this.getTip(opts)).height;
  }

  /** `mainnet` when the service names its chain "DOGE" (it has no genesis-hash route and serves mainnet only). */
  async getNetwork(opts: RequestOptions = {}): Promise<DogeNetwork> {
    await this.getTip(opts);
    return 'mainnet';
  }

  /**
   * Balance and totals of one address from the summary of `GET /address/{a}` (one request). Confirmed
   * totals only: `totalSentKoinu` is confirmed_received minus confirmed_balance, `txCount` its txs_total,
   * `unconfirmedTxCount` 0 (not reported).
   */
  async getAddressBalance(address: string, opts: RequestOptions = {}): Promise<AddressBalance> {
    const d = await this.addressPage(address, 1, opts);
    return summaryToBalance(address, asObject(d.summary, 'data.summary'), 'data.summary');
  }

  /**
   * Transactions touching an address, newest first: the listing (ten a page) and then `GET /tx/{txid}` for each
   * one not yet seen in this session. Outputs and inputs are the service's claim (see the class notes).
   */
  async getAddressTransactions(address: string, opts: AddressTransactionsOptions = {}): Promise<Transaction[]> {
    const limit = opts.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('limit must be an integer from 1 to 1000');
    const rows = new Map<string, number | null>();
    let total: number | undefined;
    for (let page = 1; page <= HISTORY_MAX_PAGES && rows.size < limit; page++) {
      const d = await this.addressPage(address, page, opts);
      if (asSafeInt(d.page, 'data.page') !== page) return bad('data.page', 'the page asked for');
      total ??= asSafeInt(asObject(d.summary, 'data.summary').txs_total, 'data.summary.txs_total');
      const list = asArray(d.transactions, 'data.transactions');
      if (list.length > PAGE) return bad('data.transactions', `at most ${PAGE} rows a page`);
      let added = 0;
      for (const [k, item] of list.entries()) {
        const r = asObject(item, `data.transactions[${k}]`);
        const id = asTxid(r.hash, `data.transactions[${k}].hash`);
        const block = opt(r, 'block');
        if (rows.has(id)) continue;
        rows.set(id, block === undefined ? null : asSafeInt(block, `data.transactions[${k}].block`));
        added++;
      }
      if (list.length < PAGE || rows.size >= total) break;
      if (added === 0) throw new BackendError('BAD_RESPONSE', `${this.name}: the next history page brought nothing new (the listing does not end).`);
    }
    const out: Transaction[] = [];
    for (const [id, height] of [...rows].slice(0, limit)) {
      const cached = this.txs.get(id);
      const tx = cached && height !== null && cached.status.blockHeight === height ? cached : await this.getTransaction(id, opts);
      if (tx === null) throw new BackendError('BAD_RESPONSE', `${this.name}: a listed transaction is not known to the same service.`);
      out.push(tx);
    }
    out.sort((a, b) => (a.status.confirmed === b.status.confirmed ? (b.status.blockHeight ?? 0) - (a.status.blockHeight ?? 0) : a.status.confirmed ? 1 : -1));
    return out;
  }

  /** One transaction (status, outpoints, claimed values and addresses), or null when the service does not know it. */
  async getTransaction(txid: string, opts: RequestOptions = {}): Promise<Transaction | null> {
    const id = normalizeTxid(txid);
    const r = await this.http.get(`/tx/${id}`, 'GET /tx', { signal: opts.signal });
    if (r.status === 404) return null;
    const d = this.dataOf(r, 'GET /tx');
    const o = asObject(d.transaction, 'data.transaction');
    if (asTxid(o.hash, 'data.transaction.hash') !== id) throw new BackendError('BAD_RESPONSE', 'Server returned a different transaction than the one requested.');
    const jIn = asArray(o.inputs, 'data.transaction.inputs');
    const jOut = asArray(o.outputs, 'data.transaction.outputs');
    if (opt(o, 'inputs_n') !== undefined && asSafeInt(o.inputs_n, 'data.transaction.inputs_n') !== jIn.length) return bad('data.transaction.inputs_n', 'the number of inputs listed');
    if (opt(o, 'outputs_n') !== undefined && asSafeInt(o.outputs_n, 'data.transaction.outputs_n') !== jOut.length) return bad('data.transaction.outputs_n', 'the number of outputs listed');
    const inputs: TxInput[] = jIn.map((item, k) => {
      const p = `data.transaction.inputs[${k}]`;
      const ji = asObject(item, p);
      if (asSafeInt(ji.index, `${p}.index`) !== k) return bad(`${p}.index`, 'the input position');
      const prev = opt(ji, 'previous_output');
      if (prev === undefined) return { txid: NULL_TXID, vout: U32_MAX, coinbase: true };
      const po = asObject(prev, `${p}.previous_output`);
      const vout = asSafeInt(po.index, `${p}.previous_output.index`);
      if (vout > U32_MAX) return bad(`${p}.previous_output.index`, 'an output index');
      const input: TxInput = { txid: asTxid(po.hash, `${p}.previous_output.hash`), vout, coinbase: false };
      const v = opt(ji, 'value');
      const a = opt(ji, 'address');
      if (v !== undefined) input.prevout = { valueKoinu: doge(v, `${p}.value`), ...(a !== undefined ? { address: asString(a, `${p}.address`, 100) } : {}) };
      return input;
    });
    const outputs: TxOutput[] = jOut.map((item, k) => {
      const p = `data.transaction.outputs[${k}]`;
      const jo = asObject(item, p);
      if (asSafeInt(jo.index, `${p}.index`) !== k) return bad(`${p}.index`, 'the output position');
      const a = opt(jo, 'address');
      return { index: k, valueKoinu: doge(jo.value, `${p}.value`), ...(a !== undefined ? { address: asString(a, `${p}.address`, 100) } : {}) };
    });
    const status = parseStatus(o, 'data.transaction');
    const tx: Transaction = { txid: id, outputs, inputs, status };
    if (status.confirmed) this.txs.set(id, tx);
    else this.txs.delete(id);
    return tx;
  }

  /**
   * The suggested rate of `GET /fees` ("what recent blocks show gets mined within about 3 blocks 95 times in
   * 100"), koinu per byte as documented, for a target of 3 blocks, as koinu per 1000 bytes.
   */
  async getFeeEstimates(opts: FeeEstimateOptions = {}): Promise<FeeEstimates> {
    const d = await this.getData('/fees', 'GET /fees', opts, 60_000);
    const v = d.suggested_fee_rate_koinu_per_byte;
    if (!(v instanceof RawNumber)) return bad('data.suggested_fee_rate_koinu_per_byte', 'a number');
    const perKb = decimalToScaled(v.text, 3, 'floor', 'data.suggested_fee_rate_koinu_per_byte');
    if (perKb <= 0n) return bad('data.suggested_fee_rate_koinu_per_byte', 'positive');
    return { koinuPerKb: { 3: perKb }, source: 'server' };
  }

  async getAddressUtxos(): Promise<Utxo[]> {
    return this.unsupported('address unspent outputs are');
  }
  async getRawTransaction(): Promise<string | null> {
    return this.unsupported('raw transactions are');
  }
  async broadcastTransaction(): Promise<string> {
    return this.unsupported('sending is');
  }

  private unsupported(what: string): never {
    throw new BackendError('UNSUPPORTED', `${this.name}: ${what} not offered by this service.`);
  }

  private async addressPage(address: string, page: number, opts: RequestOptions): Promise<JsonObject> {
    if (typeof address !== 'string') throw new TypeError('address must be a string');
    try {
      scriptHexForAddress(address, 'mainnet');
    } catch (e) {
      throw new TypeError(`address must be a valid Dogecoin mainnet address (this service serves mainnet only): ${(e as Error).message}`);
    }
    const d = await this.getData(`/address/${encodeURIComponent(address)}?page=${page}`, 'GET /address', opts);
    if (asString(d.address, 'data.address', 64) !== address) throw new BackendError('BAD_RESPONSE', `${this.name}: the answer is about a different address than the one asked for.`);
    return d;
  }

  private async getData(path: string, what: string, opts: RequestOptions, ttl?: number): Promise<JsonObject> {
    const r = await this.http.get(path, what, { signal: opts.signal, ...(ttl !== undefined ? { ttl } : {}) });
    return this.dataOf(r, what);
  }

  private dataOf(r: HttpResult, what: string): JsonObject {
    if (!r.ok) throw new BackendError('HTTP', `${this.name}: HTTP ${r.status} for ${what}: ${failText(r.text)}`, { status: r.status });
    const root = asObject(parseJsonExact(r.text), what);
    if (root.status !== 'success') throw new BackendError('HTTP', `${this.name}: ${what} failed: ${failText(r.text)}`, { status: r.status });
    return asObject(root.data, `${what}.data`);
  }
}

function parseStatus(o: JsonObject, path: string): TxStatus {
  const h = opt(o, 'block_height');
  const conf = asSafeInt(o.confirmations, `${path}.confirmations`);
  if (h === undefined) {
    if (conf !== 0) return bad(`${path}.confirmations`, '0 for an unconfirmed transaction');
    return { confirmed: false };
  }
  if (conf < 1) return bad(`${path}.confirmations`, 'at least 1 for a transaction in a block');
  const status: TxStatus = { confirmed: true, blockHeight: asSafeInt(h, `${path}.block_height`) };
  const hash = opt(o, 'block_hash');
  if (hash !== undefined) status.blockHash = asTxid(hash, `${path}.block_hash`);
  const time = opt(o, 'time');
  if (time !== undefined) status.blockTime = asSafeInt(time, `${path}.time`);
  return status;
}
