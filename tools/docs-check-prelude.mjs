// Stand-in environment for README examples marked <!-- docs:fake-server -->. Loaded with `node --import`.
//   * `fetch` answers like an Esplora indexer or a Dogecoin Core JSON-RPC server that knows the testnet
//     genesis block, a tip height of 5123456, and nothing else (no address history, no transactions).
//   * Placeholder globals used by the examples: address, txid, hex, signedHex, apiUrl, minAmountKoinu,
//     abortController, show, esploraA, esploraB, esploraC.
import { createHash } from 'node:crypto';

const GENESIS = 'bb0a78264637406b6360aad926284d544d7049f45189db5664f3c4d07350559e';
const sha256 = (b) => createHash('sha256').update(b).digest();

globalThis.address = 'nXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
globalThis.txid = '11'.repeat(32);
globalThis.signedHex = '0100000000000000000000';
globalThis.hex = globalThis.signedHex;
globalThis.apiUrl = 'https://your-electrs-doge.example.com';
globalThis.minAmountKoinu = 100_000_000n;
globalThis.abortController = new AbortController();
globalThis.show = () => {};

const json = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const method = (init.method ?? 'GET').toUpperCase();
  if (method === 'POST' && init.body && /^\s*\{/.test(String(init.body))) {
    const { id, method: rpc } = JSON.parse(String(init.body));
    const results = {
      getblockcount: 5123456,
      getblockhash: GENESIS,
      getblockchaininfo: { chain: 'test', blocks: 5123456 },
      getbalance: 12.5,
      estimatesmartfee: { feerate: 0.01, blocks: 2 },
      gettxout: null,
      sendrawtransaction: createHash('sha256').update(sha256(Buffer.from(globalThis.signedHex, 'hex'))).digest().reverse().toString('hex'),
    };
    if (rpc in results) return json({ result: results[rpc], error: null, id });
    return json({ result: null, error: { code: -5, message: 'No such mempool or blockchain transaction. Use gettransaction for wallet transactions.' }, id }, 500);
  }
  const p = url.pathname;
  if (p === '/blocks/tip/height') return new Response('5123456');
  if (p === '/block-height/0') return new Response(GENESIS);
  if (p === '/fee-estimates') return json({ 1: 100, 6: 50, 24: 10 });
  if (/^\/address\/[^/]+\/(utxo|txs)/.test(p)) return json([]);
  if (method === 'POST' && p === '/tx') return new Response(createHash('sha256').update(sha256(Buffer.from(String(init.body), 'hex'))).digest().reverse().toString('hex'));
  return new Response('Transaction not found', { status: 404 });
};
