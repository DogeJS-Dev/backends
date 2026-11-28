/** `@dogejs/backends/fallback`: fail-over, agreement and network checks over several backends. */
export * from './entry-common.js';
export { FallbackBackend } from './fallback.js';
export type { AgreementMethod, AgreementOptions, FallbackOptions } from './fallback.js';
export { assertNetwork, GENESIS_HASHES, networkFromGenesisHash } from './networks.js';
