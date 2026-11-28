import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { assertNetwork, BackendError, CoreRpcBackend, EsploraBackend, EsploraLiteBackend, FallbackBackend, GENESIS_HASHES, networkFromGenesisHash, type BackendCapabilities, type ChainBackend, type DogeNetwork } from '../src/index';
import { mockFetch, type Call, type Reply } from './helpers';

const MAIN = '1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691';
const TEST = 'bb0a78264637406b6360aad926284d544d7049f45189db5664f3c4d07350559e';
const REG = '3d2160a3b5dc4a9d62e7e66a295f70313ac808440ef7400d6c0772171ce973a5';
const BASE = 'https://doge-indexer.example.com';

describe('embedded genesis hashes', () => {
  it('are the three hashes from Dogecoin Core chainparams.cpp', () => {
    expect(GENESIS_HASHES).toEqual({ mainnet: MAIN, testnet: TEST, regtest: REG });
    expect(networkFromGenesisHash(MAIN)).toBe('mainnet');
    expect(networkFromGenesisHash(TEST.toUpperCase())).toBe('testnet');
    expect(networkFromGenesisHash(REG)).toBe('regtest');
    expect(networkFromGenesisHash('00'.repeat(32))).toBe('unknown');
    expect(networkFromGenesisHash('nope')).toBe('unknown');
    expect(networkFromGenesisHash(undefined as any)).toBe('unknown');
  });
  it('match a Dogecoin Core checkout when DOGECOIN_CORE_SRC points at one (skipped otherwise)', () => {
    const root = process.env.DOGECOIN_CORE_SRC;
    if (!root) return;
    let text: string;
    try {
      text = readFileSync(`${root}/src/chainparams.cpp`, 'utf8');
    } catch {
      return;
    }
    for (const h of Object.values(GENESIS_HASHES)) expect(text).toContain(`uint256S("0x${h}")`);
  });
});

const esplora = (handler: (c: Call) => Reply) => {
  const f = mockFetch(handler);
  return { f, b: new EsploraBackend({ baseUrl: BASE, fetch: f as any }) };
};

describe('EsploraBackend.getNetwork', () => {
  it.each([[MAIN, 'mainnet'], [TEST, 'testnet'], [REG, 'regtest'], ['ab'.repeat(32), 'unknown']] as const)('genesis %s -> %s via GET /block-height/0', async (hash, net) => {
    const { f, b } = esplora(() => ({ body: hash + '\n' }));
    expect(await b.getNetwork()).toBe(net);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.path).toBe('/block-height/0');
    expect(f.calls[0]!.init.method).toBe('GET');
  });
  it('lite client reports the same', async () => {
    const f = mockFetch(() => ({ body: TEST }));
    expect(await new EsploraLiteBackend({ baseUrl: BASE, fetch: f as any }).getNetwork()).toBe('testnet');
  });
  it.each([
    ['an HTML error page', { body: '<html>502</html>' }],
    ['a short hash', { body: 'abcd' }],
    ['a JSON object', { body: '{"hash":"x"}' }],
    ['hex that is not 64 characters', { body: MAIN + '00' }],
    ['non-hex 64 characters', { body: 'z'.repeat(64) }],
    ['an empty body', { body: '' }],
  ] as [string, Reply][])('rejects %s', async (_n, reply) => {
    const { b } = esplora(() => reply);
    await expect(b.getNetwork()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('maps HTTP errors (404 Block not found) to HTTP, not to "unknown"', async () => {
    const { b } = esplora(() => ({ status: 404, body: 'Block not found' }));
    await expect(b.getNetwork()).rejects.toMatchObject({ code: 'HTTP', status: 404 });
  });
});

const rpcOk = (result: string, id: string): Reply => ({ body: `{"result":${result},"error":null,"id":"${id}"}` });
function core(hash: string, chain: string) {
  const f = mockFetch((c) => {
    const req = JSON.parse(c.init.body as string);
    if (req.method === 'getblockhash') return req.params[0] === 0 ? rpcOk(JSON.stringify(hash), req.id) : rpcOk('"x"', req.id);
    if (req.method === 'getblockchaininfo') return rpcOk(JSON.stringify({ chain, blocks: 5 }), req.id);
    return { status: 404, body: '{"result":null,"error":{"code":-32601,"message":"nf"},"id":"x"}' };
  });
  return { f, b: new CoreRpcBackend({ url: 'http://127.0.0.1:22555/', fetch: f as any }) };
}

describe('CoreRpcBackend.getNetwork', () => {
  it.each([[MAIN, 'main', 'mainnet'], [TEST, 'test', 'testnet'], [REG, 'regtest', 'regtest']] as const)('getblockhash 0 = %s and chain "%s" -> %s', async (hash, chain, net) => {
    const { f, b } = core(hash, chain);
    expect(await b.getNetwork()).toBe(net);
    const methods = f.calls.map((c) => JSON.parse(c.init.body as string)).map((r) => [r.method, r.params]);
    expect(methods).toEqual([['getblockhash', [0]], ['getblockchaininfo', []]]);
  });
  it('an unknown genesis with an unknown chain name is "unknown"', async () => {
    expect(await core('cd'.repeat(32), 'custom').b.getNetwork()).toBe('unknown');
  });
  it('refuses a node whose chain name contradicts its genesis hash', async () => {
    await expect(core(MAIN, 'test').b.getNetwork()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    await expect(core('cd'.repeat(32), 'main').b.getNetwork()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('rejects malformed replies', async () => {
    await expect(core('nothex', 'main').b.getNetwork()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const f = mockFetch((c) => {
      const req = JSON.parse(c.init.body as string);
      return req.method === 'getblockhash' ? rpcOk(`"${MAIN}"`, req.id) : rpcOk('{"chain":5}', req.id);
    });
    await expect(new CoreRpcBackend({ url: 'http://127.0.0.1:22555/', fetch: f as any }).getNetwork()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
});

describe('assertNetwork', () => {
  it('passes silently on a match', async () => {
    await expect(assertNetwork(esplora(() => ({ body: TEST })).b, 'testnet')).resolves.toBeUndefined();
    await expect(assertNetwork(core(MAIN, 'main').b, 'mainnet')).resolves.toBeUndefined();
  });
  it('throws WRONG_NETWORK with expected and actual, and a clear message', async () => {
    const e = await assertNetwork(esplora(() => ({ body: MAIN })).b, 'testnet').catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e).toMatchObject({ code: 'WRONG_NETWORK', expectedNetwork: 'testnet', actualNetwork: 'mainnet' });
    expect(e.message).toBe('esplora: expected testnet but this backend serves mainnet. Check the endpoint URL.');
  });
  it('an unknown chain also fails, with its own wording', async () => {
    const e = await assertNetwork(esplora(() => ({ body: 'ab'.repeat(32) })).b, 'mainnet').catch((x) => x);
    expect(e.code).toBe('WRONG_NETWORK');
    expect(e.actualNetwork).toBe('unknown');
    expect(e.message).toMatch(/genesis block is not the Dogecoin mainnet, testnet or regtest one/);
  });
  it('a backend that cannot report its network is UNSUPPORTED, never a silent pass', async () => {
    await expect(assertNetwork({ name: 'custom' }, 'mainnet')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
  it('rejects a bad expectation and propagates transport errors', async () => {
    await expect(assertNetwork(esplora(() => ({ body: MAIN })).b, 'unknown' as any)).rejects.toThrow(TypeError);
    await expect(assertNetwork(esplora(() => ({ fail: true })).b, 'mainnet')).rejects.toMatchObject({ code: 'NETWORK' });
  });
});

// ---------- FallbackBackend ----------

const ALL: BackendCapabilities = { getTipHeight: true, getAddressUtxos: true, getAddressTransactions: true, getTransaction: true, getRawTransaction: true, broadcastTransaction: true, getFeeEstimates: true, getNetwork: true };
function fake(name: string, net: DogeNetwork | Error | 'none', tip = 100): ChainBackend & { netCalls: number; tipCalls: number; sent: string[] } {
  const o: any = {
    name,
    capabilities: { ...ALL, getNetwork: net !== 'none' },
    netCalls: 0,
    tipCalls: 0,
    sent: [] as string[],
    getTipHeight: async () => (o.tipCalls++, tip),
    getAddressUtxos: async () => [],
    getAddressTransactions: async () => [],
    getTransaction: async () => null,
    getRawTransaction: async () => null,
    broadcastTransaction: async (h: string) => (o.sent.push(h), 'a'.repeat(64)),
    getFeeEstimates: async () => ({ koinuPerKb: {} }),
  };
  if (net !== 'none') {
    o.getNetwork = async () => {
      o.netCalls++;
      if (net instanceof Error) throw net;
      return net;
    };
  }
  return o;
}

describe('FallbackBackend and networks', () => {
  it('refuses to mix a mainnet and a testnet backend, naming both groups, for every read and for broadcast', async () => {
    const a = fake('indexer-a', 'mainnet'), b = fake('node-b', 'testnet');
    const f = new FallbackBackend([a, b]);
    const e = await f.getTipHeight().catch((x) => x);
    expect(e).toMatchObject({ code: 'WRONG_NETWORK' });
    expect(e.message).toMatch(/indexer-a reports mainnet; node-b reports testnet/);
    expect(e.disagreement).toEqual([{ backends: ['indexer-a'], summary: 'mainnet' }, { backends: ['node-b'], summary: 'testnet' }]);
    expect(a.tipCalls + b.tipCalls).toBe(0); // nothing was asked before the check
    await expect(f.getAddressUtxos('D5ERdEN1gsouFSs7zsq7VYJxyWP6dP28H1')).rejects.toMatchObject({ code: 'WRONG_NETWORK' });
    await expect(f.broadcastTransaction('00')).rejects.toMatchObject({ code: 'WRONG_NETWORK' });
    expect(a.sent.length + b.sent.length).toBe(0);
    await expect(f.getNetwork()).rejects.toMatchObject({ code: 'WRONG_NETWORK' });
  });
  it('works with real backends over mocked fetch: Esplora(mainnet) + Core(testnet) is refused', async () => {
    const e = new EsploraBackend({ baseUrl: BASE, fetch: mockFetch(() => ({ body: MAIN })) as any, name: 'esplora' });
    const cf = mockFetch((c) => {
      const req = JSON.parse(c.init.body as string);
      return req.method === 'getblockhash' ? rpcOk(`"${TEST}"`, req.id) : rpcOk('{"chain":"test"}', req.id);
    });
    const c = new CoreRpcBackend({ url: 'http://127.0.0.1:22555/', fetch: cf as any });
    await expect(new FallbackBackend([e, c]).getTipHeight()).rejects.toMatchObject({ code: 'WRONG_NETWORK' });
    expect(cf.calls.every((x) => /getblockhash|getblockchaininfo/.test(x.init.body as string))).toBe(true);
  });
  it('accepts backends on the same network, checks each once, and reports the network', async () => {
    const a = fake('a', 'testnet'), b = fake('b', 'testnet');
    const f = new FallbackBackend([a, b]);
    expect(await f.getTipHeight()).toBe(100);
    expect(await f.getTipHeight()).toBe(100);
    expect(await f.getNetwork()).toBe('testnet');
    expect(a.netCalls).toBe(1);
    expect(b.netCalls).toBe(1);
    expect(f.capabilities.getNetwork).toBe(true);
  });
  it('does not mix a known network with "unknown"; all "unknown" agree with each other', async () => {
    await expect(new FallbackBackend([fake('a', 'mainnet'), fake('b', 'unknown')]).getTipHeight()).rejects.toMatchObject({ code: 'WRONG_NETWORK' });
    const f = new FallbackBackend([fake('a', 'unknown'), fake('b', 'unknown')]);
    expect(await f.getNetwork()).toBe('unknown');
  });
  it('expectedNetwork refuses a backend on another network even if it is the only wrong one', async () => {
    const f = new FallbackBackend([fake('a', 'testnet'), fake('b', 'mainnet')], { expectedNetwork: 'testnet' });
    const e = await f.getTipHeight().catch((x) => x);
    expect(e).toMatchObject({ code: 'WRONG_NETWORK', expectedNetwork: 'testnet' });
    expect(() => new FallbackBackend([fake('a', 'testnet')], { expectedNetwork: 'bogus' as any })).toThrow(TypeError);
  });
  it('expectedNetwork refuses backends that cannot report a network; without it they are used unchecked', async () => {
    const plain = fake('plain', 'none', 7);
    expect(await new FallbackBackend([plain]).getTipHeight()).toBe(7);
    const strict = new FallbackBackend([plain, fake('b', 'testnet', 9)], { expectedNetwork: 'testnet' });
    expect(await strict.getTipHeight()).toBe(9); // plain is skipped
    await expect(new FallbackBackend([plain], { expectedNetwork: 'testnet' }).getTipHeight()).rejects.toBeInstanceOf(BackendError);
  });
  it('a backend that is offline during the check is skipped for that call and checked again later', async () => {
    let up = false;
    const flaky = fake('flaky', 'mainnet', 1);
    const original = flaky.getNetwork!.bind(flaky);
    flaky.getNetwork = async () => {
      if (!up) throw new BackendError('NETWORK', 'down');
      return original();
    };
    const good = fake('good', 'mainnet', 2);
    const f = new FallbackBackend([flaky, good]);
    expect(await f.getTipHeight()).toBe(2); // flaky is skipped even though it is first
    expect(flaky.tipCalls).toBe(0);
    up = true;
    expect(await f.getTipHeight()).toBe(1);
  });
  it('a late-recovering backend on the wrong network is caught when it comes back', async () => {
    let up = false;
    const bad = fake('bad', 'testnet', 1);
    bad.getNetwork = async () => {
      if (!up) throw new BackendError('NETWORK', 'down');
      return 'testnet';
    };
    const f = new FallbackBackend([bad, fake('good', 'mainnet', 2)]);
    expect(await f.getTipHeight()).toBe(2);
    up = true;
    await expect(f.getTipHeight()).rejects.toMatchObject({ code: 'WRONG_NETWORK' });
  });
  it('all backends offline: the transport error comes through, not a network claim', async () => {
    const down = new BackendError('NETWORK', 'down');
    const f = new FallbackBackend([fake('a', down), fake('b', down)]);
    await expect(f.getTipHeight()).rejects.toMatchObject({ code: 'NETWORK' });
    await expect(f.getNetwork()).rejects.toMatchObject({ code: 'NETWORK' });
  });
  it('verifyNetwork: false turns the check off (and getNetwork reports what it can)', async () => {
    const a = fake('a', 'mainnet'), b = fake('b', 'testnet');
    const f = new FallbackBackend([a, b], { verifyNetwork: false });
    expect(await f.getTipHeight()).toBe(100);
    expect(a.netCalls + b.netCalls).toBe(0);
    await expect(f.getNetwork()).rejects.toMatchObject({ code: 'WRONG_NETWORK' }); // explicit ask still checks
  });
  it('getNetwork with no capable backend is UNSUPPORTED', async () => {
    await expect(new FallbackBackend([fake('a', 'none')]).getNetwork()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(new FallbackBackend([fake('a', 'none')]).capabilities.getNetwork).toBe(false);
  });
  it('programmer errors from getNetwork are not swallowed', async () => {
    const a = fake('a', 'mainnet');
    a.getNetwork = async () => {
      throw new TypeError('bad arg');
    };
    await expect(new FallbackBackend([a]).getTipHeight()).rejects.toThrow(TypeError);
  });
  it('concurrent first calls share one network request per backend', async () => {
    const a = fake('a', 'mainnet'), b = fake('b', 'mainnet');
    const f = new FallbackBackend([a, b]);
    await Promise.all([f.getTipHeight(), f.getTipHeight(), f.getTipHeight()]);
    expect(a.netCalls).toBe(1);
    expect(b.netCalls).toBe(1);
  });
  it('an UNSUPPORTED answer from getNetwork makes that backend unverifiable, not failed', async () => {
    const a = fake('a', 'mainnet', 5);
    a.getNetwork = async () => {
      throw new BackendError('UNSUPPORTED', 'no');
    };
    expect(await new FallbackBackend([a]).getTipHeight()).toBe(5);
  });
});
