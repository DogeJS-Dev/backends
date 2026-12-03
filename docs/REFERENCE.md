# @dogejs/backends

> The full reference. The short overview, screenshots and status are in the [README](../README.md).

Chain-data clients for Dogecoin, for browsers and Node 20+. TypeScript, ESM, named exports only,
side-effect free, **zero runtime dependencies** (global `fetch`, `bigint`, `AbortController`).

- `EsploraBackend`: an Esplora-compatible REST API such as [electrs-doge](https://github.com/QEDProtocol/electrs-doge)
- `CoreRpcBackend`: Dogecoin Core JSON-RPC (your own node)
- `FallbackBackend`: fail-over across several backends, with optional "N backends must agree" checks (balances, transactions, UTXOs and address history) and a network check
- `getNetwork()` / `assertNetwork()`: find out whether an endpoint is mainnet, testnet or regtest before you trust it
- `watchAddress`: payment detection events (`detected`, `confirmation`, `confirmed`, `reorged`, `poll`, `error`)
- `watchTransaction`: follow one transaction you sent until it has enough confirmations
- `@dogejs/backends/lite`: the small entry for web components (tip height, address history, the watcher)
- `@dogejs/backends/public` (0.3.0): keyless clients for two free public services a web page can call directly,
  `BlockCypherBackend` (Dogecoin mainnet) and `BlockchairBackend`, combined in `PublicServiceBackend`, with a
  client-side `RequestBudget` that keeps you inside their free limits. See "Free public services" below.

> Status: 0.3.0. The Esplora and Core clients were written from the electrs-doge and Dogecoin Core sources and
> tested against a mocked `fetch`; they have **not** been run against a real server. The public-service clients
> are built and tested from responses captured from the real BlockCypher and Blockchair APIs on 2026-11-28 (read
> endpoints only; a real broadcast was never made).

## Install

Not published to npm yet. Until it is, build it from this repository:

```sh
npm install
npm run build
```

When it is published: `npm install @dogejs/backends`.

## Quick example

```js
import { createServer } from 'node:http';
import { EsploraBackend } from '@dogejs/backends';

// A stand-in indexer so the example runs offline. In real use, pass the URL of your own electrs-doge.
const server = createServer((req, res) => {
  res.end(req.url === '/blocks/tip/height' ? '5123456' : '[]');
}).listen(0);
await new Promise((r) => server.once('listening', r));

const backend = new EsploraBackend({ baseUrl: `http://127.0.0.1:${server.address().port}` });
console.log(await backend.getTipHeight()); // 5123456
server.close();
```

## API overview

`EsploraBackend`, `CoreRpcBackend` and `FallbackBackend` share one interface (tip height, address UTXOs and history, transactions, broadcast, fee
estimates, network detection). `watchAddress` and `watchTransaction` build on it. `BackendError` carries a `code`. The sections below are the reference.

### Every export

<!-- api:start (generated from the TSDoc comments by tools/docs-check.mjs; run `npm run docs:api` to refresh) -->

**Functions** (5)

- `assertNetwork`: Throws a `BackendError` with code `WRONG_NETWORK` unless the backend reports `expected`.
- `isBackendError`: True if `e` is a BackendError.
- `networkFromGenesisHash`: Maps a genesis block hash (any case) to a network name.
- `watchAddress`: Starts watching an address.
- `watchTransaction`: Starts watching one transaction.

**Classes** (15)

- `AddressWatcher`: Polls `backend.getAddressTransactions` and emits events.
- `BackendError`: Error thrown by every backend.
- `BlockchairBackend`: A second, independent free service with only two uses here: the chain tip (to cross-check BlockCypher's) and raw transactions (hash-checked, so a copy that comes from an indexer other than the one that listed your coins).
- `BlockCypherBackend`: ChainBackend for the free BlockCypher Dogecoin API (mainnet only; BlockCypher has no Dogecoin test network).
- `CoreRpcBackend`: ChainBackend over Dogecoin Core's JSON-RPC.
- `DogechainBackend`: A read-only free service: chain tip, address balance, address history and transaction status.
- `EsploraBackend`: ChainBackend for an Esplora-compatible REST API (electrs-doge).
- `EsploraLiteBackend`: The small Esplora client: only tip height, address history, single transactions and the network check.
- `FallbackBackend`: Wraps several backends.
- `PublicServiceBackend`: The free public services as one ChainBackend, with automatic fall-back:
- `RawNumber`: A JSON number kept as its exact source text.
- `RequestBudget`: Counts this device's requests to a free public service so it never goes over the published allowance.
- `SoChainBackend`: ChainBackend for SoChain's free keyless API, main or test network.
- `TransactionWatcher`: Follows one transaction you sent until it has enough confirmations.
- `WatchEvent`: The event object a watcher emits (a DOM `Event`); the payload is in `detail`.

**Constants** (10)

- `BLOCKCHAIR_DOGECOIN_URL`: The public Blockchair Dogecoin (mainnet) API.
- `BLOCKCHAIR_FREE_LIMITS`: Blockchair's documented keyless allowance (about 30 per minute and 1,440 per day per IP; not verified by DogeJS).
- `BLOCKCYPHER_FREE_LIMITS`: BlockCypher's published free allowance (pricing page, per IP): 3 per second, 100 per hour, 1000 per day.
- `BLOCKCYPHER_MAINNET_URL`: The public BlockCypher Dogecoin mainnet API.
- `DOGECHAIN_FREE_LIMITS`: Dogechain.com's published keyless allowance (its OpenAPI description): 120 a minute per client address, bursts of 30.
- `DOGECHAIN_URL`: The Dogechain.com v3 API root.
- `GENESIS_HASHES`: Genesis block hash of each network, in the order `getblockhash 0` and Esplora's `/block-height/0` print it.
- `RECOMMENDED_FEE_KOINU_PER_KB`: Dogecoin Core's recommended fee rate: RECOMMENDED_MIN_TX_FEE = COIN / 100 per 1000 bytes (src/policy/policy.h:23).
- `SOCHAIN_FREE_LIMITS`: SoChain's keyless allowance (sochain.com/docs/limits, checked 2026-12-03): 2,500 lookups a day per IP, resetting at 00:00 UTC; more at once than it serves in parallel answers 429 with `Retry-After: 1`.
- `SOCHAIN_URL`: The SoChain v3 API root.

**Types** (63)

- `AddressBalance`: Balance of one address as BlockCypher reports it (koinu; exact for any size).
- `AddressTransactionsOptions`: Options for `getAddressTransactions`: how many transactions to return.
- `AddressWatchSource`: What the address watcher needs from a backend.
- `AgreementMethod`: Reads that can be cross-checked between backends.
- `AgreementOptions`: Makes a FallbackBackend ask several backends and compare answers: how many must agree and which reads need it.
- `BackendCapabilities`: Which ChainBackend methods a backend can serve.
- `BackendErrorCode`: Machine-readable reason codes for BackendError.
- `BackendErrorDetails`: Extra facts a BackendError can carry: HTTP status, JSON-RPC code, the errors of each backend tried and how backends disagreed.
- `BackendMethod`: Name of a data method a backend may serve (a key of BackendCapabilities).
- `BlockCypherOptions`: Settings of a BlockCypherBackend.
- `BudgetStatus`: Snapshot of a budget: every window, a 429 pause if any, and when the next request may go.
- `BudgetStore`: Where a RequestBudget keeps its counts between page loads (and between tabs of the same site, which share one IP address and so one allowance).
- `BudgetWindow`: One limit: at most `max` requests in any `ms` long window.
- `BudgetWindowStatus`: Remaining requests in one window, and when the next slot in it frees up.
- `ChainBackend`: What every chain data client offers: tip height, address UTXOs and transactions, one transaction, broadcast and fee estimates.
- `ChainTip`: A chain tip: height and block hash.
- `ConfirmationDetail`: Payload of the address watcher's `confirmation` event: the payment and its current confirmation count (amount in koinu).
- `ConfirmedDetail`: Payload of the address watcher's `confirmed` event: the payments that satisfied the requirement and their total in koinu.
- `CoreRpcOptions`: Settings of a CoreRpcBackend.
- `CrossCheck`: Last comparison of two services' chain tips.
- `CrossCheckTip`: One chain tip in a cross-check, and who said it.
- `DetectedDetail`: Payload of the address watcher's `detected` event: a new payment (amount in koinu) and the running total.
- `DisagreementGroup`: Which backends gave which answer when a FallbackBackend could not reach agreement.
- `DogechainOptions`: Settings of a DogechainBackend.
- `DogeNetwork`: The Dogecoin networks this package can tell apart.
- `ErrorDetail`: Payload of a watcher's `error` event: the error, how many polls in a row failed and the delay before the next try.
- `EsploraOptions`: Settings of an {@link EsploraBackend } or EsploraLiteBackend.
- `FallbackOptions`: Settings of a FallbackBackend: optional agreement between backends and network checking.
- `FeeEstimateOptions`: Options for `getFeeEstimates`: the confirmation targets to ask for.
- `FeeEstimates`: Fee estimates by confirmation target in blocks, as koinu per 1000 bytes (bigint).
- `JsonValue`: A parsed JSON value.
- `NetworkReporter`: Anything that can report its network (every ChainBackend in this package that implements `getNetwork`).
- `PollDetail`: Detail of the `poll` event, emitted after EVERY successful poll (also when nothing changed).
- `PublicPoolStatus`: Snapshot of the free services: each one's state, who answered last, and whether sending is possible.
- `PublicServiceClientOptions`: Settings shared by the free public-service clients ({@link BlockCypherBackend }, {@link BlockchairBackend }).
- `PublicServiceId`: The free services a PublicServiceBackend can use.
- `PublicServiceOptions`: Settings of a PublicServiceBackend.
- `PublicServiceStatus`: What a page can show about one free service.
- `ReorgedDetail`: Payload of the address watcher's `reorged` event: a payment that was lost or moved, why, and its confirmations before and after.
- `ReorgReason`: Why a watcher reports a reorg: the transaction `disappeared`, went back to `unconfirmed`, or its block changed (`block-changed`).
- `RequestBudgetOptions`: Settings of a RequestBudget.
- `RequestOptions`: Chain data types shared by all backends.
- `ServiceLimit`: What SoChain's own rate-limit headers said last (they count every DogeJS page on this IP address).
- `SoChainBalance`: Balance of one address as SoChain reports it (koinu).
- `SoChainOptions`: Settings of a SoChainBackend.
- `Transaction`: A transaction as a backend reports it: txid, inputs, outputs (amounts in koinu), status and, when known, the fee.
- `TransactionWatchSource`: What the transaction watcher needs.
- `TxConfirmationDetail`: Payload of the transaction watcher's `confirmation` event.
- `TxConfirmedDetail`: Payload of the transaction watcher's `confirmed` event, with the block when the backend reports it.
- `TxInput`: A transaction input as a backend reports it: the outpoint spent, whether it is a coinbase, and the previous output when the server supplies it.
- `TxOutput`: A transaction output as a backend reports it: index, value in koinu, address (when it is a single standard address) and script.
- `TxPrevout`: The output a transaction input spends, when the backend says what it was.
- `TxReorgedDetail`: Payload of the transaction watcher's `reorged` event.
- `TxSeenDetail`: Payload of the transaction watcher's `seen` event: the transaction as the backend reports it.
- `TxStatus`: Confirmation status of a transaction: whether it is confirmed and, if so, the block height, hash and time.
- `TxWatchEventMap`: The events of a transaction watcher and their payloads: seen, confirmation, confirmed, reorged, poll, error.
- `TxWatchOptions`: Options for watching one transaction: its txid, the confirmations that count as done, and polling settings.
- `TxWatchState`: Snapshot of a transaction watcher: whether the transaction was seen and confirmed, and its confirmation count.
- `Utxo`: An unspent output: outpoint, value in koinu and the status of the transaction that created it.
- `UtxoLookup`: Result of ChainBackend.getUtxo.
- `WatchEventMap`: The events of an address watcher and their payloads: detected, confirmation, confirmed, reorged, poll, error.
- `WatchOptions`: Client-side payment detection.
- `WatchState`: Snapshot of an address watcher: the tracked payments (koinu), their total and whether the requirement is met.

<!-- api:end -->

## The "bring your own endpoint" rule

DogeJS runs no servers and ships no default endpoint for the generic clients. `EsploraBackend`,
`CoreRpcBackend`, `FallbackBackend` and the watchers have no URL in their source: you must pass the base URL of
an indexer or node that you run, or a public explorer that you have decided to trust. Constructors throw if the
URL is missing. The only URLs in the package are those of the two named public-service clients (0.3.0), which
can only talk to their own service (a test enforces this).

```ts
import { EsploraBackend } from '@dogejs/backends';

const backend = new EsploraBackend({ baseUrl: 'https://your-electrs-doge.example.com' });
```

## Trust model (read this)

Every backend is a remote party reporting facts about the chain. This package validates **shape**
(types, hex, lengths, non-negative integers, txid and hash consistency) but it cannot validate **truth**:

- A server can hide a payment, invent one, report the wrong number of confirmations, or serve stale data.
  Nothing here verifies proof of work or Merkle proofs (SPV is out of scope; see @dogejs/node for header verification).
- What *is* checked locally: raw transactions are hashed (double SHA-256) and must match the txid you asked
  for; a broadcast must return the txid of the transaction you sent; `getTransaction` must return the txid
  you asked for. A server cannot lie about those.
- `FallbackBackend` with `agreement.quorum` protects against **one** lying or stale server. It does not
  protect against colluding servers or servers that share an upstream (for example two explorers that
  both run the same indexer on the same node). Pick independent operators, ideally including your own node.
- Your own node is the strongest option. A page that talks to a public explorer inherits that explorer's honesty.
- Client-side detection (`watchAddress`) is a convenience for showing status in a page. It must not be the only
  check before releasing goods of real value: the visitor controls the browser, and the data comes from a
  server you may not control. Verify on your own server against your own node before fulfilling an order.

Added in 0.2.0, and what each one does NOT prove:

- **Network detection** reads the genesis block hash from the server. It tells you which chain the server
  *says* it follows. A hostile server can lie about that too, so it protects you from a typo in a URL (a mainnet
  indexer in a testnet configuration), not from an attacker. Use your own node when that matters.
- **Transaction inputs** (`tx.inputs`, including `prevout` values) are the server's claim. They save you from
  downloading every raw transaction, but they do not replace verifying the previous transaction before you sign:
  fetch its raw hex (hash-verified here) and check the output yourself. The package does check that the server's
  own numbers add up: when every input has a `prevout`, `fee` must equal inputs minus outputs.
- **`getUtxo`** says "unspent" only when the server says the output exists and is not spent. It says `unknown`
  rather than guess (see below). It cannot prove an output is *still* unspent a moment later.
- **History agreement** (opt-in) stops ONE server from hiding or altering a transaction. It does not help when
  the servers share an upstream or collude.

## Free public services (0.4.0: a pool with automatic fall-back)

Four free services answer a web page directly, without a key (CORS `*`): verified from a browser on
2026-11-28 (BlockCypher, Blockchair) and 2026-12-03 (SoChain, Dogechain.com). DogeJS does not run them and
cannot promise they keep working.

| Service | Used for | Free limits (per IP) |
| --- | --- | --- |
| SoChain `https://sochain.com/api/v3` (network codes `DOGE` and `DOGETEST`) | tip, balances, unspent outputs (each with its whole previous transaction), history, transactions; mainnet and testnet. No broadcast | 2,500 a day, reset at 00:00 UTC; its `X-RateLimit-*` and `Retry-After` headers are readable and are used |
| Dogechain.com `https://dogechain.com/api/v3` (mainnet) | tip, balances, history, transaction status. No unspent outputs, scripts, raw transactions or broadcast | 120 a minute, bursts of 30; 429 with a readable `Retry-After` |
| BlockCypher `https://api.blockcypher.com/v1/doge/main` (mainnet only) | everything, and the only one that can **send** | 3 per second, 100 per hour, 1000 per day (published). Its over-limit answers carry no CORS headers: a page sees a network failure |
| Blockchair `https://api.blockchair.com/dogecoin` | the chain tip (cross-check) and independent raw transactions | about 30 per minute and 1,440 per day (their documentation); refusals (402, 429, 430 "temporarily blacklisted") pause it for 15 minutes |

<!-- docs:skip contacts the real services -->
```ts
import { PublicServiceBackend, assertNetwork } from '@dogejs/backends/public';

const store = (k: string) => ({ get: () => localStorage.getItem(k), set: (v: string) => localStorage.setItem(k, v) });
const free = new PublicServiceBackend({
  sochain: { budgetStore: store('so') },        // opt-in (0.4.0): without it this is the 0.3 pool
  dogechain: { budgetStore: store('dc') },      // opt-in
  blockcypher: { budgetStore: store('bc') },
  blockchair: { budgetStore: store('bch') },
});
await assertNetwork(free, 'mainnet');             // the tip compared between two services
await free.getAddressUtxos(address);              // SoChain, else BlockCypher; every script and previous transaction checked
await free.getAddressTransactions(address);       // SoChain, else Dogechain, else BlockCypher
await free.broadcastTransaction(signedHex);       // BlockCypher; paused or not answering: RATE_LIMITED, nothing sent
free.status();                                    // { services: [{ name: 'SoChain', state: 'ok', remaining: 2480, limit: 2500, per: 'day' }, ...], sending: { available: true } }

const practice = new PublicServiceBackend({ network: 'testnet' }); // SoChain DOGETEST only; sending: UNSUPPORTED
```

How the pool decides:

- **Reads** go to the first service in a preference order that is configured, offers the call, and is neither
  paused (over its allowance) nor down: unspent outputs and raw data SoChain, then BlockCypher (raw data: Blockchair
  in between); balances, history and transaction status SoChain, then Dogechain, then BlockCypher. One definite
  answer, "not found" included, is the answer: nothing is asked twice. A failure moves on to the next service and
  the failing one is skipped for 60 s, doubling up to 15 minutes; when every one has failed, the one due first is
  tried again. Bad input (a `TypeError`) and a disagreement are never retried elsewhere.
- **Sending** goes through BlockCypher only. When it is paused, or not answering from this connection, the call
  fails with `RATE_LIMITED`, `retryAt` and `service: 'BlockCypher'` ("Sending is paused until 10:00. Your payment was
  not sent."). The txid BlockCypher returns must equal the txid of the bytes sent. On testnet: `UNSUPPORTED`.
- **BlockCypher's unreadable refusals**: a network failure from BlockCypher while this device's count says requests
  remain is reported as `RATE_LIMITED` ("BlockCypher is not answering from this connection (its hourly limit may be
  used up by other pages)") and pauses it, instead of as a connection or CORS problem.
- **Tip cross-check**: every 2 minutes in use (10 when BlockCypher has to be the second service), the first service's
  tip is compared with a second one, another operator first (SoChain and Dogechain are both Block.io): Blockchair,
  then the other Block.io service, then BlockCypher. The same height with another hash, or heights more than 3
  apart, is `BAD_RESPONSE` with `disagreement` (the usual "servers disagree"). With only one service reachable,
  `lastCrossCheck.agree` is `undefined`.
- **`status()`**: for each service `{ id, name, state: 'ok' | 'paused' | 'down' | 'unused', retryAt?, remaining?,
  limit?, per?, roles }`, plus `lastRead`, `lastTip`, `sending: { available, retryAt? }` and the last cross-check:
  enough for one calm status line. Errors that no service could answer carry `service: 'all'`.
- **Compatibility**: SoChain and Dogechain are used only when passed (`sochain: true` or options, `dogechain: true`
  or options), so 0.3 callers keep contacting only the hosts their pages allow. Without them the pool behaves as in
  0.3, except that BlockCypher's network failures now read as the pause above.

- **`SoChainBackend`** (`network: 'mainnet' | 'testnet'`): `getTip` (`/network_info`), `getBalance`, `getAddressBalance`
  (`/address_summary`: confirmed totals only), `getAddressUtxos` (`/unspent_outputs`, ten a page, every page; each
  output's `tx_hex` must hash to its txid and contain that output, and is kept so `getRawTransaction` for it costs no
  request; with nothing pending the outputs must add up to the balance), `getAddressTransactions` (`/transactions`
  for the ids, then `/transaction` once per transaction not yet seen), `getTransaction`/`getRawTransaction`
  (`/transaction`: the JSON is serialized back to bytes here, which must hash to the txid). No broadcast, no fee
  estimate (`UNSUPPORTED`). `serverLimit` holds the service's own `X-RateLimit-*` count; a remaining count of 0
  pauses it until the reset.
- **`DogechainBackend`** (mainnet): `getTip` (`/network`), `getAddressBalance` and `getAddressTransactions`
  (`/address/{a}?page=N`, then `/tx/{txid}` per new transaction), `getTransaction`, `getFeeEstimates` (`/fees`,
  its suggested rate for about 3 blocks). It sends no scripts or raw bytes: outputs carry its claimed address and
  value without `scriptPubKeyHex`, inputs their outpoint and claimed `prevout`. Use it for status and listings;
  check anything you spend against raw transactions from elsewhere.
- **`BlockCypherBackend`** implements `ChainBackend` (capabilities: everything but `getUtxo`). Shapes used, as
  captured: `GET /`, `GET /addrs/:a/balance`, `GET /addrs/:a?unspentOnly=true&includeScript=true` (paged with
  `before`), `GET /txs/:hash?includeHex=true`, `POST /txs/push`. Documented by BlockCypher but **not exercised live**:
  `GET /addrs/:a/full?includeHex=true` (the history; its transactions have the captured `/txs` shape), the 201 answer
  of a successful push, and batched balances (`/addrs/a;b;c/balance`).
- **`BlockchairBackend`** offers `getTip`/`getTipHeight` (`GET /stats`) and `getRawTransaction`
  (`GET /raw/transaction/:hash`). Everything else is `UNSUPPORTED` (its address dashboard timed out when tried).
- **`PublicServiceBackend`**: BlockCypher for everything; Blockchair to cross-check the tip (same height with a
  different hash, or more than 3 blocks apart, is `BAD_RESPONSE` with `disagreement`: the usual "servers disagree")
  and for `crossFetchRawTransaction` (a coin you are about to spend). A transaction BlockCypher reports with 3 or more
  confirmations that Blockchair does not know is also a disagreement.
- **`RequestBudget`** counts requests on this device in sliding windows (stricter than a refilling token bucket,
  which can let 200 through in some hour). A request first takes a slot: when only the per-second window is full it
  waits (up to 2 s); when the hour or day is used up it fails with `RATE_LIMITED` and `retryAt` (unix ms) and sends
  nothing. HTTP 429 pauses it for 5 minutes (doubling, at most an hour). Pass a `budgetStore` (sync `get`/`set`,
  for example over `localStorage`) so a reload or a second tab of the same site does not start from zero: the limits
  are per IP, so every page of a site should share one store. The services' rate headers are not readable from a
  page, so the count is ours, not theirs.
- **Saving requests**: identical reads in flight are shared and answers are kept 20 s (`cacheMs`); the tip is kept
  60 s and also learned from confirmation counts in other answers; raw hex already received is reused; an address's
  unspent list is reused while its newest history page is unchanged; balances are batched three per call (each still
  counts once). `getFeeEstimates` sends nothing: neither service gives a Dogecoin estimate, so it returns Dogecoin
  Core's recommended rate (0.01 DOGE per 1000 bytes, `RECOMMENDED_MIN_TX_FEE`, src/policy/policy.h:23) marked
  `source: 'default'`.

### What you are trusting

What is checked here, so a lying or broken service cannot get it past you (BlockCypher; SoChain the same way,
from its `tx_hex` and from transactions rebuilt from its JSON):

- the address is checked (Base58Check, mainnet version byte from chainparams.cpp:167-168) before any request, and
  every answer must name exactly the address asked for;
- every unspent output's script must equal the script this package derives for that address (tested against
  `@dogejs/core`), and with nothing pending the outputs must add up to the reported balance;
- every transaction comes with its raw hex, which must hash to the txid; its outputs (values, scripts, addresses)
  and input outpoints are read from the hex, and the JSON must agree with it; an input's owner is derived from its
  signature script (public key or redeem script hash), never taken from the answer when it can be derived;
- amounts are exact (`BigInt` from the JSON text): totals above 2^53 are fine, a single output above `MAX_MONEY` is
  refused; malformed JSON, duplicate keys, partial pages and a history shorter than the reported count are refused;
- a broadcast's answer must name the txid computed from the hex before sending.

What you still trust BlockCypher for (and Blockchair only as a second opinion):

- that a listed unspent output is still unspent, that a payment was not hidden, and the previous output values of
  inputs (needed for fees and "sent" amounts: the wallet checks them against the previous transaction before signing);
- **confirmations**: neither service sends block headers or proofs, so nothing here can verify proof of work.
  A transaction that hashes correctly but was never mined can be reported as confirmed. Blockchair knowing the same
  transaction is evidence, not proof;
- the network: BlockCypher's answer names its chain ("DOGE.main"); no genesis-hash route was available in the
  verified shapes. The tip comparison with Blockchair catches a different chain at the same height;
- privacy: every service asked sees your IP address and every address you look up.
- Dogechain's outputs and inputs (it sends no scripts or bytes); SoChain's and Dogechain's balance totals.

## Import paths and bundle size


`dist/index.mjs` is also one self-contained minified ESM file (about 11 KB gzipped) for CDN use.

### Import paths

| Import | Contains |
| --- | --- |
| `@dogejs/backends` | everything (one self-contained file, also usable from a CDN) |
| `@dogejs/backends/esplora` | `EsploraBackend`, `EsploraLiteBackend`, `assertNetwork` |
| `@dogejs/backends/core-rpc` | `CoreRpcBackend`, `RawNumber` |
| `@dogejs/backends/fallback` | `FallbackBackend` |
| `@dogejs/backends/watch` | `watchAddress`, `watchTransaction`, the watcher classes |
| `@dogejs/backends/lite` | `EsploraLiteBackend`, `watchAddress`, `assertNetwork`, `BackendError` |

Every entry has types (`import type` works the same way) and also exports `BackendError`. The subpath entries share
code through chunks, so importing several of them does not duplicate the client code. `instanceof BackendError`
works across all entries, including the main file.

## Network detection

<!-- docs:fake-server -->
```ts
import { EsploraBackend, assertNetwork } from '@dogejs/backends';

const backend = new EsploraBackend({ baseUrl: 'https://your-electrs-doge.example.com' });

await backend.getNetwork();               // 'mainnet' | 'testnet' | 'regtest' | 'unknown'
await assertNetwork(backend, 'testnet');  // throws BackendError WRONG_NETWORK when it is anything else
```

- Esplora: the hash at height 0 from `GET /block-height/0` (electrs-doge `src/rest.rs:623`).
- Core: `getblockhash 0`, and `getblockchaininfo.chain` as a cross-check. A node whose `chain` name contradicts
  its genesis hash fails with `BAD_RESPONSE`.
- The three genesis hashes are embedded (`GENESIS_HASHES`), copied from Dogecoin Core `src/chainparams.cpp`
  (lines 160, 320 and 450: mainnet `1a91e3da...`, testnet `bb0a7826...`, regtest `3d2160a3...`). Anything else is
  `'unknown'` (a private chain, or a server that lies), and `assertNetwork` refuses it.
- A backend that cannot report its network fails `assertNetwork` with `UNSUPPORTED`. It never passes silently.
- Cost: one small request (Core: two calls). Call it once at start-up, not on every poll.
- `WRONG_NETWORK` errors carry `expectedNetwork` and `actualNetwork`.

`FallbackBackend` checks the network of every member before it uses it, and refuses to mix them (see below).

## EsploraBackend

<!-- docs:fake-server -->
```ts
import { EsploraBackend, BackendError } from '@dogejs/backends';

const b = new EsploraBackend({
  baseUrl: 'https://your-electrs-doge.example.com', // required, no default
  timeoutMs: 15_000,                                // default 15000, covers headers and body
  headers: { 'x-api-key': '...' },                  // optional
});

await b.getTipHeight();                              // 5123456
await b.getAddressUtxos(address);                    // [{ txid, vout, valueKoinu: 250000000n, status }]
await b.getAddressTransactions(address, { limit: 100 }); // mempool first, then newest-first; follows pagination
await b.getTransaction(txid);                        // Transaction | null
await b.getRawTransaction(txid);                     // hex, verified against the txid, or null
await b.broadcastTransaction(signedHex);             // txid (verified); throws BackendError REJECTED
await b.getFeeEstimates();                           // { koinuPerKb: { 1: 1000000n, 6: 1000000n, ... } }
await b.getNetwork();                                // 'mainnet' | 'testnet' | 'regtest' | 'unknown'
await b.getUtxo(txid, 0);                            // { state: 'unspent' | 'spent' | 'unknown', ... }
```

Endpoints used (from electrs-doge `src/rest.rs`): `GET /blocks/tip/height`, `GET /address/:a/utxo`,
`GET /address/:a/txs` (up to 50 mempool plus the first 25 confirmed), `GET /address/:a/txs/chain/:last_seen_txid`
(next 25 confirmed), `GET /tx/:txid`, `GET /tx/:txid/hex`, `POST /tx`, `GET /fee-estimates`, and new in 0.2.0
`GET /block-height/0` and `GET /tx/:txid/outspend/:vout`.

### Transaction inputs

Every `Transaction` now has `inputs` (the old fields are unchanged):

<!-- docs:fake-server -->
<!-- docs:continue -->
```ts
const tx = await b.getTransaction(txid);
for (const input of tx?.inputs ?? []) {
  input.txid; input.vout;      // the output being spent (coinbase: 64 zeros and 4294967295)
  input.coinbase;              // boolean
  input.sequence;              // number, when the server sent it
  input.prevout;               // { valueKoinu, address?, scriptPubKeyHex? } when the server's index has it
}
```

- Esplora fills `prevout` (electrs-doge `TxInValue.prevout`, `src/rest.rs:178`) when it knows the previous
  transaction, so a wallet can work out what a transaction spent and paid in fees without downloading and
  decoding the raw transactions. Core's `getrawtransaction` never gives previous output values: `prevout` is
  absent there.
- Everything is validated like the rest: txids are 64 hex characters, `vout` and `sequence` are integers up to
  4294967295, values are exact `bigint` koinu up to `MAX_MONEY`, the coinbase flag must match the null outpoint,
  a coinbase input has no `prevout`, and `fee` must equal inputs minus outputs whenever every input has its previous
  output. A violation is `BAD_RESPONSE` for the whole transaction (or the whole history page).
- `inputs` is optional in the TypeScript type because 0.1-era custom `ChainBackend` implementations do not set it.
  The Esplora and Core backends set it whenever the server sent `vin`. A server that sends no `vin` at all leaves
  it `undefined`; pass `requireInputs: true` to make that an error instead.
- The `prevout` values are the server's word. See the trust model: verify before you sign.

### UTXO by outpoint

`getUtxo(txid, vout)` answers `{ state: 'unspent', utxo }`, `{ state: 'spent', spentBy? }` or
`{ state: 'unknown', reason }`.

- Esplora: reads the creating transaction (`/tx/:txid`), then `/tx/:txid/outspend/:vout`. The first request matters:
  electrs-doge answers `{"spent": false}` for an outpoint it has never seen (`lookup_spend` returns nothing,
  `src/rest.rs:947`), so that answer alone would look "unspent". An unknown transaction or a missing output index is
  `unknown`. OP_RETURN outputs are `unknown` (they can never be spent). `spentBy` says who spent it and whether that
  spend is confirmed; the outspend index includes the mempool.
- Core: `gettxout txid n true` (UTXO set including the mempool). Core returns `null` for both "spent" and "never
  existed", so after a `null` the transaction is looked up: known with that output means `spent`, unknown means
  `unknown`. Without `-txindex` a fully spent old transaction cannot be found, so the answer is `unknown` with the
  reason. `spentBy` is never available. Unspent coins carry the block height, worked out from `confirmations` and the
  `bestblock` header in the same reply.
- `FallbackBackend.getUtxo` supports agreement (on by default when a quorum is set).

Validation and limits:

- Heights, indexes and times must be non-negative integers within `Number.MAX_SAFE_INTEGER`.
- Amounts are converted from the **raw JSON text** with `BigInt`, never through a double. A single output above
  `Number.MAX_SAFE_INTEGER` koinu (about 90 million DOGE) is therefore exact, where a plain `JSON.parse` would round it.
  Values above Dogecoin Core's `MAX_MONEY` (10 billion DOGE), negatives, fractions, exponents and strings are rejected.
- Duplicate JSON keys, nesting deeper than 64, bodies over `maxResponseBytes` (8 MiB) and non-JSON bodies
  (HTML error pages, truncated JSON) are `BAD_RESPONSE`.
- `getFeeEstimates` converts electrs-doge's float (koinu per byte) to koinu per 1000 bytes, truncating; it is advisory.
- A broadcast error is HTTP 400 in electrs-doge for every kind of failure, and is reported as `REJECTED`.
- Pagination assumes electrs-doge's page size of 25 (`chainPageSize` option) and stops on a short or repeated page
  and after a bounded number of pages.

## CoreRpcBackend

<!-- docs:fake-server -->
```ts
import { CoreRpcBackend } from '@dogejs/backends';

const core = new CoreRpcBackend({
  url: 'http://127.0.0.1:22555/', // your own node; required
  username: process.env.RPC_USER,
  password: process.env.RPC_PASSWORD,
});

await core.getTipHeight();                 // getblockcount
await core.getTransaction(txid);           // getrawtransaction + getblockheader (needs -txindex for confirmed txs)
await core.broadcastTransaction(hex);      // sendrawtransaction
await core.getFeeEstimates({ targets: [2, 6, 24] }); // estimatesmartfee
await core.getNetwork();                   // getblockhash 0 + getblockchaininfo.chain
await core.getUtxo(txid, 0);               // gettxout (+ getrawtransaction to tell "spent" from "never existed")
await core.call<{ chain: string }>('getblockchaininfo'); // typed generic call (numbers become doubles)
await core.callExact('getbalance');        // numbers stay exact as RawNumber { text }
```

- **No address index.** Core can look up a transaction by txid but not by address, so `getAddressUtxos` and
  `getAddressTransactions` reject with `UNSUPPORTED` (and `capabilities` says so). Combine Core with an Esplora
  backend in a `FallbackBackend` if you need both.
- Without `-txindex=1`, Core only finds mempool transactions (and transactions with unspent outputs).
  Core's "not found" is then ambiguous, so `getTransaction`/`getRawTransaction` throw `UNSUPPORTED` rather than
  returning `null`. With txindex, an unknown txid returns `null`.
- **Amounts** are printed by Core as JSON numbers with 8 decimals. They are parsed from the raw response text and
  converted with string/BigInt arithmetic, so `0.1 + 0.2`-style values and totals above 2^53 koinu are exact.
- `call()` is generic and unvalidated: `T` is your assertion, and numbers are converted to doubles. Use `callExact`
  (or the typed methods) for money.
- **Browsers and credentials.** Core's RPC server does not implement CORS, so a page on another origin cannot call it
  without a reverse proxy that answers preflight requests. RPC credentials give control of your node (and wallet,
  if enabled): never put them in a public web page, never expose the RPC port to the internet, and prefer a
  restricted `rpcauth` user on a private network. This class never logs and never puts the URL, the Authorization
  header or the password in an error message. URLs containing `user:pass@` are rejected on purpose.

## FallbackBackend

<!-- docs:fake-server -->
```ts
import { FallbackBackend, EsploraBackend, CoreRpcBackend } from '@dogejs/backends';

// Plain fail-over: first backend that supports the method and answers wins.
const chain = new FallbackBackend([esploraA, esploraB, core]);

// Agreement: critical reads must match on 2 backends, else BackendError BAD_RESPONSE.
const careful = new FallbackBackend([esploraA, esploraB, core], {
  agreement: { quorum: 2, critical: ['getTransaction', 'getAddressUtxos', 'getUtxo', 'getTipHeight'], tipHeightTolerance: 1 },
});

// Also require agreement on address HISTORY (costs more, see below), and pin the network.
const strict = new FallbackBackend([esploraA, esploraB, esploraC], {
  agreement: { quorum: 2, critical: ['getAddressTransactions', 'getAddressUtxos', 'getTransaction', 'getUtxo'] },
  expectedNetwork: 'mainnet',
});
```

- Methods a backend does not support are skipped without a request; `capabilities` is the union.
- `getTransaction` agreement compares txid, every output (index, value, address, script), every input (outpoint,
  coinbase flag and, when given, the previous output's value, address and script), whether it is confirmed and the
  confirming block. "Not found" counts as an answer. Fees and block times are not compared. A tip height is
  accepted when `quorum` backends are within `tipHeightTolerance` blocks, and the lowest of them is returned.
- Backends are asked in order until `quorum` match; asking stops as soon as the quorum cannot be reached.
- Disagreement can be harmless lag. Expect occasional `BAD_RESPONSE` and retry.
- Broadcast goes to backends in order until one accepts. Raw transactions are self-verifying and are never compared.
- Bad arguments (`TypeError`/`RangeError`) are thrown immediately, not retried elsewhere.

### Network check (on by default)

Before a member serves its first request, the fallback asks it for its network (`getNetwork`) and caches the answer.

- If the members report different networks the call fails with `WRONG_NETWORK`, naming who said what
  (`indexer-a reports mainnet; node-b reports testnet`). No data request and no broadcast goes out. `unknown` agrees
  only with `unknown`.
- `expectedNetwork: 'testnet'` additionally refuses members on any other network, and members that cannot report one.
- A member that is offline during the check is skipped for that call and checked again on the next. If it later
  turns out to be on another network, calls fail with `WRONG_NETWORK` from then on.
- A custom backend without `getNetwork` is used unchecked (unless `expectedNetwork` is set).
- Cost: one request per member (Core: two) on the first call. `verifyNetwork: false` turns it off.
- `await fallback.getNetwork()` returns the one network all members agree on.

### Agreement on address history

Add `'getAddressTransactions'` to `agreement.critical` (it is not on by default). Then `getAddressTransactions` goes
to the members in order until `quorum` of them return the same history, and returns that list. One server cannot
hide a payment, add one, or change an amount, an address, an input or the confirming block without being outvoted.

- **Cost.** Every asked member serves the whole history window (`limit`, default 50, and each member pages through
  `/txs/chain/...` 25 transactions at a time). With `quorum: 2` you pay about twice the requests and bandwidth of the
  plain call, and the latency of the slower of two sequential reads. Use it for address discovery and history screens,
  not for a poll that runs every few seconds: for payment watching, give `watchAddress` a plain backend and verify the
  final payment with `getTransaction` on an agreeing fallback.
- **What is compared.** One identity per transaction (the same as `getTransaction` agreement), as a set: order, fees and
  block times do not matter. Two honest servers a block apart can differ (one has the newest block, the other not yet);
  retry.
- **Errors.** On disagreement the error is `BAD_RESPONSE`, with `error.disagreement` listing which backends gave which
  answer, and a message such as
  `... did not reach agreement on getAddressTransactions (need 2; 2 answered): 3f2a9c01d4e5... reported by esplora-b but not by esplora-a | [esplora-a] answered 1 transaction but [esplora-b] answered 2 transactions`.
- It needs `quorum` members that support address history, otherwise `UNSUPPORTED`.

## watchAddress

<!-- docs:fake-server -->
```ts
import { watchAddress } from '@dogejs/backends';

const w = watchAddress(backend, {
  address,
  minAmountKoinu: 150_000_000n, // 1.5 DOGE in total, default 1n
  confirmations: 2,             // default 1
  pollSeconds: 15,              // default 15
  since: Math.floor(Date.now() / 1000) - 60, // ignore confirmed txs older than this
  signal: abortController.signal,
});

w.on('detected', (d) => show(`seen ${d.txid}: ${d.amountKoinu} koinu (total ${d.totalKoinu}, enough: ${d.satisfied})`));
w.on('confirmation', (c) => show(`${c.confirmations} confirmations`));
w.on('confirmed', (c) => show(`paid ${c.amountKoinu} koinu`));
w.on('reorged', (r) => show(`payment ${r.txid} is gone or moved: ${r.reason}`));
w.on('poll', (p) => show(`last checked ${new Date(p.at).toLocaleTimeString()}`));
w.on('error', (e) => show(`backend problem, retrying in ${e.retryInMs} ms`));
// ...
w.stop(); // aborts the request in flight; `await w.done` resolves
```

Semantics:

- All outputs to the address inside one transaction are summed. Payments are cumulative: several transactions add up,
  and `confirmed` fires once when payments with enough confirmations reach `minAmountKoinu`. An underpayment emits
  `detected` with `satisfied: false` and never `confirmed`.
- Each txid is `detected` once. `confirmation` fires when a payment's depth grows (until the target is reached).
- `reorged` means a known payment disappeared (verified with `getTransaction` when supported, otherwise missing for
  two polls), went back to unconfirmed, or moved to another block. The payment is then re-evaluated: `confirmed` may
  fire again, and a disappeared txid that comes back is `detected` again. A smaller confirmation count in the same
  block is treated as server lag.
- `poll` fires after EVERY successful poll, also when nothing changed (`{ at, durationMs }`, `at` in milliseconds as
  `Date.now()` gives it). Use it for "last checked" labels. It is not sent for a failed poll (you get `error`), and it
  is sent for the poll that triggered `stopWhenConfirmed`.
- Failures emit `error` and retry with exponential backoff and jitter (`delay in [exp/2, exp]`, `exp = min(maxBackoffSeconds, pollSeconds * 2^failures)`,
  never shorter than `pollSeconds`). `maxBackoffSeconds` defaults to `max(300, pollSeconds)`. It does not have to
  exceed `pollSeconds` any more: a smaller value is raised to `pollSeconds` instead of throwing
  (a larger value than the default 300 is accepted too). In a browser, polling pauses while `document.hidden` and resumes immediately when the tab is visible.
- `since` compares block times, so a payment sent before `since` but mined after it is still counted.
- Needs a backend with address history (Esplora). It throws for Core alone.
- `historyLimit` (default 50) bounds the transactions read per poll.

**Detection is a convenience for showing status. It must not be the only check before you release goods of real value.**

## watchTransaction

For a payment the user SENT: follow one txid until it has enough confirmations.

<!-- docs:fake-server -->
```ts
import { watchTransaction } from '@dogejs/backends';

const txid = await backend.broadcastTransaction(signedHex);
const w = watchTransaction(backend, { txid, confirmations: 6, pollSeconds: 20, stopWhenConfirmed: true });

w.on('seen', (d) => show(`the network has it (${d.confirmations} confirmations)`));
w.on('confirmation', (c) => show(`${c.confirmations} of 6`));
w.on('confirmed', (c) => show(`done at block ${c.blockHeight}`));
w.on('reorged', (r) => show(`changed: ${r.reason}`));   // 'unconfirmed' | 'block-changed' | 'disappeared'
w.on('poll', (p) => show(`last checked ${new Date(p.at).toLocaleTimeString()}`));
w.on('error', (e) => show(`backend problem, retrying in ${e.retryInMs} ms`));
// ...
w.stop();
```

- It polls `getTransaction`, and `getTipHeight` only once the transaction is confirmed. Core works too (`-txindex`
  for confirmed transactions).
- Nothing is emitted until the backend knows the transaction: a just-broadcast transaction is often unknown to a
  server for a moment. `poll` events still show that it is checking. Then `seen` fires.
- Depth is `tip - blockHeight + 1`. The depth that counts is the highest seen since the last reorg, so a lagging
  server cannot flap the state.
- Reorgs: `unconfirmed` (back in the mempool), `block-changed` (a different block hash, or a different height when
  the server gives no hash), `disappeared` (not found `missingPolls` polls in a row after being seen, default 2, so
  one lagging answer is not a dropped transaction). After a reorg `confirmed` can fire again, and a transaction that
  returns after `disappeared` is `seen` again.
- Options are the same as for `watchAddress` where they apply: `pollSeconds`, `maxBackoffSeconds`, `signal`,
  `pauseWhenHidden`, `stopWhenConfirmed`, plus `confirmations` (default 1) and `missingPolls`.
- It trusts the backend like every watcher here. With a `FallbackBackend` that has `getTransaction` agreement, one
  lying server cannot invent a confirmation.

## The lite entry

`@dogejs/backends/lite` is for web components such as a pay button. It has the Esplora client reduced to
`getTipHeight`, `getAddressTransactions`, `getTransaction` and `getNetwork`, plus `watchAddress` and `assertNetwork`.

<!-- docs:fake-server -->
```ts
import { EsploraLiteBackend, watchAddress, assertNetwork } from '@dogejs/backends/lite';

const liteBackend = new EsploraLiteBackend({ baseUrl: apiUrl }); // your own indexer
await assertNetwork(liteBackend, 'testnet');
const w = watchAddress(liteBackend, { address, minAmountKoinu });
w.stop();
```

- **Validation is not weakened.** `EsploraBackend` extends `EsploraLiteBackend`; both use the same parsers (exact JSON
  parser, duplicate-key rejection, size limit, timeout, hex and id checks, BigInt amounts, input checks). A test runs
  hostile responses through both and requires identical errors.
- What it leaves out: UTXOs, raw transactions and the SHA-256 that verifies them, broadcast, fee estimates, `getUtxo`,
  Core, the fallback wrapper and the transaction watcher. It is not a full `ChainBackend` (so it does not go into a
  `FallbackBackend`), but `watchAddress` accepts it.
- Size of a minimal consumer bundle (esbuild, minified, `npm run size`): see CHANGELOG.md. The saving is real but
  modest, because the validation code that both share is most of the bytes.

## Which backend supports what

| `ChainBackend` method | `EsploraBackend` | `CoreRpcBackend` | `FallbackBackend` | `EsploraLiteBackend` |
| --- | --- | --- | --- | --- |
| `getTipHeight` | yes | yes (`getblockcount`) | yes (optional agreement) | yes |
| `getAddressUtxos` | yes | `UNSUPPORTED` (no address index) | if any member supports it (optional agreement) | no |
| `getAddressTransactions` | yes (paginated, with inputs) | `UNSUPPORTED` (no address index) | if any member supports it (optional agreement, costs about `quorum` times more) | yes |
| `getTransaction` | yes (inputs with `prevout`) | yes, needs `-txindex` for confirmed txs (inputs without `prevout`) | yes (optional agreement) | yes |
| `getRawTransaction` | yes (hash-verified) | yes, needs `-txindex` (hash-verified) | yes | no |
| `broadcastTransaction` | yes | yes | yes | no |
| `getFeeEstimates` | yes | yes (`estimatesmartfee`) | yes | no |
| `getNetwork` | yes (`/block-height/0`) | yes (`getblockhash 0`, `getblockchaininfo`) | yes (all members must agree) | yes |
| `getUtxo` | yes (`/tx/:txid` + outspend) | yes (`gettxout`; `unknown` when it cannot tell spent from never existed) | yes (optional agreement) | no |
| works with `watchAddress` | yes | no | if a member has address history | yes |
| works with `watchTransaction` | yes | yes | yes | yes |

0.3.0, the public services: `BlockCypherBackend` and `PublicServiceBackend` support every method except `getUtxo`
(`getFeeEstimates` returns the recommended default, `source: 'default'`) and work with both watchers;
`BlockchairBackend` supports `getTipHeight` and `getRawTransaction` only.

`getNetwork` and `getUtxo` are optional members of the `ChainBackend` interface (and of `capabilities`), so
backends written for 0.1 still compile. Check `backend.capabilities.getNetwork` / `getUtxo`, or use `assertNetwork`.

## Errors

`BackendError` has `code`: `NETWORK` (no HTTP response, offline, CORS, caller abort), `HTTP` (error status, or a
Core JSON-RPC error object: see `status` and `rpcCode`), `TIMEOUT`, `BAD_RESPONSE` (invalid or untrustworthy data,
or backends disagreeing), `UNSUPPORTED`, `REJECTED` (a broadcast the node refused), `WRONG_NETWORK` (the endpoint,
or the members of a fallback, serve a different network than expected: see `expectedNetwork` and `actualNetwork`),
`RATE_LIMITED` (0.3.0: a free service's allowance is used up on this device, or it answered HTTP 429; nothing was
sent; see `retryAt`).
A `FallbackBackend` error carries every underlying error in `causes`, and a disagreement lists the answer groups in
`disagreement` (`[{ backends: ['a'], summary: '1 transaction' }, ...]`).

## Tests

`npm test` runs vitest against a mocked `fetch` and scripted backends (fake timers for the watchers). The Esplora
and Core fixtures in `test/fixtures` are **modelled on the documented response shapes**, not captured from real
servers. The `bc-*.json` and `bchair-*.json` fixtures are the responses captured from BlockCypher and Blockchair
(elided parts filled in consistently; see the note in `test/public.test.ts`), and `test/fake-public.mjs` is a fake
of both services in those shapes, also used by the wallet's end-to-end test.
`test/dist.test.ts` checks the built files and is skipped until you run `npm run build`. `npm run size` measures
a minimal consumer bundle for the full and lite clients.

See CHANGELOG.md for what changed in each version.

## Status

Version 0.3.0, not published to npm. Not audited. The Esplora and Core clients were written from the electrs-doge
and Dogecoin Core sources and tested against a mocked `fetch`; they have not been run against a real server or a real
Dogecoin node. The public-service clients follow responses captured from the real services (read endpoints only);
a successful broadcast through BlockCypher has never been made, and the `/addrs/:a/full` history route, batching and
the free limits were taken from BlockCypher's documentation.

## Licence

MIT, see [LICENSE](../LICENSE). DogeJS is an independent community project and is not affiliated with the Dogecoin Foundation.
