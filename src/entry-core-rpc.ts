/** `@dogejs/backends/core-rpc`: Dogecoin Core JSON-RPC. */
export * from './entry-common.js';
export { CoreRpcBackend } from './core-rpc.js';
export type { CoreRpcOptions } from './core-rpc.js';
export { RawNumber } from './json.js';
export type { JsonValue } from './json.js';
export { assertNetwork, GENESIS_HASHES, networkFromGenesisHash } from './networks.js';
