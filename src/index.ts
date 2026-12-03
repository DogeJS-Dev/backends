export { BackendError, isBackendError } from './errors.js';
export type { BackendErrorCode, BackendErrorDetails, DisagreementGroup } from './errors.js';
export type {
  AddressTransactionsOptions,
  BackendCapabilities,
  BackendMethod,
  ChainBackend,
  DogeNetwork,
  FeeEstimateOptions,
  FeeEstimates,
  RequestOptions,
  Transaction,
  TxInput,
  TxOutput,
  TxPrevout,
  TxStatus,
  Utxo,
  UtxoLookup,
} from './types.js';
export { assertNetwork, GENESIS_HASHES, networkFromGenesisHash } from './networks.js';
export type { NetworkReporter } from './networks.js';
export { EsploraBackend } from './esplora.js';
export { EsploraLiteBackend } from './esplora-lite.js';
export type { EsploraOptions } from './esplora-lite.js';
export { CoreRpcBackend } from './core-rpc.js';
export type { CoreRpcOptions } from './core-rpc.js';
export { RawNumber } from './json.js';
export type { JsonValue } from './json.js';
export { FallbackBackend } from './fallback.js';
export type { AgreementMethod, AgreementOptions, FallbackOptions } from './fallback.js';
export { AddressWatcher, TransactionWatcher, WatchEvent, watchAddress, watchTransaction } from './watch.js';
export type {
  AddressWatchSource,
  ConfirmationDetail,
  ConfirmedDetail,
  DetectedDetail,
  ErrorDetail,
  PollDetail,
  ReorgedDetail,
  ReorgReason,
  TransactionWatchSource,
  TxConfirmationDetail,
  TxConfirmedDetail,
  TxReorgedDetail,
  TxSeenDetail,
  TxWatchEventMap,
  TxWatchOptions,
  TxWatchState,
  WatchEventMap,
  WatchOptions,
  WatchState,
} from './watch.js';
export { BlockCypherBackend, BLOCKCYPHER_MAINNET_URL, RECOMMENDED_FEE_KOINU_PER_KB } from './blockcypher.js';
export type { AddressBalance, BlockCypherOptions, ChainTip } from './blockcypher.js';
export { BlockchairBackend, BLOCKCHAIR_DOGECOIN_URL } from './blockchair.js';
export { SoChainBackend, SOCHAIN_URL } from './sochain.js';
export type { ServiceLimit, SoChainBalance, SoChainOptions } from './sochain.js';
export { DogechainBackend, DOGECHAIN_URL } from './dogechain.js';
export type { DogechainOptions } from './dogechain.js';
export { PublicServiceBackend } from './public-service.js';
export type { CrossCheck, CrossCheckTip, PublicPoolStatus, PublicServiceId, PublicServiceOptions, PublicServiceStatus } from './public-service.js';
export { RequestBudget, BLOCKCYPHER_FREE_LIMITS, BLOCKCHAIR_FREE_LIMITS, SOCHAIN_FREE_LIMITS, DOGECHAIN_FREE_LIMITS } from './budget.js';
export type { BudgetStatus, BudgetStore, BudgetWindow, BudgetWindowStatus, RequestBudgetOptions } from './budget.js';
export type { PublicServiceClientOptions } from './service.js';
