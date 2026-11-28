import { BackendError } from './errors.js';
import { checkTimeout, excerpt, httpRequest, parseBaseUrl, resolveFetch, type FetchLike } from './http.js';
import { parseJsonExact, RawNumber, toPlain, type JsonValue } from './json.js';
import { txidOfRawHex } from './sha256.js';
import { networkFromGenesisHash } from './networks.js';
import { NULL_TXID, U32_MAX } from './esplora-parse.js';
import type {
  AddressTransactionsOptions,
  BackendCapabilities,
  ChainBackend,
  FeeEstimateOptions,
  FeeEstimates,
  DogeNetwork,
  RequestOptions,
  Transaction,
  TxInput,
  TxOutput,
  TxStatus,
  Utxo,
  UtxoLookup,
} from './types.js';
import { asArray, asBool, asDogeAmount, asHex, asObject, asSafeInt, asString, asTxid, bad, isHex, normalizeTxid, opt, type JsonObject } from './validate.js';

/*
 * Method and result facts (confirmed from Dogecoin Core, a local clone of github.com/dogecoin/dogecoin, commit e7c9581):
 *   getblockcount                      -> n                            src/rpc/blockchain.cpp:195
 *   getrawtransaction txid verbose     -> hex string | object          src/rpc/rawtransaction.cpp:127-260
 *       object: hex, txid, vout[{value, n, scriptPubKey{hex, type, addresses[]}}], blockhash?, confirmations?, time?, blocktime?
 *       (TxToJSON rawtransaction.cpp:~75-125; confirmations omitted for mempool txs; 0 if block is off the active chain)
 *       Without -txindex only mempool (and txs with unspent outputs) are found: error -5 "No such mempool transaction. Use -txindex ..." (line ~225)
 *   getblockheader hash verbose        -> {height, confirmations(-1 if off-chain), time, ...}  blockchain.cpp:~120-160
 *   sendrawtransaction hex             -> txid string; errors -22 (decode), -25, -26 (rejected), -27 (already in chain)
 *       rawtransaction.cpp:861-925, codes src/rpc/protocol.h:46-58
 *   estimatesmartfee nblocks           -> {feerate: DOGE per kB or -1, blocks}   src/rpc/mining.cpp:~895-925
 *   Amounts are JSON numbers printed by ValueFromAmount as "%d.%08d" (src/rpc/server.cpp:137): exact decimal text.
 *   Error reply: {"result":null,"error":{"code":n,"message":s},"id":...}; HTTP status 500 for RPC errors,
 *   404 for method-not-found, 401 for bad auth, 403 for rpcallowip (src/httprpc.cpp:70-85, 170-195).
 *   getblockhash 0 / getblockchaininfo.chain ("main" | "test" | "regtest", chainparams.cpp:76,230,383)  blockchain.cpp:654, :1230
 *   gettxout txid n include_mempool    -> null (spent OR unknown) | {bestblock, confirmations (0 = mempool), value, scriptPubKey{hex, addresses?}, version, coinbase}
 *       blockchain.cpp:1008-1085. null cannot tell "spent" from "never existed" (it returns NullUniValue for both).
 *   TxToJSON vin entries: {coinbase, sequence} or {txid, vout, scriptSig, sequence}  rawtransaction.cpp:72-96. No previous-output values.
 *   There is no address index, no scantxoutset, no getaddress* RPC in this tree: address queries are UNSUPPORTED.
 */

/** Settings of a {@link CoreRpcBackend}. `url` is required: there is no default endpoint. */
export interface CoreRpcOptions {
  /** Full RPC URL of your own node, e.g. http://127.0.0.1:22555/ (mainnet default RPC port in Core is 22555). Required; no default. */
  url: string;
  /** rpcuser. Sent as HTTP Basic auth; never logged or included in errors. */
  username?: string;
  /** rpcpassword (or the cookie file's password, with username "__cookie__"). */
  password?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Fail with BAD_RESPONSE when `getrawtransaction` has no `vin` (Core always sends it). Default false: `inputs` is then left undefined. */
  requireInputs?: boolean;
  fetch?: FetchLike;
  name?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_TARGETS = [1, 2, 3, 6, 12, 24] as const;
const REJECT_CODES = new Set([-22, -25, -26, -27]); // protocol.h: DESERIALIZATION_ERROR, VERIFY_ERROR, VERIFY_REJECTED, VERIFY_ALREADY_IN_CHAIN

function basicAuth(user: string, pass: string): string {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

/**
 * ChainBackend over Dogecoin Core's JSON-RPC.
 *
 * Intended for Node, or a browser page talking to the user's OWN node. Caveats:
 *  - Core's RPC has no CORS support. A browser page on another origin cannot call it unless you put a
 *    reverse proxy in front that answers preflight requests and adds Access-Control-* headers.
 *  - Core's RPC credentials give wallet and node control. Never embed them in a public web page; a
 *    page's JavaScript (and everyone who loads it) can read them. Use a restricted rpcauth user on a
 *    private network, or do not expose RPC to browsers at all.
 *  - Do not expose the RPC port to the internet.
 * This class never logs, and never puts the URL or credentials into error messages.
 *
 * Core has no address index, so getAddressUtxos and getAddressTransactions are UNSUPPORTED.
 */
export class CoreRpcBackend implements ChainBackend {
  readonly name: string;
  readonly capabilities: BackendCapabilities = {
    getTipHeight: true,
    getAddressUtxos: false,
    getAddressTransactions: false,
    getTransaction: true,
    getRawTransaction: true,
    broadcastTransaction: true,
    getFeeEstimates: true,
    getNetwork: true,
    getUtxo: true,
  };
  private readonly url: string;
  private readonly auth: string | undefined;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchImpl: FetchLike;
  private readonly requireInputs: boolean;
  private nextId = 1;

  constructor(options: CoreRpcOptions) {
    if (!options || typeof options.url !== 'string') throw new TypeError('CoreRpcBackend: url is required (bring your own node).');
    this.url = parseBaseUrl(options.url, 'CoreRpcBackend url') + '/';
    if ((options.username === undefined) !== (options.password === undefined)) {
      throw new TypeError('CoreRpcBackend: provide both username and password, or neither.');
    }
    this.auth = options.username !== undefined && options.password !== undefined ? basicAuth(options.username, options.password) : undefined;
    this.timeoutMs = checkTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.maxBytes = options.maxResponseBytes ?? 8 * 1024 * 1024;
    this.requireInputs = options.requireInputs === true;
    this.fetchImpl = resolveFetch(options.fetch);
    this.name = options.name ?? 'core-rpc';
  }

  /**
   * Generic typed JSON-RPC call. `T` is your assertion about the result shape; nothing is validated.
   * Numbers in the result are converted to JS doubles, so DOGE amounts lose exactness: use
   * {@link callExact} (or the typed ChainBackend methods) for money.
   * Throws BackendError HTTP (with rpcCode) when Core returns an error object.
   */
  async call<T = unknown>(method: string, params: readonly unknown[] = [], opts: RequestOptions = {}): Promise<T> {
    return toPlain(await this.callExact(method, params, opts)) as T;
  }

  /** Like {@link call} but numbers stay exact: they are {@link RawNumber} values holding the source text. */
  async callExact(method: string, params: readonly unknown[] = [], opts: RequestOptions = {}): Promise<JsonValue> {
    if (typeof method !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/i.test(method)) throw new TypeError('RPC method name must be letters, digits and underscores, starting with a letter (at most 64 characters).');
    const id = `dogejs-${this.nextId++}`;
    const body = JSON.stringify({ jsonrpc: '1.0', id, method, params }, (_k, v) => {
      if (typeof v === 'bigint') throw new TypeError('bigint cannot be sent as a JSON-RPC param; pass a string or number');
      return v as unknown;
    });
    const headers: Record<string, string> = { 'content-type': 'text/plain', accept: 'application/json' };
    if (this.auth) headers.authorization = this.auth;
    const r = await httpRequest(
      this.fetchImpl,
      this.url,
      { method: 'POST', headers, body, credentials: 'omit', cache: 'no-store', redirect: 'error' },
      { timeoutMs: this.timeoutMs, maxBytes: this.maxBytes, signal: opts.signal },
      `${this.name} ${method}`,
    );
    if (r.status === 401) throw new BackendError('HTTP', `${this.name}: HTTP 401 unauthorized (check the RPC username/password).`, { status: 401 });
    if (r.status === 403) throw new BackendError('HTTP', `${this.name}: HTTP 403 forbidden (Core -rpcallowip, or a proxy, refused this client).`, { status: 403 });
    // Core sends JSON-RPC errors with HTTP 500 (or 404/400), so try to read the body before judging the status.
    let reply: JsonValue;
    try {
      reply = parseJsonExact(r.text);
    } catch (e) {
      if (!r.ok) throw new BackendError('HTTP', `${this.name}: HTTP ${r.status}: ${excerpt(r.text)}`, { status: r.status });
      throw e;
    }
    const o = asObject(reply, 'RPC reply');
    const err = opt(o, 'error');
    if (err !== undefined) {
      const eo = asObject(err, 'RPC error');
      const code = asSafeInt(eo.code, 'RPC error code', Number.MIN_SAFE_INTEGER);
      const message = asString(eo.message, 'RPC error message', 1000);
      throw new BackendError('HTTP', `${this.name}: ${method} failed with RPC error ${code}: ${excerpt(message, 300)}`, { status: r.status, rpcCode: code });
    }
    if (!r.ok) throw new BackendError('HTTP', `${this.name}: HTTP ${r.status} for ${method}.`, { status: r.status });
    if (!('result' in o) || o.id !== id) throw new BackendError('BAD_RESPONSE', `${this.name}: reply to ${method} has no result or a mismatched id.`);
    return o.result as JsonValue;
  }

  async getTipHeight(opts: RequestOptions = {}): Promise<number> {
    return asSafeInt(await this.callExact('getblockcount', [], opts), 'getblockcount result');
  }

  /**
   * Network from the genesis block: `getblockhash 0` compared with the hashes embedded from chainparams.cpp.
   * `getblockchaininfo.chain` is read too and must agree ("main", "test", "regtest"); a node that says one
   * thing and has another genesis hash fails with BAD_RESPONSE rather than guessing.
   */
  async getNetwork(opts: RequestOptions = {}): Promise<DogeNetwork> {
    const [hash, info] = await Promise.all([this.callExact('getblockhash', [0], opts), this.callExact('getblockchaininfo', [], opts)]);
    const derived = networkFromGenesisHash(asTxid(hash, 'getblockhash result'));
    const chain = asString(asObject(info, 'getblockchaininfo result').chain, 'getblockchaininfo.chain', 32);
    const named: DogeNetwork | undefined = chain === 'main' ? 'mainnet' : chain === 'test' ? 'testnet' : chain === 'regtest' ? 'regtest' : undefined;
    if (named !== undefined && named !== derived) {
      throw new BackendError('BAD_RESPONSE', `${this.name}: getblockchaininfo says "${chain}" but the genesis block hash is ${derived === 'unknown' ? 'not a known Dogecoin one' : `the ${derived} one`}.`);
    }
    return derived;
  }

  /**
   * State of one output via `gettxout txid n true` (UTXO set including the mempool).
   * `gettxout` returns null for BOTH "spent" and "never existed", so null is followed by a
   * `getrawtransaction` lookup: transaction known and output exists -> spent; otherwise `unknown`.
   * Without `-txindex` Core only finds transactions with an unspent output or in the mempool, so a
   * fully spent old transaction yields `unknown` (never a guessed "spent"). Mempool spends count as spent.
   * `spentBy` is never available from Core. For a confirmed coin the block height is derived from
   * `confirmations` and the header of the `bestblock` that Core named in the same reply (no tip race);
   * the block hash is not reported.
   */
  async getUtxo(txid: string, vout: number, opts: RequestOptions = {}): Promise<UtxoLookup> {
    const id = normalizeTxid(txid);
    if (!Number.isSafeInteger(vout) || vout < 0 || vout > 0x7fffffff) throw new RangeError('vout must be an integer from 0 to 2147483647 (Core reads it as an int)');
    const res = await this.callExact('gettxout', [id, vout, true], opts);
    if (res === null) {
      let tx: Transaction | null;
      try {
        tx = await this.getTransaction(id, opts);
      } catch (e) {
        if (e instanceof BackendError && e.code === 'UNSUPPORTED') {
          return { state: 'unknown', reason: 'not in the UTXO set, and this node cannot look up the transaction without -txindex=1 to tell spent from never existed' };
        }
        throw e;
      }
      if (tx === null) return { state: 'unknown', reason: 'the node does not know this transaction (a spent output of a confirmed transaction needs -txindex=1 to be recognised)' };
      const out = tx.outputs[vout];
      if (out === undefined) return { state: 'unknown', reason: `the transaction has no output ${vout}` };
      if (out.scriptPubKeyHex?.startsWith('6a')) return { state: 'unknown', reason: 'not a spendable output (OP_RETURN)' };
      return { state: 'spent' };
    }
    const o = asObject(res, 'gettxout result');
    const bestblock = asTxid(o.bestblock, 'gettxout.bestblock');
    const confirmations = asSafeInt(o.confirmations, 'gettxout.confirmations');
    const spk = asObject(o.scriptPubKey, 'gettxout.scriptPubKey');
    const utxo: Utxo & { address?: string; scriptPubKeyHex?: string; coinbase?: boolean } = {
      txid: id,
      vout,
      valueKoinu: asDogeAmount(o.value, 'gettxout.value'),
      status: { confirmed: false },
    };
    const addr = opt(spk, 'address');
    const addrs = opt(spk, 'addresses');
    if (addr !== undefined) utxo.address = asString(addr, 'gettxout.scriptPubKey.address', 128);
    else if (addrs !== undefined) {
      const list = asArray(addrs, 'gettxout.scriptPubKey.addresses');
      if (list.length === 1) utxo.address = asString(list[0], 'gettxout.scriptPubKey.addresses[0]', 128);
    }
    const shex = opt(spk, 'hex');
    if (shex !== undefined) utxo.scriptPubKeyHex = asHex(shex, 'gettxout.scriptPubKey.hex', 20_000);
    const cb = opt(o, 'coinbase');
    if (cb !== undefined) utxo.coinbase = asBool(cb, 'gettxout.coinbase');
    if (confirmations > 0) {
      const hdr = asObject(await this.callExact('getblockheader', [bestblock, true], opts), 'getblockheader result');
      const bestHeight = asSafeInt(hdr.height, 'getblockheader.height');
      if (confirmations > bestHeight + 1) return bad('gettxout.confirmations', 'no larger than the chain height + 1');
      utxo.status = { confirmed: true, blockHeight: bestHeight - confirmations + 1 };
    }
    return { state: 'unspent', utxo };
  }

  getAddressUtxos(_address: string, _opts?: RequestOptions): Promise<Utxo[]> {
    return Promise.reject(unsupportedAddressIndex(this.name, 'getAddressUtxos'));
  }

  getAddressTransactions(_address: string, _opts?: AddressTransactionsOptions): Promise<Transaction[]> {
    return Promise.reject(unsupportedAddressIndex(this.name, 'getAddressTransactions'));
  }

  async getTransaction(txid: string, opts: RequestOptions = {}): Promise<Transaction | null> {
    const id = normalizeTxid(txid);
    let result: JsonValue;
    try {
      result = await this.callExact('getrawtransaction', [id, true], opts);
    } catch (e) {
      const nf = notFound(e, this.name);
      if (nf === 'missing') return null;
      throw nf;
    }
    const o = asObject(result, 'getrawtransaction result');
    if (asTxid(o.txid, 'txid') !== id) throw new BackendError('BAD_RESPONSE', `${this.name}: Core returned a different transaction than requested.`);
    const hex = opt(o, 'hex');
    if (hex !== undefined && txidOfRawHex(asHex(hex, 'hex')) !== id) {
      throw new BackendError('BAD_RESPONSE', `${this.name}: transaction hex does not hash to the txid.`);
    }
    const outputs: TxOutput[] = asArray(o.vout, 'vout').map((item, i) => {
      const p = `vout[${i}]`;
      const out = asObject(item, p);
      const spk = asObject(out.scriptPubKey, `${p}.scriptPubKey`);
      const result: TxOutput = { index: asSafeInt(out.n, `${p}.n`), valueKoinu: asDogeAmount(out.value, `${p}.value`) };
      if (result.index !== i) bad(`${p}.n`, 'equal to its position');
      const addrs = opt(spk, 'addresses');
      const single = opt(spk, 'address');
      if (single !== undefined) result.address = asString(single, `${p}.scriptPubKey.address`, 128);
      else if (addrs !== undefined) {
        const list = asArray(addrs, `${p}.scriptPubKey.addresses`);
        if (list.length === 1) result.address = asString(list[0], `${p}.scriptPubKey.addresses[0]`, 128);
      }
      const shex = opt(spk, 'hex');
      if (shex !== undefined) result.scriptPubKeyHex = asHex(shex, `${p}.scriptPubKey.hex`, 20_000);
      return result;
    });
    const rawVin = opt(o, 'vin');
    if (rawVin === undefined && this.requireInputs) return bad('vin', 'an array of inputs');
    let inputs: TxInput[] | undefined;
    if (rawVin !== undefined) {
      inputs = asArray(rawVin, 'vin').map((item, i) => parseCoreInput(item, `vin[${i}]`));
      if (inputs.length === 0 || inputs.length > 100_000) return bad('vin', 'a non-empty, plausible list of inputs');
    }
    const status = await this.statusOf(o, opts);
    return { txid: id, outputs, ...(inputs ? { inputs } : {}), status };
  }

  async getRawTransaction(txid: string, opts: RequestOptions = {}): Promise<string | null> {
    const id = normalizeTxid(txid);
    let result: JsonValue;
    try {
      result = await this.callExact('getrawtransaction', [id, false], opts);
    } catch (e) {
      const nf = notFound(e, this.name);
      if (nf === 'missing') return null;
      throw nf;
    }
    const hex = asHex(result, 'getrawtransaction result');
    if (txidOfRawHex(hex) !== id) throw new BackendError('BAD_RESPONSE', `${this.name}: raw transaction does not hash to the requested txid.`);
    return hex;
  }

  async broadcastTransaction(hex: string, opts: RequestOptions = {}): Promise<string> {
    if (typeof hex !== 'string' || hex.length === 0 || !isHex(hex)) throw new TypeError('hex must be a non-empty even-length hex string');
    const expected = txidOfRawHex(hex.toLowerCase());
    let result: JsonValue;
    try {
      result = await this.callExact('sendrawtransaction', [hex], opts);
    } catch (e) {
      if (e instanceof BackendError && e.rpcCode !== undefined && REJECT_CODES.has(e.rpcCode)) {
        throw new BackendError('REJECTED', e.message, { status: e.status ?? 0, rpcCode: e.rpcCode });
      }
      throw e;
    }
    const id = asTxid(result, 'sendrawtransaction result');
    if (id !== expected) throw new BackendError('BAD_RESPONSE', `${this.name}: node returned a txid that does not match the transaction sent.`);
    return id;
  }

  /** Uses estimatesmartfee per target; Core returns DOGE/kB, converted exactly to koinu/kB. Targets without data (-1) are omitted. */
  async getFeeEstimates(opts: FeeEstimateOptions = {}): Promise<FeeEstimates> {
    const targets = opts.targets ?? DEFAULT_TARGETS;
    for (const t of targets) if (!Number.isInteger(t) || t < 1 || t > 1008) throw new RangeError('fee targets must be integers from 1 to 1008');
    const results = await Promise.all(targets.map((t) => this.callExact('estimatesmartfee', [t], opts)));
    const koinuPerKb: Record<number, bigint> = {};
    results.forEach((res, i) => {
      const o = asObject(res, 'estimatesmartfee result');
      const rate = o.feerate;
      if (!(rate instanceof RawNumber)) return bad('feerate', 'a number');
      if (rate.text.startsWith('-')) return; // not enough data
      koinuPerKb[targets[i] as number] = asDogeAmount(rate, 'feerate');
    });
    return { koinuPerKb };
  }

  private async statusOf(o: JsonObject, opts: RequestOptions): Promise<TxStatus> {
    const blockhash = opt(o, 'blockhash');
    if (blockhash === undefined) return { confirmed: false };
    const hash = asTxid(blockhash, 'blockhash');
    const confirmations = opt(o, 'confirmations');
    if (confirmations === undefined || asSafeInt(confirmations, 'confirmations') < 1) return { confirmed: false };
    // getrawtransaction gives confirmations but not the height: ask the header (exact, no tip race).
    const hdr = asObject(await this.callExact('getblockheader', [hash, true], opts), 'getblockheader result');
    const hdrConf = asSafeInt(hdr.confirmations, 'getblockheader.confirmations', -1);
    if (hdrConf < 1) return { confirmed: false }; // block is not on the active chain
    const status: TxStatus = { confirmed: true, blockHeight: asSafeInt(hdr.height, 'getblockheader.height'), blockHash: hash };
    const time = opt(o, 'blocktime');
    if (time !== undefined) status.blockTime = asSafeInt(time, 'blocktime');
    return status;
  }
}

function parseCoreInput(v: JsonValue, path: string): TxInput {
  const o = asObject(v, path);
  const seq = opt(o, 'sequence');
  let sequence: number | undefined;
  if (seq !== undefined) {
    sequence = asSafeInt(seq, `${path}.sequence`);
    if (sequence > U32_MAX) return bad(`${path}.sequence`, 'at most 4294967295');
  }
  if (opt(o, 'coinbase') !== undefined) {
    asHex(o.coinbase, `${path}.coinbase`, 200);
    if (opt(o, 'txid') !== undefined || opt(o, 'vout') !== undefined) return bad(path, 'either a coinbase input or a normal input, not both');
    return { txid: NULL_TXID, vout: U32_MAX, coinbase: true, ...(sequence !== undefined ? { sequence } : {}) };
  }
  const txid = asTxid(o.txid, `${path}.txid`);
  const vout = asSafeInt(o.vout, `${path}.vout`);
  if (vout > U32_MAX) return bad(`${path}.vout`, 'an output index of at most 4294967295');
  if (txid === NULL_TXID && vout === U32_MAX) return bad(path, 'a coinbase input to use the null outpoint');
  return { txid, vout, coinbase: false, ...(sequence !== undefined ? { sequence } : {}) };
}

function unsupportedAddressIndex(name: string, method: string): BackendError {
  return new BackendError(
    'UNSUPPORTED',
    `${name}: ${method} is not available. Dogecoin Core has no address index (no RPC looks up outputs by address). Use an Esplora/electrs-doge backend, or a FallbackBackend that includes one.`,
  );
}

/** 'missing' for Core's "No such mempool or blockchain transaction"; UNSUPPORTED when the node lacks -txindex; otherwise the error. */
function notFound(e: unknown, name: string): 'missing' | unknown {
  if (e instanceof BackendError && e.rpcCode === -5) {
    if (/txindex/i.test(e.message)) {
      return new BackendError('UNSUPPORTED', `${name}: this node cannot look up confirmed transactions without -txindex=1; "not found" would be misleading.`, { rpcCode: -5 });
    }
    return 'missing';
  }
  return e;
}
