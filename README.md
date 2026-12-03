<p align="center"><img src="docs/logo.png" alt="DogeJS" width="220"></p>

# DogeJS Backends

Read Dogecoin balances, transactions and fees from servers you choose, cross-check several of them, and watch an address for payments.

[Live demo](https://dogejs.com/backends/) · [Documentation](docs/REFERENCE.md) · [All DogeJS projects](https://github.com/DogeJS-Dev)

<p align="center"><img src="docs/hero.png" alt="The Backends demo: a simulated payment arriving at a testnet address" width="900"></p>

## What it does

- Reads balances, transactions, coins and fees from an Esplora-style indexer (such as electrs-doge) or from your own Dogecoin Core node over JSON-RPC.
- Checks what a server says: responses are validated, amounts are exact, and a raw transaction must hash to the txid you asked for.
- Cross-checks several servers: `FallbackBackend` fails over, can require two or three servers to agree, and refuses a server on the wrong network.
- Watches an address or a transaction and tells you when a payment is detected, confirmed or reorged.
- Has named clients for the free public services (BlockCypher and Blockchair) with a request budget kept in the client. No runtime dependencies.

## Try it

Watch a simulated payment arrive, compare three servers and check your own server: <https://dogejs.com/backends/>

```sh
npm install github:DogeJS-Dev/backends#v0.4.0
```

## Screenshots

<p align="center"><img src="docs/backends-servers.png" alt="Three simulated servers that must agree, one of which lies." width="720"></p>
<p align="center"><em>Three simulated servers that must agree, one of which lies.</em></p>

<p align="center"><img src="docs/backends-own.png" alt="Point it at your own Esplora server and check which network it serves." width="720"></p>
<p align="center"><em>Point it at your own Esplora server and check which network it serves.</em></p>

## Install

Nothing is on npm yet, so install straight from this repository (it needs a public repository, or a GitHub login that can read it). The `prepare` script builds `dist` as part of the install.

```sh
npm install github:DogeJS-Dev/backends#v0.4.0
```

Once the package is on npm this becomes `npm install @dogejs/backends`. There is no default server for the Esplora, Core and fallback clients: each needs the address of an indexer or node that you run or trust. This example starts a tiny stand-in indexer so that it runs offline:

<!-- run -->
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

Watching an address for a payment:

```js
import { EsploraBackend, assertNetwork, watchAddress } from '@dogejs/backends';

const backend = new EsploraBackend({ baseUrl: 'https://your-electrs-doge.example.com' });
await assertNetwork(backend, 'testnet');

const watcher = watchAddress(backend, { address: 'nUCAGGgZEPN1QyknmQe1oAku817bQAFKFt', minAmountKoinu: 100_000_000n, confirmations: 1 });
watcher.on('confirmed', (c) => console.log('paid', c.amountKoinu));
watcher.on('error', (e) => console.log('retrying in', e.retryInMs, 'ms'));
```

## How it works

You bring a server. The package checks the shape and arithmetic of what it says, not whether it is true: a server is a remote party. Your own node is the strongest choice, and a quorum of independent servers protects against one that lies. `assertNetwork` reads the genesis block of a server and refuses one that serves another network, which catches a mainnet URL in a testnet setup. Watchers poll and emit `detected`, `confirmation`, `confirmed` and `reorged`. Subpath entries (`/esplora`, `/core-rpc`, `/fallback`, `/watch`, `/lite`, `/public`) keep bundles small.

The full reference is in [docs/REFERENCE.md](docs/REFERENCE.md).

## Works with

- [core](https://github.com/DogeJS-Dev/core) for keys, addresses and transactions. Backends has no runtime dependency on it (only its tests compare against it).
- Used by [pay-button](https://github.com/DogeJS-Dev/pay-button), [cli](https://github.com/DogeJS-Dev/cli), [wallet](https://github.com/DogeJS-Dev/wallet), [browser-utilities](https://github.com/DogeJS-Dev/browser-utilities), [shop-mode](https://github.com/DogeJS-Dev/shop-mode), [payment-links](https://github.com/DogeJS-Dev/payment-links), [watch](https://github.com/DogeJS-Dev/watch) and [integration-tests](https://github.com/DogeJS-Dev/integration-tests).

## Status

Version 0.4.0. It is not published to npm yet, so you install it from git. It has had no external security review. The Esplora and Core clients were written from the electrs-doge and Dogecoin Core sources and tested against mocked servers; they have never been run against a real server or a real Dogecoin node. The free public-service clients (BlockCypher and Blockchair) follow responses captured from the real services, read endpoints only. That service is free and public, not run by DogeJS, and limited: a successful broadcast through BlockCypher has never been made, and its free limits were taken from its documentation.

## Contributing

Bug reports, ideas and pull requests are welcome. Read the [contributing guide](https://github.com/DogeJS-Dev/.github/blob/main/CONTRIBUTING.md) first: small, tested, explained.

```sh
npm install
npm run build
npm run typecheck
npm test
```

Report a security problem privately to hello@dogejs.com, never in a public issue. See [SECURITY.md](SECURITY.md).

The maintainers keep one combined development workspace for all DogeJS projects and publish each project from it as a repository of its own. An accepted pull request is applied there and appears here with the next release.

## Licence

MIT, see [LICENSE](LICENSE).
