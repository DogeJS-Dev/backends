// The names the README examples assume to exist: clients for a stand-in server (see
// tools/docs-check-prelude.mjs for its `fetch`, and for `address`, `txid`, `signedHex` ...).
import { EsploraBackend, CoreRpcBackend } from '@dogejs/backends';

const url = 'https://your-electrs-doge.example.com';
Object.assign(globalThis, {
  backend: new EsploraBackend({ baseUrl: url }),
  esploraA: new EsploraBackend({ baseUrl: url }),
  esploraB: new EsploraBackend({ baseUrl: url }),
  esploraC: new EsploraBackend({ baseUrl: url }),
  core: new CoreRpcBackend({ url: 'http://127.0.0.1:22555/' }),
});
