/**
 * Chain data types shared by all backends. All amounts are bigint koinu
 * (1 DOGE = 100_000_000 koinu); no floating point is used for money.
 *
 * NOTE: these are deliberately self-contained copies; `@dogejs/core` is not a
 * dependency of this package yet. When the workspace is linked, `KOINU_PER_DOGE`/`MAX_MONEY`
 * (core/src/amount.ts) and a shared txid/hex validator should be imported from core instead.
 */

export interface RequestOptions {
  /** Abort the request (in addition to the backend's own timeout). */
  signal?: AbortSignal;
}

/** Confirmation status of a transaction: whether it is confirmed and, if so, the block height, hash and time. */
export interface TxStatus {
  confirmed: boolean;
  /** Height of the confirming block (only when confirmed). */
  blockHeight?: number;
  blockHash?: string;
  /** Block time, unix seconds (only when confirmed). */
  blockTime?: number;
}

/**
 * A transaction output as a backend reports it: index, value in koinu, address (when it is a
 * single standard address) and script.
 */
export interface TxOutput {
  /** Output index within the transaction (vout). */
  index: number;
  valueKoinu: bigint;
  /** Address when the output script has exactly one standard address; undefined for OP_RETURN, multisig, etc. */
  address?: string;
  /** scriptPubKey hex, when the backend supplied it. */
  scriptPubKeyHex?: string;
}

/** The output a transaction input spends, when the backend says what it was. */
export interface TxPrevout {
  valueKoinu: bigint;
  /** Address when the previous output's script has exactly one standard address. */
  address?: string;
  scriptPubKeyHex?: string;
}

/**
 * A transaction input as a backend reports it: the outpoint spent, whether it is a coinbase, and
 * the previous output when the server supplies it.
 */
export interface TxInput {
  /** Txid of the transaction being spent. For a coinbase input this is 64 zeros (the consensus null outpoint). */
  txid: string;
  /** Output index being spent. For a coinbase input this is 4294967295 (0xffffffff). */
  vout: number;
  /** True for the generation input of a coinbase transaction. */
  coinbase: boolean;
  /** nSequence, when the backend supplied it. */
  sequence?: number;
  /**
   * The output being spent. Esplora supplies it (value, address, script) when its index knows the
   * previous transaction; Core's `getrawtransaction` never does. It is the SERVER's claim: a wallet that
   * signs must still verify it (for example by fetching and hashing the previous raw transaction).
   */
  prevout?: TxPrevout;
}

/**
 * A transaction as a backend reports it: txid, inputs, outputs (amounts in koinu), status and,
 * when known, the fee.
 */
export interface Transaction {
  /** Lower-case 64-hex transaction id, always equal to the id that was asked for. */
  txid: string;
  outputs: TxOutput[];
  /**
   * Inputs, in order. Always set by the Esplora and Core backends of this package; optional
   * in the type so that other `ChainBackend` implementations need not provide it.
   */
  inputs?: TxInput[];
  status: TxStatus;
  /** Fee in koinu when the backend reports it (Esplora only). */
  feeKoinu?: bigint;
}

/** An unspent output: outpoint, value in koinu and the status of the transaction that created it. */
export interface Utxo {
  txid: string;
  vout: number;
  valueKoinu: bigint;
  status: TxStatus;
}

/** Result of {@link ChainBackend.getUtxo}. `unknown` is returned instead of guessing. */
export type UtxoLookup =
  | {
      state: 'unspent';
      /** The output, with the confirmation status of the transaction that created it. */
      utxo: Utxo & { address?: string; scriptPubKeyHex?: string; coinbase?: boolean };
    }
  | {
      state: 'spent';
      /** The spending transaction and input index, when the backend says (Esplora does; Core does not). */
      spentBy?: { txid: string; vin: number; confirmed: boolean };
    }
  | {
      /** The backend cannot tell: the transaction or output is not known to it, or it cannot distinguish "spent" from "never existed". */
      state: 'unknown';
      reason: string;
    };

/** The Dogecoin networks this package can tell apart. `unknown` means a genesis hash that is none of the three embedded ones. */
export type DogeNetwork = 'mainnet' | 'testnet' | 'regtest' | 'unknown';

/** Options for `getAddressTransactions`: how many transactions to return. */
export interface AddressTransactionsOptions extends RequestOptions {
  /** Maximum number of transactions to return, newest first (default 50, max 1000). */
  limit?: number;
}

/** Fee estimates by confirmation target in blocks, as koinu per 1000 bytes (bigint). */
export interface FeeEstimates {
  /** Confirmation target in blocks -> fee rate in koinu per 1000 bytes. */
  koinuPerKb: Record<number, bigint>;
  /**
   * Where the rates come from. Absent or `'server'`: the backend's own estimate. `'default'`: the service
   * has no estimate, so these are Dogecoin Core's recommended rate (RECOMMENDED_MIN_TX_FEE, 0.01 DOGE per
   * 1000 bytes), not a reading of the network.
   */
  source?: 'server' | 'default';
}

/** Options for `getFeeEstimates`: the confirmation targets to ask for. */
export interface FeeEstimateOptions extends RequestOptions {
  /** Confirmation targets to ask for (Core only; Esplora returns its own fixed set). */
  targets?: readonly number[];
}

/** Which ChainBackend methods a backend can serve. `getTipHeight` and the rest are never silently emulated. */
export interface BackendCapabilities {
  getTipHeight: boolean;
  getAddressUtxos: boolean;
  getAddressTransactions: boolean;
  getTransaction: boolean;
  getRawTransaction: boolean;
  broadcastTransaction: boolean;
  getFeeEstimates: boolean;
  /** Optional so that capability objects without it stay valid. Absent means "no". */
  getNetwork?: boolean;
  getUtxo?: boolean;
}

/** Name of a data method a backend may serve (a key of {@link BackendCapabilities}). */
export type BackendMethod = keyof BackendCapabilities;

/**
 * What every chain data client offers: tip height, address UTXOs and transactions, one
 * transaction, broadcast and fee estimates. Methods a backend cannot serve are listed in
 * `capabilities`; calling one throws a BackendError with code UNSUPPORTED. Amounts are koinu
 * (bigint).
 */
export interface ChainBackend {
  /** Short label for logs/errors. Never contains credentials. */
  readonly name: string;
  readonly capabilities: BackendCapabilities;
  /** Height of the best block. */
  getTipHeight(opts?: RequestOptions): Promise<number>;
  /** Unspent outputs of an address (confirmed and mempool). Needs an address index. */
  getAddressUtxos(address: string, opts?: RequestOptions): Promise<Utxo[]>;
  /** Transactions touching an address, mempool first then newest-first confirmed. Needs an address index. */
  getAddressTransactions(address: string, opts?: AddressTransactionsOptions): Promise<Transaction[]>;
  /** Decoded transaction, or null when the backend says it does not know it. */
  getTransaction(txid: string, opts?: RequestOptions): Promise<Transaction | null>;
  /** Raw transaction hex (verified against the txid), or null when unknown. */
  getRawTransaction(txid: string, opts?: RequestOptions): Promise<string | null>;
  /** Submits a signed raw transaction (hex) and returns its txid. Throws REJECTED when refused. */
  broadcastTransaction(hex: string, opts?: RequestOptions): Promise<string>;
  getFeeEstimates(opts?: FeeEstimateOptions): Promise<FeeEstimates>;
  /**
   * Which Dogecoin network the backend serves, from its genesis block hash. Optional: check
   * `capabilities.getNetwork`, or use {@link assertNetwork}, which refuses a backend that cannot tell.
   */
  getNetwork?(opts?: RequestOptions): Promise<DogeNetwork>;
  /**
   * State of one output: unspent, spent or unknown. Optional: check `capabilities.getUtxo`.
   * Core answers from its UTXO set (`gettxout`), Esplora from its outspend index.
   */
  getUtxo?(txid: string, vout: number, opts?: RequestOptions): Promise<UtxoLookup>;
}
