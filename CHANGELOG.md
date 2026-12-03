# Changelog

## 0.4.0

New, backward compatible (new optional fields and options; one behaviour change, marked).

- **`SoChainBackend`** (SoChain v3, mainnet `DOGE` and testnet `DOGETEST`, keyless, 2,500 a day per IP), built and tested from responses captured on 2026-12-03: tip (`/network_info`), balance, address summary, unspent outputs (every page of ten; each output's `tx_hex` must hash to its txid and hold that output; the hex is kept so the previous transaction costs no request; with nothing pending the outputs must add up to the balance), history (`/transactions` for the ids, then each transaction once), transactions (the JSON is serialized back to raw bytes, which must hash to the txid; outputs and outpoints are read from them). Reads the service's `X-RateLimit-*` headers (`serverLimit`; remaining 0 pauses until the reset). No broadcast and no fee estimate (`UNSUPPORTED`).
- **`DogechainBackend`** (Dogechain.com v3, mainnet, read-only): tip, address balance, paged history, transaction status, fee estimate (`/fees`). Its outputs and inputs are the service's claim (no scripts, no bytes); unspent outputs, raw transactions and broadcast are `UNSUPPORTED`.
- **`PublicServiceBackend` is a pool** with automatic fall-back (same class, same methods; new options `network`, `sochain`, `dogechain`, `order`, `crossCheckBlockCypherMs`, `backoffMs`, `maxBackoffMs`): reads in a preference order (unspent outputs and raw data SoChain, BlockCypher; balances, history and transactions SoChain, Dogechain, BlockCypher), skipping a paused, down or unsupported service; a failing service is skipped 60 s, doubling up to 15 minutes. Sending through BlockCypher only: when it is paused or not answering, `RATE_LIMITED` with `retryAt` ("Sending is paused until HH:MM. Your payment was not sent."). The tip is cross-checked between two services, another operator first, with the 0.3 disagreement rules. `network: 'testnet'` uses SoChain `DOGETEST` only (sending `UNSUPPORTED`). New `status()` (each service's state, allowance, who answered last, whether sending is possible), `sent()`, `canAfford(n)`, `whenFits(n)`. SoChain and Dogechain are opt-in, so 0.3 callers keep contacting only BlockCypher and Blockchair.
- **Behaviour change:** a network failure from BlockCypher while this device's count says requests remain (its over-limit answers carry no CORS headers) is now `RATE_LIMITED` ("BlockCypher is not answering from this connection ...") and pauses it with the same backoff, instead of `NETWORK`.
- Blockchair's refusals (HTTP 402, 429, 430) pause it for 15 minutes inside the pool; they are never an error of the call.
- `BackendError.service` (new optional field): which free service an error is about, or `'all'`.
- `HttpResult.headers`; a readable `Retry-After` on HTTP 429 sets the pause exactly (`RequestBudget.pauseUntil(at)`). New `SOCHAIN_FREE_LIMITS`, `DOGECHAIN_FREE_LIMITS`.
- Tests: 534 -> 564 (30 new in `test/free-pool.test.ts`, on the captured fixtures in `test/fixtures/free/`: parsers, a tampered `tx_hex`, outputs that differ from their own transaction, a rebuilt transaction that does not hash, paging, the rate-limit headers and Retry-After, the pool order, fall-through on pause, failure and unsupported calls, backoff, broadcast rules, cross-check pairing and disagreement, the BlockCypher refusal case, testnet, the status snapshot, and the 0.3 pool unchanged).
- Sizes: `dist/index.mjs` 108,273 bytes minified, 33,135 gzipped (0.3.0: 78,001 / 25,843); `dist/public.mjs` 63,094 / 18,781 (0.3.0: 32,916 / 11,395).
- Two existing tests changed on purpose: `dist.test.ts` expects 0.4.0 and the new classes in `./public`; `esplora.test.ts` "no hardcoded third-party URL" also allows exactly the SoChain and Dogechain API roots, only in `sochain.ts` and `dogechain.ts`.

## 0.3.0

New, backward compatible (one new error code, one new optional field, one new subpath).

- **Free public services** (`@dogejs/backends/public`, also in the main entry), built and tested from responses captured from the real services on 2026-11-28:
  - `BlockCypherBackend` (Dogecoin mainnet, keyless, CORS): network (chain name "DOGE.main"), tip, `getAddressBalance` / `getAddressBalances` (batched three per call), unspent outputs with scripts (paged with `before`), history (`/addrs/:a/full`, 50 per request), transactions with raw hex, broadcast (`POST /txs/push`, the answer must name the txid computed before sending). No `getUtxo`. `getFeeEstimates` sends nothing and returns Dogecoin Core's recommended rate (`RECOMMENDED_MIN_TX_FEE`, src/policy/policy.h:23) with `source: 'default'`.
  - `BlockchairBackend`: tip (`/stats`) and raw transactions (`/raw/transaction/:hash`), nothing else.
  - `PublicServiceBackend`: BlockCypher for everything, Blockchair to cross-check the tip (same height, other hash, or more than 3 blocks apart: `BAD_RESPONSE` with `disagreement`) and for `crossFetchRawTransaction` (independent copy of a previous transaction; a well-confirmed transaction Blockchair does not know is a disagreement). `independentlySeen(txid)`, `budget()`, `lastCrossCheck`.
  - Every answer is checked against what was asked and what this package derives: the address (Base58Check, mainnet version, chainparams.cpp:167-168), every unspent output's script, the sum of unspent outputs against the balance, raw hex against the txid, outputs and outpoints from the hex (the JSON must agree), input owners from signature scripts (new self-contained RIPEMD-160 and Base58, cross-checked with `@dogejs/core` in the tests), exact big integers, complete pages.
- **`RequestBudget`**: sliding windows (BlockCypher: 3/s, 100/h, 1000/day; Blockchair: 2/s, 30/min, 1440/day), an injectable synchronous `BudgetStore` (share one per site), `status()`, `remaining(label)`, `whenFits(n)`, `canAfford(n)`, waits for the per-second window, `RATE_LIMITED` with `retryAt` otherwise, 5-minute pause after HTTP 429 (doubling, at most an hour). A sliding window was chosen over a refilling token bucket because a bucket of 100 per hour lets up to 200 through in some hour-long span.
- Shared and cached reads (20 s; tip 60 s, also learned from confirmation counts), raw hex reused, an unchanged address reuses its unspent list.
- New error code `RATE_LIMITED` and `BackendError.retryAt`. `FallbackBackend` passes `retryAt` on.
- `FeeEstimates.source?: 'server' | 'default'`.
- Tests: 479 -> 534 (55 new in `test/public.test.ts`: the captured fixtures, adversarial answers (wrong address, wrong script, values that do not match the hex, a hex that does not hash, owner mismatch, wrong fee, huge integers, malformed JSON, duplicate keys, HTML error page, 404, 429, timeout, empty and endless pages, a short history, a foreign transaction in a history), the budget (limits, persistence, second tab, clock set back, 429 pause), caching, batching, the cross-checks, and an end-to-end round with `test/fake-public.mjs`).
- Two existing tests changed on purpose: `dist.test.ts` expects 0.3.0 and the `./public` export; `esplora.test.ts` "no hardcoded third-party URL" now allows exactly the two named service URLs, and only in `blockcypher.ts` and `blockchair.ts`.
- Sizes: `dist/index.mjs` 78,001 bytes minified, 25,843 gzipped (0.2.1: 45,326 / 15,267); `dist/public.mjs` 32,916 / 11,395; the lite consumer is unchanged (18,441 / 6,994).

## 0.2.1

Documentation and tooling only. No behaviour or error codes changed.

- TSDoc for every export; README export list generated and checked; README examples executed (`npm run docs:check`).
- Removed stale version remarks from comments; `exactOptionalPropertyTypes` enabled; two unchecked casts removed.

## 0.2.0

New, all backward compatible except where marked.

- **Network detection.** `getNetwork()` on `EsploraBackend` (`GET /block-height/0`), `CoreRpcBackend` (`getblockhash 0`, cross-checked with `getblockchaininfo.chain`) and `FallbackBackend`. Returns `'mainnet' | 'testnet' | 'regtest' | 'unknown'`. The genesis hashes are embedded (`GENESIS_HASHES`), copied from Dogecoin Core `src/chainparams.cpp` lines 160, 320 and 450. `assertNetwork(backend, expected)` throws `BackendError` with the new code `WRONG_NETWORK` (fields `expectedNetwork`, `actualNetwork`).
- **FallbackBackend refuses to mix networks.** Every member is checked before it serves a request (cached). Different networks fail with `WRONG_NETWORK` naming who reported what. New options `verifyNetwork` (default true) and `expectedNetwork`.
- **Transaction inputs.** `Transaction.inputs`: `{ txid, vout, coinbase, sequence?, prevout?: { valueKoinu, address?, scriptPubKeyHex? } }`. Esplora fills `prevout` when the server has it. Core gives outpoints only. Everything is validated (including: coinbase flag must match the null outpoint, `fee` must equal inputs minus outputs when every input has a `prevout`). `inputs` is optional in the type. New option `requireInputs` (Esplora and Core) turns a missing `vin` into `BAD_RESPONSE`. Old fields are unchanged.
- **`getUtxo(txid, vout)`** on Esplora (`/tx/:txid` + `/tx/:txid/outspend/:vout`), Core (`gettxout`, then `getrawtransaction` to tell spent from never existed) and Fallback (optional agreement). Returns `unspent`, `spent` or `unknown` with a reason.
- **History agreement.** Add `'getAddressTransactions'` to `agreement.critical` so one server cannot hide or alter a transaction. Opt-in because it costs about `quorum` times the requests. Disagreement errors have `disagreement` (answer groups) and a message naming which backend lacks or differs on which txid. The `getTransaction` agreement key now also covers inputs. `getUtxo` is in the default `critical` list.
- **Watchers.** New `poll` event after every successful poll (`{ at, durationMs }`). New `watchTransaction` / `TransactionWatcher` for payments the user sent (`seen`, `confirmation`, `confirmed`, `reorged`, `poll`, `error`; handles reorgs and disappearance). `watchAddress` now accepts any `AddressWatchSource` (a `ChainBackend` or the lite client).
- **Behaviour change: `maxBackoffSeconds`.** It no longer has to be `>= pollSeconds`. The default is `max(300, pollSeconds)` (0.1.0 threw a RangeError when `pollSeconds` was above 300). An explicit smaller value is raised to `pollSeconds` instead of throwing, and a retry is never sooner than `pollSeconds`. Zero, negative and non-finite values still throw.
- **Lite entry** `@dogejs/backends/lite`: `EsploraLiteBackend` (tip height, address transactions, single transactions, network), `watchAddress`, `assertNetwork`. `EsploraBackend` now extends it, so both share one set of parsers.
- **Subpath exports with types:** `/esplora`, `/core-rpc`, `/fallback`, `/watch`, `/lite`. The main entry is still one self-contained file. `instanceof BackendError` works across all entries.
- `ChainBackend.getNetwork?` and `getUtxo?`, and `capabilities.getNetwork?` / `getUtxo?`, are optional so 0.1-era backends still compile.
- Tests: 257 -> 479 (472 run without a build, 7 more check `dist/`). Two existing assertions were changed on purpose: the Core `getTransaction` shape now expects `inputs`, and the option-validation list no longer expects `{ pollSeconds: 10, maxBackoffSeconds: 5 }` to throw.

### Bundle sizes (esbuild, minified, minimal consumer: `new Client(...)` + `watchAddress(...)`, `npm run size`)

| Consumer | minified | gzip -9 |
| --- | --- | --- |
| 0.1.0 `EsploraBackend` + `watchAddress` | 20,079 | 7,871 |
| 0.2.0 `EsploraBackend` + `watchAddress` (main entry) | 23,925 | 9,254 |
| 0.2.0 `EsploraLiteBackend` + `watchAddress` (`/lite`) | 18,410 | 6,981 |

Lite is 23.1% smaller minified and 24.6% smaller gzipped than the 0.2.0 full client, and 8% / 11% smaller than the 0.1.0 full client. Standalone `dist/index.mjs`: 45,326 bytes minified, 15,267 gzipped (0.1.0: 30,998 / 11,067).

## 0.1.0

First release: `EsploraBackend`, `CoreRpcBackend`, `FallbackBackend` (fail-over and quorum), `watchAddress`.
