import { BLOCKCHAIR_FREE_LIMITS, type BudgetStatus } from './budget.js';
import { BackendError } from './errors.js';
import { excerpt } from './http.js';
import { parseJsonExact } from './json.js';
import { decodeRawTx } from './rawtx.js';
import { ServiceClient, type PublicServiceClientOptions } from './service.js';
import { txidOfRawHex } from './sha256.js';
import type { BackendCapabilities, ChainBackend, FeeEstimates, RequestOptions, Transaction, Utxo } from './types.js';
import { asHex, asObject, asSafeInt, asTxid, normalizeTxid, opt } from './validate.js';
import type { ChainTip } from './blockcypher.js';

/*
 * Blockchair Dogecoin API (https://api.blockchair.com/dogecoin), shapes as captured on 2026-11-28:
 *   GET /stats                      {"data":{"blocks":..., "best_block_height":H, "best_block_hash":"...", ...}, "context":{...}}
 *   GET /raw/transaction/:hash      {"data":{"<hash>":{"raw_transaction":"0100...", "decoded_raw_transaction":{...}}}, "context":{...}}
 * The address dashboard timed out (heavy endpoint) and is not used. Keyless limits per the service's
 * documentation (not verified by DogeJS): about 30 requests per minute and 1,440 per day per IP.
 */

/** The public Blockchair Dogecoin (mainnet) API. */
export const BLOCKCHAIR_DOGECOIN_URL = 'https://api.blockchair.com/dogecoin';

/**
 * A second, independent free service with only two uses here: the chain tip (to cross-check
 * BlockCypher's) and raw transactions (hash-checked, so a copy that comes from an indexer other than
 * the one that listed your coins). It is a partial ChainBackend: the other methods are not offered
 * (`capabilities` says so) and throw UNSUPPORTED. It cannot report its network from a genesis hash;
 * its URL path names the chain.
 */
export class BlockchairBackend implements ChainBackend {
  readonly name: string;
  readonly capabilities: BackendCapabilities = {
    getTipHeight: true,
    getAddressUtxos: false,
    getAddressTransactions: false,
    getTransaction: false,
    getRawTransaction: true,
    broadcastTransaction: false,
    getFeeEstimates: false,
    getNetwork: false,
    getUtxo: false,
  };
  readonly http: ServiceClient;

  constructor(options: PublicServiceClientOptions = {}) {
    this.http = new ServiceClient({ cacheMs: 30_000, ...options }, { baseUrl: BLOCKCHAIR_DOGECOIN_URL, limits: BLOCKCHAIR_FREE_LIMITS, name: options.name ?? 'Blockchair' });
    this.name = this.http.name;
  }

  budgetStatus(): BudgetStatus {
    return this.http.budget.status();
  }

  /** Best block height and hash from `GET /stats`. */
  async getTip(opts: RequestOptions = {}): Promise<ChainTip> {
    const r = await this.http.get('/stats', 'GET /stats', { signal: opts.signal });
    this.expectOk(r, 'GET /stats');
    const data = asObject(asObject(parseJsonExact(r.text), 'stats').data, 'stats.data');
    return { height: asSafeInt(data.best_block_height, 'data.best_block_height'), hash: asTxid(data.best_block_hash, 'data.best_block_hash') };
  }

  async getTipHeight(opts: RequestOptions = {}): Promise<number> {
    return (await this.getTip(opts)).height;
  }

  /** Raw hex of a transaction, which must hash to `txid`; null when the service does not know it. */
  async getRawTransaction(txid: string, opts: RequestOptions = {}): Promise<string | null> {
    const id = normalizeTxid(txid);
    const r = await this.http.get(`/raw/transaction/${id}`, 'GET /raw/transaction/:txid', { signal: opts.signal, ttl: 600_000 });
    if (r.status === 404) return null;
    this.expectOk(r, 'GET /raw/transaction/:txid');
    const root = asObject(parseJsonExact(r.text), 'raw transaction');
    const data = root.data;
    // An unknown transaction comes back as an empty list or without the key.
    if (Array.isArray(data) && data.length === 0) return null;
    const byId = asObject(data, 'data');
    const keys = Object.keys(byId);
    if (keys.length === 0) return null;
    if (keys.length !== 1 || keys[0]?.toLowerCase() !== id) throw new BackendError('BAD_RESPONSE', `${this.name}: the answer is about a different transaction than the one asked for.`);
    const entry = asObject(byId[keys[0] as string], `data.${id.slice(0, 8)}`);
    const raw = opt(entry, 'raw_transaction');
    if (raw === undefined) return null;
    const hex = asHex(raw, 'raw_transaction');
    if (hex.length === 0 || txidOfRawHex(hex) !== id) throw new BackendError('BAD_RESPONSE', 'Raw transaction does not hash to the requested txid.');
    decodeRawTx(hex);
    return hex;
  }

  async getAddressUtxos(): Promise<Utxo[]> {
    return this.unsupported('address unspent outputs');
  }
  async getAddressTransactions(): Promise<Transaction[]> {
    return this.unsupported('address history');
  }
  async getTransaction(): Promise<Transaction | null> {
    return this.unsupported('decoded transactions with status');
  }
  async broadcastTransaction(): Promise<string> {
    return this.unsupported('broadcast');
  }
  async getFeeEstimates(): Promise<FeeEstimates> {
    return this.unsupported('fee estimates');
  }

  private unsupported(what: string): never {
    throw new BackendError('UNSUPPORTED', `${this.name}: ${what} are not used from this service.`);
  }

  private expectOk(r: { status: number; ok: boolean; text: string }, what: string): void {
    if (!r.ok) throw new BackendError('HTTP', `${this.name}: HTTP ${r.status} for ${what}: ${excerpt(r.text)}`, { status: r.status });
  }
}
