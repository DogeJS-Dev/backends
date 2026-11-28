/**
 * `@dogejs/backends/lite`: just what a web component such as a pay button needs. An Esplora client with
 * tip height, address transactions, single transactions and the network check (same parsers and
 * validation as the full client), and the address watcher. No UTXOs, raw transactions (SHA-256),
 * broadcast, fee estimates, Core RPC or fallback logic.
 */
export * from './entry-common.js';
export { EsploraLiteBackend } from './esplora-lite.js';
export type { EsploraOptions } from './esplora-lite.js';
export { AddressWatcher, watchAddress, WatchEvent } from './address-watch.js';
export type {
  AddressWatchSource,
  ConfirmationDetail,
  ConfirmedDetail,
  DetectedDetail,
  ErrorDetail,
  PollDetail,
  ReorgedDetail,
  ReorgReason,
  WatchEventMap,
  WatchOptions,
  WatchState,
} from './address-watch.js';
export { assertNetwork } from './networks.js';
