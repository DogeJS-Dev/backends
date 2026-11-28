import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackendError, CoreRpcBackend } from '../src/index';
import { fixture, fixtureText, mockFetch, type Call, type Reply } from './helpers';

const URL_ = 'http://127.0.0.1:22555/';
const raw = fixture('raw-tx.json');
const PASS = 's3cr3t-p@ss:word';

const rpcOk = (result: string, id = 'dogejs-1'): Reply => ({ body: `{"result":${result},"error":null,"id":"${id}"}\n` });
const rpcErr = (code: number, message: string, status = 500, id = 'dogejs-1'): Reply => ({
  status,
  body: JSON.stringify({ result: null, error: { code, message }, id }),
});

/** Handler keyed by RPC method. */
function node(methods: Record<string, (params: any[], id: string) => Reply>) {
  const f = mockFetch((c: Call) => {
    const req = JSON.parse(c.init.body as string);
    const h = methods[req.method];
    return h ? h(req.params, req.id) : rpcErr(-32601, 'Method not found', 404, req.id);
  });
  const b = new CoreRpcBackend({ url: URL_, username: 'doge', password: PASS, fetch: f as any });
  return { f, b };
}
const body = (f: ReturnType<typeof mockFetch>, i = 0) => JSON.parse(f.calls[i]!.init.body as string);

afterEach(() => vi.useRealTimers());

describe('construction, credentials', () => {
  it('requires a URL, no default; rejects credentials in the URL; needs both user and password', () => {
    expect(() => new CoreRpcBackend({} as any)).toThrow(/url is required/);
    expect(() => new CoreRpcBackend({ url: 'http://u:p@127.0.0.1:22555' })).toThrow(/credentials/);
    expect(() => new CoreRpcBackend({ url: URL_, username: 'x' })).toThrow(/both/);
  });
  it('sends Basic auth built from the options (UTF-8 safe), POST, JSON-RPC 1.0 body', async () => {
    const { f, b } = node({ getblockcount: (_p, id) => rpcOk('5000000', id) });
    await b.getTipHeight();
    const call = f.calls[0]!;
    expect(call.url).toBe(URL_);
    expect(call.init.method).toBe('POST');
    expect((call.init.headers as any).authorization).toBe('Basic ' + Buffer.from(`doge:${PASS}`).toString('base64'));
    expect(body(f)).toEqual({ jsonrpc: '1.0', id: 'dogejs-1', method: 'getblockcount', params: [] });
    expect(call.init.credentials).toBe('omit');
    expect(call.init.redirect).toBe('error');
    const u = new CoreRpcBackend({ url: URL_, username: 'üser', password: 'pässwörd€', fetch: f as any });
    await u.getTipHeight().catch(() => undefined);
    expect((f.calls[1]!.init.headers as any).authorization).toBe('Basic ' + Buffer.from('üser:pässwörd€', 'utf8').toString('base64'));
  });
  it('works without credentials (no Authorization header)', async () => {
    const f = mockFetch(() => rpcOk('1'));
    await new CoreRpcBackend({ url: URL_, fetch: f as any }).getTipHeight();
    expect((f.calls[0]!.init.headers as any).authorization).toBeUndefined();
  });
  it('never leaks credentials into any error message, stack or cause chain', async () => {
    const b64 = Buffer.from(`doge:${PASS}`).toString('base64');
    const scenarios: Reply[] = [
      { fail: true },
      { status: 401, body: 'Unauthorized' },
      { status: 403, body: 'Forbidden' },
      rpcErr(-26, '64: dust'),
      { status: 200, body: '<html>' },
    ];
    for (const s of scenarios) {
      const f = mockFetch(() => s);
      const b = new CoreRpcBackend({ url: URL_, username: 'doge', password: PASS, fetch: f as any });
      const e = (await b.getTipHeight().catch((x) => x)) as Error;
      const dump = JSON.stringify([e.message, e.stack, String((e as any).cause), Object.keys(e)]);
      expect(dump).not.toContain(PASS);
      expect(dump).not.toContain(b64);
      expect(dump).not.toContain('127.0.0.1');
    }
  });
  it('does not log anything', async () => {
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const { b } = node({ getblockcount: () => rpcErr(-28, 'Loading block index...') });
    await b.getTipHeight().catch(() => undefined);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    spies.forEach((s) => s.mockRestore());
  });
});

describe('call / callExact', () => {
  it('typed generic call returns plain JS values', async () => {
    const { f, b } = node({ getblockchaininfo: (_p, id) => rpcOk('{"chain":"main","blocks":5000000,"verificationprogress":0.99}', id) });
    const info = await b.call<{ chain: string; blocks: number }>('getblockchaininfo');
    expect(info.chain).toBe('main');
    expect(info.blocks).toBe(5_000_000);
    expect(body(f).params).toEqual([]);
  });
  it('passes params and increments ids', async () => {
    let n = 0;
    const { f, b } = node({ echo: (p) => rpcOk(JSON.stringify(p), `dogejs-${++n}`) });
    expect(await b.call('echo', ['a', 1, true, null, { x: [1] }])).toEqual(['a', 1, true, null, { x: [1] }]);
    await b.call('echo', []);
    expect(body(f, 1).id).toBe('dogejs-2');
  });
  it('callExact keeps decimal text', async () => {
    const { b } = node({ getbalance: (_p, id) => rpcOk('0.30000000', id) });
    const v: any = await b.callExact('getbalance');
    expect(v.text).toBe('0.30000000');
  });
  it('rejects bigint params and odd method names without sending', async () => {
    const { f, b } = node({});
    await expect(b.call('x', [1n])).rejects.toBeInstanceOf(TypeError);
    await expect(b.call('a b')).rejects.toBeInstanceOf(TypeError);
    await expect(b.call('../x')).rejects.toBeInstanceOf(TypeError);
    expect(f).not.toHaveBeenCalled();
  });
  it('maps RPC error objects (HTTP 500) to HTTP errors carrying rpcCode', async () => {
    const { b } = node({ getblockhash: () => rpcErr(-8, 'Block height out of range') });
    const e: any = await b.call('getblockhash', [99999999]).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e).toMatchObject({ code: 'HTTP', status: 500, rpcCode: -8 });
    expect(e.message).toContain('Block height out of range');
  });
  it('maps method-not-found (HTTP 404 with JSON body), 401, 403 and non-JSON 5xx', async () => {
    const { b } = node({});
    await expect(b.call('nosuchmethod')).rejects.toMatchObject({ code: 'HTTP', status: 404, rpcCode: -32601 });
    for (const [status, re] of [[401, /unauthorized/], [403, /forbidden/]] as const) {
      const f = mockFetch(() => ({ status, body: '' }));
      await expect(new CoreRpcBackend({ url: URL_, fetch: f as any }).call('x')).rejects.toMatchObject({ code: 'HTTP', status, message: expect.stringMatching(re) });
    }
    const f = mockFetch(() => ({ status: 502, body: '<html>Bad gateway</html>' }));
    await expect(new CoreRpcBackend({ url: URL_, fetch: f as any }).call('x')).rejects.toMatchObject({ code: 'HTTP', status: 502 });
  });
  it.each<[string, Reply]>([
    ['HTML with 200', { body: '<html>login</html>' }],
    ['truncated JSON', { body: '{"result":5000000,"error":nu' }],
    ['empty body', { body: '' }],
    ['array reply', { body: '[]' }],
    ['no result key', { body: '{"error":null,"id":"dogejs-1"}' }],
    ['mismatched id', { body: '{"result":1,"error":null,"id":"other"}' }],
    ['error with non-integer code', { status: 500, body: '{"result":null,"error":{"code":"x","message":"m"},"id":"dogejs-1"}' }],
    ['error without message', { status: 500, body: '{"result":null,"error":{"code":-1},"id":"dogejs-1"}' }],
    ['error not an object', { status: 500, body: '{"result":null,"error":"boom","id":"dogejs-1"}' }],
  ])('BAD_RESPONSE for %s', async (_n, reply) => {
    const f = mockFetch(() => reply);
    await expect(new CoreRpcBackend({ url: URL_, fetch: f as any }).call('x')).rejects.toMatchObject({ code: expect.stringMatching(/BAD_RESPONSE|HTTP/) });
    const e: any = await new CoreRpcBackend({ url: URL_, fetch: f as any }).call('x').catch((x) => x);
    if (!_n.startsWith('error')) expect(e.code).toBe('BAD_RESPONSE');
  });
  it('NETWORK and TIMEOUT', async () => {
    const f = mockFetch(() => ({ fail: true }));
    await expect(new CoreRpcBackend({ url: URL_, fetch: f as any }).getTipHeight()).rejects.toMatchObject({ code: 'NETWORK' });
    vi.useFakeTimers();
    const h = mockFetch(() => ({ hang: true }));
    const b = new CoreRpcBackend({ url: URL_, fetch: h as any, timeoutMs: 2000 });
    const p = expect(b.getTipHeight()).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(2001);
    await p;
  });
});

describe('getTipHeight', () => {
  it.each(['-1', '1.5', '"5"', 'null', '1e3', '9007199254740993'])('rejects result %s', async (r) => {
    const { b } = node({ getblockcount: (_p, id) => rpcOk(r, id) });
    await expect(b.getTipHeight()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
});

describe('getTransaction', () => {
  const verbose = fixtureText('core-getrawtransaction-verbose.json');
  const hdr = fixtureText('core-getblockheader.json');
  const full = () =>
    node({
      getrawtransaction: (_p, id) => rpcOk(verbose, id),
      getblockheader: (_p, id) => rpcOk(hdr, id),
    });

  it('parses the documented verbose shape; amounts come from raw text', async () => {
    const { f, b } = full();
    const tx = await b.getTransaction(raw.txid);
    expect(body(f, 0)).toMatchObject({ method: 'getrawtransaction', params: [raw.txid, true] });
    expect(body(f, 1)).toMatchObject({ method: 'getblockheader', params: ['aa'.repeat(32), true] });
    expect(tx).toEqual({
      txid: raw.txid,
      status: { confirmed: true, blockHeight: 5000000, blockHash: 'aa'.repeat(32), blockTime: 1760000000 },
      // 0.2.0: inputs added (the only change to this assertion; all old fields are unchanged).
      inputs: [{ txid: '1'.repeat(64), vout: 0, coinbase: false, sequence: 4294967295 }],
      outputs: [
        { index: 0, valueKoinu: 250_000_000n, address: expect.any(String), scriptPubKeyHex: expect.any(String) },
        { index: 1, valueKoinu: 12_345_678_901n, address: expect.any(String), scriptPubKeyHex: expect.any(String) },
        { index: 2, valueKoinu: 0n, scriptPubKeyHex: expect.any(String) },
      ],
    });
  });
  it('mempool tx (no blockhash) is unconfirmed and needs no header lookup', async () => {
    const t = JSON.parse(verbose);
    delete t.blockhash; delete t.confirmations; delete t.blocktime;
    const text = verbose.replace(/"blockhash"[\s\S]*$/, '').replace(/,\s*$/, '') + '}';
    const { f, b } = node({ getrawtransaction: (_p, id) => rpcOk(text, id) });
    expect((await b.getTransaction(raw.txid))!.status).toEqual({ confirmed: false });
    expect(f.calls).toHaveLength(1);
  });
  it('treats confirmations 0 or an off-chain header (-1) as unconfirmed', async () => {
    const zero = node({ getrawtransaction: (_p, id) => rpcOk(verbose.replace('"confirmations": 3', '"confirmations": 0'), id) });
    expect((await zero.b.getTransaction(raw.txid))!.status.confirmed).toBe(false);
    const off = node({ getrawtransaction: (_p, id) => rpcOk(verbose, id), getblockheader: (_p, id) => rpcOk(hdr.replace('"confirmations": 3', '"confirmations": -1'), id) });
    expect((await off.b.getTransaction(raw.txid))!.status.confirmed).toBe(false);
  });
  it('-5 without txindex is UNSUPPORTED (not "missing"); -5 with txindex is null', async () => {
    const a = node({ getrawtransaction: () => rpcErr(-5, 'No such mempool transaction. Use -txindex to enable blockchain transaction queries. Use gettransaction for wallet transactions.') });
    await expect(a.b.getTransaction(raw.txid)).rejects.toMatchObject({ code: 'UNSUPPORTED', rpcCode: -5 });
    const c = node({ getrawtransaction: () => rpcErr(-5, 'No such mempool or blockchain transaction. Use gettransaction for wallet transactions.') });
    expect(await c.b.getTransaction(raw.txid)).toBeNull();
    expect(await c.b.getRawTransaction(raw.txid)).toBeNull();
    await expect(a.b.getRawTransaction(raw.txid)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
  it('other RPC errors propagate', async () => {
    const { b } = node({ getrawtransaction: () => rpcErr(-28, 'Loading block index...') });
    await expect(b.getTransaction(raw.txid)).rejects.toMatchObject({ code: 'HTTP', rpcCode: -28 });
  });
  it('rejects wrong txid, hex that does not hash to the txid, and malformed fields', async () => {
    await expect(full().b.getTransaction(raw.txid2)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const hexSwap = verbose.replace(raw.hex, raw.hex2);
    await expect(node({ getrawtransaction: (_p, id) => rpcOk(hexSwap, id) }).b.getTransaction(raw.txid)).rejects.toMatchObject({ code: 'BAD_RESPONSE', message: expect.stringMatching(/hash/) });
    const cases: [string, (t: any) => void][] = [
      ['vout not array', (t) => (t.vout = 'x')],
      ['n mismatch', (t) => (t.vout[0].n = 5)],
      ['missing scriptPubKey', (t) => delete t.vout[0].scriptPubKey],
      ['bad block hash', (t) => (t.blockhash = 'nope')],
      ['confirmations string', (t) => (t.confirmations = '3')],
      ['not an object', () => undefined],
    ];
    for (const [name, mutate] of cases) {
      const t = JSON.parse(verbose);
      mutate(t);
      const text = name === 'not an object' ? '"str"' : JSON.stringify(t).replace('"value":2.5', '"value":2.50000000');
      const { b } = node({ getrawtransaction: (_p, id) => rpcOk(text, id), getblockheader: (_p, id) => rpcOk(hdr, id) });
      await expect(b.getTransaction(raw.txid), name).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    }
  });
  it('multisig (several addresses) yields no single address; newer "address" field accepted', async () => {
    const t = verbose.replace(/"addresses": \[\s*"[^"]+"\s*\]/, '"addresses": ["Dx", "Dy"]');
    const out = (await node({ getrawtransaction: (_p, id) => rpcOk(t, id), getblockheader: (_p, id) => rpcOk(hdr, id) }).b.getTransaction(raw.txid))!.outputs[0]!;
    expect(out.address).toBeUndefined();
    const t2 = verbose.replace(/"addresses": \[\s*"[^"]+"\s*\]/, '"address": "Dsingle"');
    expect((await node({ getrawtransaction: (_p, id) => rpcOk(t2, id), getblockheader: (_p, id) => rpcOk(hdr, id) }).b.getTransaction(raw.txid))!.outputs[0]!.address).toBe('Dsingle');
  });
});

describe('Core amount handling', () => {
  const mkTx = (value: string) =>
    node({
      getrawtransaction: (_p, id) =>
        rpcOk(`{"txid":"${raw.txid}","vout":[{"value":${value},"n":0,"scriptPubKey":{"hex":"6a"}}]}`, id),
    });
  const koinu = async (value: string) => (await mkTx(value).b.getTransaction(raw.txid))!.outputs[0]!.valueKoinu;

  it.each<[string, bigint]>([
    ['0.00000000', 0n],
    ['0.00000001', 1n],
    ['0.10000000', 10_000_000n],
    ['0.20000000', 20_000_000n],
    ['0.30000000', 30_000_000n], // what 0.1 + 0.2 should be; the double would be 0.30000000000000004
    ['0.1', 10_000_000n],
    ['1.00000001', 100_000_001n],
    ['4.35000000', 435_000_000n], // 4.35 * 100 = 434.99999999999994 in doubles
    ['16.51000000', 1_651_000_000n],
    ['90071992.54740993', 9_007_199_254_740_993n], // beyond MAX_SAFE_INTEGER koinu: exact
    ['9999999999.99999999', 999_999_999_999_999_999n],
    ['10000000000.00000000', 1_000_000_000_000_000_000n], // MAX_MONEY
    ['1e-8', 1n],
  ])('value %s -> %s koinu', async (text, expected) => {
    expect(await koinu(text)).toBe(expected);
  });
  it('shows why parsing through JSON.parse is unsafe', () => {
    expect(Math.round(4.35 * 1e8)).toBe(435000000); // lucky
    expect(Math.round(90071992.54740993 * 1e8)).not.toBe(9_007_199_254_740_993); // lossy
  });
  it.each(['-0.5', '-0.00000001', '0.123456789', '10000000000.00000001', '92233720368.54775807', '1e400', '"1.0"', 'null', 'true', '1.', 'NaN'])('rejects value %s', async (text) => {
    await expect(koinu(text)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('sums of many exact outputs stay exact', async () => {
    const outs = Array.from({ length: 10 }, (_, n) => `{"value":0.1${'0'.repeat(7)},"n":${n},"scriptPubKey":{"hex":"6a"}}`).join(',');
    const { b } = node({ getrawtransaction: (_p, id) => rpcOk(`{"txid":"${raw.txid}","vout":[${outs}]}`, id) });
    const tx = (await b.getTransaction(raw.txid))!;
    expect(tx.outputs.reduce((s, o) => s + o.valueKoinu, 0n)).toBe(100_000_000n); // 10 x 0.1 DOGE = exactly 1 DOGE
  });
});

describe('getRawTransaction', () => {
  it('returns verified hex', async () => {
    const { f, b } = node({ getrawtransaction: (_p, id) => rpcOk(`"${raw.hex}"`, id) });
    expect(await b.getRawTransaction(raw.txid)).toBe(raw.hex);
    expect(body(f).params).toEqual([raw.txid, false]);
  });
  it('rejects hex for another txid, non-hex and non-strings', async () => {
    for (const r of [`"${raw.hex2}"`, '"zz"', '"abc"', '5', 'null', '{"hex":"00"}']) {
      const { b } = node({ getrawtransaction: (_p, id) => rpcOk(r, id) });
      await expect(b.getRawTransaction(raw.txid)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    }
  });
});

describe('broadcastTransaction', () => {
  it('sends sendrawtransaction and verifies the txid', async () => {
    const { f, b } = node({ sendrawtransaction: (_p, id) => rpcOk(`"${raw.txid}"`, id) });
    expect(await b.broadcastTransaction(raw.hex)).toBe(raw.txid);
    expect(body(f)).toMatchObject({ method: 'sendrawtransaction', params: [raw.hex] });
  });
  it.each([
    [-26, '64: dust'],
    [-26, '66: insufficient priority'],
    [-25, 'Missing inputs'],
    [-27, 'transaction already in block chain'],
    [-22, 'TX decode failed'],
  ])('RPC error %i -> REJECTED', async (code, msg) => {
    const { b } = node({ sendrawtransaction: () => rpcErr(code, msg) });
    await expect(b.broadcastTransaction(raw.hex)).rejects.toMatchObject({ code: 'REJECTED', rpcCode: code, message: expect.stringContaining(msg) });
  });
  it('other RPC errors stay HTTP; wrong txid from the node is BAD_RESPONSE', async () => {
    await expect(node({ sendrawtransaction: () => rpcErr(-28, 'Verifying blocks...') }).b.broadcastTransaction(raw.hex)).rejects.toMatchObject({ code: 'HTTP', rpcCode: -28 });
    await expect(node({ sendrawtransaction: (_p, id) => rpcOk(`"${raw.txid2}"`, id) }).b.broadcastTransaction(raw.hex)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    await expect(node({ sendrawtransaction: (_p, id) => rpcOk('null', id) }).b.broadcastTransaction(raw.hex)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
  it('rejects non-hex input without sending', async () => {
    const { f, b } = node({});
    await expect(b.broadcastTransaction('xyz')).rejects.toBeInstanceOf(TypeError);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('getFeeEstimates', () => {
  it('converts DOGE/kB (exact decimal text) to koinu/kB per target, skipping -1', async () => {
    const { f, b } = node({
      estimatesmartfee: (p, id) => rpcOk(p[0] === 1 ? '{"feerate":-1.00000000,"blocks":1}' : p[0] === 24 ? '{"feerate":0.00100001,"blocks":24}' : fixtureText('core-estimatesmartfee.json').trim(), id),
    });
    const e = await b.getFeeEstimates();
    expect(e.koinuPerKb).toEqual({ 2: 1_000_000n, 3: 1_000_000n, 6: 1_000_000n, 12: 1_000_000n, 24: 100_001n });
    expect(f.calls).toHaveLength(6);
  });
  it('honours custom targets and validates them and the reply', async () => {
    const { f, b } = node({ estimatesmartfee: (_p, id) => rpcOk('{"feerate":0.01,"blocks":3}', id) });
    expect(await b.getFeeEstimates({ targets: [3] })).toEqual({ koinuPerKb: { 3: 1_000_000n } });
    expect(f.calls).toHaveLength(1);
    await expect(b.getFeeEstimates({ targets: [0] })).rejects.toBeInstanceOf(RangeError);
    for (const r of ['{"feerate":"x"}', '{}', '[]', '{"feerate":0.123456789}']) {
      await expect(node({ estimatesmartfee: (_p, id) => rpcOk(r, id) }).b.getFeeEstimates({ targets: [2] })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    }
  });
});

describe('address queries are UNSUPPORTED (Core has no address index)', () => {
  it('flags capabilities and rejects with an explanation, without any request', async () => {
    const { f, b } = node({});
    expect(b.capabilities).toMatchObject({ getAddressUtxos: false, getAddressTransactions: false, getTransaction: true, getRawTransaction: true, broadcastTransaction: true, getTipHeight: true, getFeeEstimates: true });
    await expect(b.getAddressUtxos('D5ERdEN1gsouFSs7zsq7VYJxyWP6dP28H1')).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringMatching(/no address index/) });
    await expect(b.getAddressTransactions('D5ERdEN1gsouFSs7zsq7VYJxyWP6dP28H1')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(f).not.toHaveBeenCalled();
  });
});
