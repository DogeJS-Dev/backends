import { BackendError } from './errors.js';
import type { DogeNetwork } from './types.js';

export type { DogeNetwork };

/**
 * Genesis block hash of each network, in the order `getblockhash 0` and Esplora's
 * `/block-height/0` print it.
 *
 * Copied from Dogecoin Core (github.com/dogecoin/dogecoin):
 *   mainnet  src/chainparams.cpp:160  assert(consensus.hashGenesisBlock == uint256S("0x1a91e3da..."))  inside CMainParams (line 70)
 *   testnet  src/chainparams.cpp:320  ... "0xbb0a7826..."                                                inside CTestNetParams (line 223)
 *   regtest  src/chainparams.cpp:450  ... "0x3d2160a3..."                                                inside CRegTestParams (line 377)
 * Hashes are in the usual display order (what getblockhash 0 and Esplora's /block-height/0 print).
 */
export const GENESIS_HASHES: Readonly<Record<'mainnet' | 'testnet' | 'regtest', string>> = {
  mainnet: '1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691',
  testnet: 'bb0a78264637406b6360aad926284d544d7049f45189db5664f3c4d07350559e',
  regtest: '3d2160a3b5dc4a9d62e7e66a295f70313ac808440ef7400d6c0772171ce973a5',
};

/** Maps a genesis block hash (any case) to a network name. Anything else is `unknown`. */
export function networkFromGenesisHash(hash: string): DogeNetwork {
  const h = typeof hash === 'string' ? hash.toLowerCase() : '';
  if (h === GENESIS_HASHES.mainnet) return 'mainnet';
  if (h === GENESIS_HASHES.testnet) return 'testnet';
  if (h === GENESIS_HASHES.regtest) return 'regtest';
  return 'unknown';
}

/** Anything that can report its network (every ChainBackend in this package that implements `getNetwork`). */
export interface NetworkReporter {
  readonly name: string;
  getNetwork?(opts?: { signal?: AbortSignal }): Promise<DogeNetwork>;
}

/**
 * Throws a `BackendError` with code `WRONG_NETWORK` unless the backend reports `expected`.
 * `expected` must be a real network ('mainnet', 'testnet' or 'regtest'). A backend that reports `unknown`
 * (a genesis hash that is not one of the three) fails the check. A backend that cannot report its
 * network at all fails with `UNSUPPORTED`: it never passes silently.
 */
export async function assertNetwork(backend: NetworkReporter, expected: Exclude<DogeNetwork, 'unknown'>, opts: { signal?: AbortSignal } = {}): Promise<void> {
  if (expected !== 'mainnet' && expected !== 'testnet' && expected !== 'regtest') {
    throw new TypeError("expected network must be 'mainnet', 'testnet' or 'regtest'");
  }
  if (typeof backend.getNetwork !== 'function') {
    throw new BackendError('UNSUPPORTED', `${backend.name}: this backend cannot report its network, so it cannot be checked against ${expected}.`);
  }
  const actual = await backend.getNetwork(opts);
  if (actual !== expected) {
    const what = actual === 'unknown' ? 'a chain whose genesis block is not the Dogecoin mainnet, testnet or regtest one' : actual;
    throw new BackendError('WRONG_NETWORK', `${backend.name}: expected ${expected} but this backend serves ${what}. Check the endpoint URL.`, {
      expectedNetwork: expected,
      actualNetwork: actual,
    });
  }
}
