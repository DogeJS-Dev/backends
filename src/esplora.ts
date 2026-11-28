import { BackendError } from './errors.js';
import { excerpt } from './http.js';
import { RawNumber } from './json.js';
import { txidOfRawHex } from './sha256.js';
import { EsploraLiteBackend } from './esplora-lite.js';
import { parseStatus, parseUtxo } from './esplora-parse.js';
import type { BackendCapabilities, ChainBackend, FeeEstimateOptions, FeeEstimates, RequestOptions, Utxo, UtxoLookup } from './types.js';
import { asArray, asBool, asObject, asSafeInt, asTxid, assertAddress, bad, decimalToScaled, isHex, normalizeTxid, opt } from './validate.js';

export type { EsploraOptions } from './esplora-lite.js';

/**
 * ChainBackend for an Esplora-compatible REST API (electrs-doge). Extends {@link EsploraLiteBackend}
 * (tip height, address history, single transactions, network check) with UTXOs, raw transactions,
 * broadcast, fee estimates and outspend lookups.
 *
 * Validation: every field is type-checked, hex and ids are length-checked, values must be
 * non-negative integers. Amounts are parsed from the raw JSON text with BigInt, so values above
 * Number.MAX_SAFE_INTEGER (about 90 million DOGE in a single output) are exact rather than
 * rounded; anything above Core's MAX_MONEY (10 billion DOGE) is rejected. Heights, times and
 * indexes must fit Number.MAX_SAFE_INTEGER. The server can still lie about *what* happened:
 * see the trust model in the README.
 */
export class EsploraBackend extends EsploraLiteBackend implements ChainBackend {
  override readonly capabilities: BackendCapabilities = {
    getTipHeight: true,
    getAddressUtxos: true,
    getAddressTransactions: true,
    getTransaction: true,
    getRawTransaction: true,
    broadcastTransaction: true,
    getFeeEstimates: true,
    getNetwork: true,
    getUtxo: true,
  };

  async getAddressUtxos(address: string, opts: RequestOptions = {}): Promise<Utxo[]> {
    assertAddress(address);
    const json = await this.getJson(`/address/${encodeURIComponent(address)}/utxo`, opts);
    return asArray(json, 'utxo list').map((item, i) => parseUtxo(item, `utxo[${i}]`));
  }

  /**
   * State of one output. Three requests at most: the creating transaction (`GET /tx/:txid`), then
   * `GET /tx/:txid/outspend/:vout`.
   *
   * Why two: electrs-doge answers `{"spent": false}` for an outpoint it has never heard of
   * (`lookup_spend` returns None, rest.rs:947-963), so "not spent" alone is not "unspent". The
   * creating transaction must exist and have that output, otherwise the answer is `unknown`.
   * An output whose script starts with OP_RETURN (0x6a) can never be spent and is reported `unknown`
   * ("not a spendable output"). The outspend index includes the mempool (`query.rs` lookup_spend).
   */
  async getUtxo(txid: string, vout: number, opts: RequestOptions = {}): Promise<UtxoLookup> {
    const id = normalizeTxid(txid);
    if (!Number.isSafeInteger(vout) || vout < 0 || vout > 0xffffffff) throw new RangeError('vout must be an integer from 0 to 4294967295');
    const tx = await this.getTransaction(id, opts);
    if (tx === null) return { state: 'unknown', reason: 'the server does not know this transaction' };
    const out = tx.outputs[vout];
    if (out === undefined) return { state: 'unknown', reason: `the transaction has no output ${vout}` };
    if (out.scriptPubKeyHex !== undefined && out.scriptPubKeyHex.startsWith('6a')) return { state: 'unknown', reason: 'not a spendable output (OP_RETURN)' };
    const spend = asObject(await this.getJson(`/tx/${id}/outspend/${vout}`, opts), 'outspend');
    const spent = asBool(spend.spent, 'outspend.spent');
    if (!spent) {
      for (const k of ['txid', 'vin', 'status']) if (opt(spend, k) !== undefined) return bad(`outspend.${k}`, 'absent when the output is unspent');
      const utxo: UtxoLookup & { state: 'unspent' } = {
        state: 'unspent',
        utxo: { txid: id, vout, valueKoinu: out.valueKoinu, status: tx.status, ...(out.address !== undefined ? { address: out.address } : {}), ...(out.scriptPubKeyHex !== undefined ? { scriptPubKeyHex: out.scriptPubKeyHex } : {}), ...(tx.inputs?.[0]?.coinbase ? { coinbase: true } : {}) },
      };
      return utxo;
    }
    const by = { txid: asTxid(spend.txid, 'outspend.txid'), vin: asSafeInt(spend.vin, 'outspend.vin'), confirmed: parseStatus(spend.status, 'outspend.status').confirmed };
    if (by.vin > 0xffffffff) return bad('outspend.vin', 'an input index');
    return { state: 'spent', spentBy: by };
  }

  async getRawTransaction(txid: string, opts: RequestOptions = {}): Promise<string | null> {
    const id = normalizeTxid(txid);
    const r = await this.send('GET', `/tx/${id}/hex`, undefined, opts);
    if (r.status === 404 && /^transaction not found/i.test(r.text.trim())) return null;
    this.expectOk(r, 'GET /tx/:txid/hex');
    const hex = r.text.trim().toLowerCase();
    if (hex.length === 0 || !isHex(hex)) return bad('raw transaction', 'an even-length hex string');
    if (txidOfRawHex(hex) !== id) throw new BackendError('BAD_RESPONSE', 'Raw transaction does not hash to the requested txid.');
    return hex;
  }

  async broadcastTransaction(hex: string, opts: RequestOptions = {}): Promise<string> {
    if (typeof hex !== 'string' || hex.length === 0 || !isHex(hex)) throw new TypeError('hex must be a non-empty even-length hex string');
    const expected = txidOfRawHex(hex.toLowerCase());
    const r = await this.send('POST', '/tx', hex, opts);
    // electrs-doge answers every failed broadcast with HTTP 400 and the node's message (rest.rs:978-992).
    if (r.status === 400) throw new BackendError('REJECTED', `Broadcast rejected: ${excerpt(r.text)}`, { status: 400 });
    this.expectOk(r, 'POST /tx');
    const id = r.text.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(id)) return bad('broadcast response', 'a 64-character hex txid');
    if (id !== expected) throw new BackendError('BAD_RESPONSE', 'Server returned a txid that does not match the transaction that was sent.');
    return id;
  }

  async getFeeEstimates(opts: FeeEstimateOptions = {}): Promise<FeeEstimates> {
    const obj = asObject(await this.getJson('/fee-estimates', opts), 'fee estimates');
    const koinuPerKb: Record<number, bigint> = {};
    for (const key of Object.keys(obj)) {
      if (!/^\d{1,4}$/.test(key)) return bad('fee estimate target', 'a block count');
      const v = obj[key];
      if (!(v instanceof RawNumber)) return bad(`fee estimate ${key}`, 'a number');
      // sat/vB float -> koinu per 1000 bytes, truncated; advisory only.
      koinuPerKb[Number(key)] = decimalToScaled(v.text, 3, 'floor', `fee estimate ${key}`);
    }
    return { koinuPerKb };
  }
}
