// A fake of the two free public services, speaking the response shapes captured from the real
// BlockCypher and Blockchair APIs on 2026-11-28 (field names and nesting exactly as captured; see
// test/fixtures/bc-*.json and bchair-*.json). Used by the unit tests (through a mocked fetch) and by
// the wallet's end-to-end test (wallet/e2e/fake-public-server.mjs wraps it in an HTTP server).
// Plain JavaScript so Node can run it without a build. Test code only: never shipped.
import { createHash } from 'node:crypto';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const sha = (b) => createHash('sha256').update(b).digest();
const dsha = (b) => sha(sha(b));
export const hash160 = (b) => createHash('ripemd160').update(sha(b)).digest();
export const txidOf = (hex) => Buffer.from(dsha(Buffer.from(hex, 'hex'))).reverse().toString('hex');

function b58(buf) {
  let n = BigInt('0x' + (buf.toString('hex') || '0'));
  let s = '';
  while (n > 0n) {
    s = ALPHABET[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const x of buf) {
    if (x !== 0) break;
    s = '1' + s;
  }
  return s;
}
function unb58(s) {
  let n = 0n;
  for (const c of s) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new Error('bad base58');
    n = n * 58n + BigInt(v);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  let out = Buffer.from(hex, 'hex');
  for (const c of s) {
    if (c !== '1') break;
    out = Buffer.concat([Buffer.from([0]), out]);
  }
  return out;
}
export function addressOfHash(version, h) {
  const p = Buffer.concat([Buffer.from([version]), h]);
  return b58(Buffer.concat([p, dsha(p).subarray(0, 4)]));
}
/** Mainnet P2PKH (version 30) / P2SH (22) script for an address; null when it is not one. */
export function scriptOf(address) {
  try {
    const raw = unb58(address);
    if (raw.length !== 25) return null;
    if (!dsha(raw.subarray(0, 21)).subarray(0, 4).equals(raw.subarray(21))) return null;
    const h = raw.subarray(1, 21).toString('hex');
    if (raw[0] === 30) return `76a914${h}88ac`;
    if (raw[0] === 22) return `a914${h}87`;
    return null;
  } catch {
    return null;
  }
}
export function addressOfScript(script) {
  if (/^76a914[0-9a-f]{40}88ac$/.test(script)) return addressOfHash(30, Buffer.from(script.slice(6, 46), 'hex'));
  if (/^a914[0-9a-f]{40}87$/.test(script)) return addressOfHash(22, Buffer.from(script.slice(4, 44), 'hex'));
  return null;
}
export const p2pkhAddressOfPubkey = (pubHex) => addressOfHash(30, hash160(Buffer.from(pubHex, 'hex')));

/* ------------------------------------------------------------ raw transactions */

const le32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b.toString('hex');
};
const le64 = (v) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(v));
  return b.toString('hex');
};
const varint = (n) => (n < 0xfd ? n.toString(16).padStart(2, '0') : 'fd' + Buffer.from([n & 0xff, n >> 8]).toString('hex'));
const push = (hex) => varint(hex.length / 2) + hex;

/** A throwaway public key (33 bytes, 02-prefixed) from a label: test data only. */
export const fakePubkey = (label) => '02' + sha(Buffer.from(String(label))).toString('hex');

/**
 * Builds a raw transaction. inputs: [{txid, vout, pubkey?|scriptSig?}] (the signature is filler: nothing
 * here verifies it); outputs: [{address|script, value}].
 */
export function makeTx({ inputs, outputs, locktime = 0, version = 1 }) {
  let hex = le32(version) + varint(inputs.length);
  for (const i of inputs) {
    const sig = i.scriptSig ?? push('30' + sha(Buffer.from(`${i.txid}:${i.vout}`)).toString('hex').repeat(2).slice(0, 140)) + push(i.pubkey ?? fakePubkey(i.txid));
    hex += Buffer.from(i.txid, 'hex').reverse().toString('hex') + le32(i.vout) + varint(sig.length / 2) + sig + le32(i.sequence ?? 0xffffffff);
  }
  hex += varint(outputs.length);
  for (const o of outputs) {
    const s = o.script ?? scriptOf(o.address);
    if (!s) throw new Error(`no script for ${o.address}`);
    hex += le64(o.value) + varint(s.length / 2) + s;
  }
  return hex + le32(locktime);
}

export function decodeTx(hex) {
  const b = Buffer.from(hex, 'hex');
  let i = 0;
  const u32 = () => {
    const v = b.readUInt32LE(i);
    i += 4;
    return v;
  };
  const vi = () => {
    const f = b[i++];
    if (f < 0xfd) return f;
    if (f === 0xfd) {
      const v = b.readUInt16LE(i);
      i += 2;
      return v;
    }
    return u32();
  };
  const version = u32();
  const inputs = [];
  for (let n = vi(); n > 0; n--) {
    const txid = Buffer.from(b.subarray(i, i + 32)).reverse().toString('hex');
    i += 32;
    const vout = u32();
    const len = vi();
    const scriptSig = b.subarray(i, i + len).toString('hex');
    i += len;
    inputs.push({ txid, vout, scriptSig, sequence: u32() });
  }
  const outputs = [];
  for (let n = vi(); n > 0; n--) {
    const value = b.readBigUInt64LE(i);
    i += 8;
    const len = vi();
    outputs.push({ value, script: b.subarray(i, i + len).toString('hex') });
    i += len;
  }
  const locktime = u32();
  if (i !== b.length) throw new Error('trailing bytes');
  return { version, inputs, outputs, locktime };
}

/** Owner of an input from its scriptSig `<sig> <pubkey>` (P2PKH only, which is all the wallet makes). */
function ownerOfScriptSig(scriptSig) {
  const b = Buffer.from(scriptSig, 'hex');
  const pushes = [];
  let i = 0;
  while (i < b.length) {
    const op = b[i++];
    if (op < 1 || op > 75) return null;
    pushes.push(b.subarray(i, i + op));
    i += op;
  }
  if (pushes.length !== 2) return null;
  const key = pushes[1];
  if (!(key.length === 33 && (key[0] === 2 || key[0] === 3))) return null;
  return addressOfHash(30, hash160(key));
}

/** JSON with bigint values written as plain JSON numbers (what the services do; above 2^53 too). */
export function toJson(v) {
  const marks = [];
  const s = JSON.stringify(v, (_k, x) => {
    if (typeof x === 'bigint') {
      marks.push(x.toString());
      return `__BIG${marks.length - 1}__`;
    }
    return x;
  });
  return s.replace(/"__BIG(\d+)__"/g, (_m, k) => marks[Number(k)]);
}

const iso = (sec) => new Date(sec * 1000).toISOString().replace(/\.000Z$/, 'Z');
const blockHash = (h) => sha(Buffer.from(`fake-doge-block-${h}`)).toString('hex');

/**
 * The fake chain. `tamper` switches make one service lie in one specific way (tests of the refusals).
 */
export function createFakePublic(opts = {}) {
  const state = {
    height: opts.height ?? 6476547,
    time: opts.time ?? 1_795_000_000,
    /** txid -> { hex, d, height (null = mempool), time } */
    txs: new Map(),
    counts: { blockcypher: 0, blockchair: 0 },
    log: [],
    tamper: {},
    /** Set of txids Blockchair claims not to know. */
    blockchairMissing: new Set(),
    /** Answer every BlockCypher request with 429. */
    bc429: false,
    blockchairDown: false,
    pushes: [],
  };

  const confirmations = (t) => (t.height === null ? 0 : state.height - t.height + 1);

  function addTx(hex, { height = state.height, time } = {}) {
    const d = decodeTx(hex);
    const txid = txidOf(hex);
    state.txs.set(txid, { hex, d, height, time: time ?? state.time - (state.height - (height ?? state.height)) * 60 });
    return txid;
  }
  /** A payment from outside to `address` (the funding input points at an unknown transaction). */
  function fund(address, value, { height = state.height, extra = [] } = {}) {
    const src = sha(Buffer.from(`funding-${state.txs.size}-${address}-${value}`)).toString('hex');
    return addTx(makeTx({ inputs: [{ txid: src, vout: 0, pubkey: fakePubkey(`payer-${state.txs.size}`) }], outputs: [{ address, value: BigInt(value) }, ...extra] }), { height });
  }
  function mine(n = 1) {
    for (let k = 0; k < n; k++) {
      state.height++;
      state.time += 60;
      for (const t of state.txs.values()) if (t.height === null) {
        t.height = state.height;
        t.time = state.time;
      }
    }
  }

  const prevValue = (inp) => state.txs.get(inp.txid)?.d.outputs[inp.vout]?.value;
  const inputOwner = (inp) => {
    const prev = state.txs.get(inp.txid)?.d.outputs[inp.vout];
    return (prev && addressOfScript(prev.script)) || ownerOfScriptSig(inp.scriptSig);
  };
  const spentBy = (txid, vout) => {
    for (const [id, t] of state.txs) if (t.d.inputs.some((i) => i.txid === txid && i.vout === vout)) return id;
    return null;
  };
  const touching = (address, script) =>
    [...state.txs.entries()]
      .filter(([, t]) => t.d.outputs.some((o) => o.script === script) || t.d.inputs.some((i) => inputOwner(i) === address))
      .sort(([, a], [, b]) => (a.height === null ? -1 : b.height === null ? 1 : b.height - a.height));

  function totals(address, script) {
    let received = 0n, sent = 0n, unconf = 0n, nTx = 0, unTx = 0;
    for (const [, t] of touching(address, script)) {
      let delta = 0n;
      for (const o of t.d.outputs) if (o.script === script) delta += o.value;
      let out = 0n;
      for (const i of t.d.inputs) if (inputOwner(i) === address) out += prevValue(i) ?? 0n;
      if (t.height === null) {
        unconf += delta - out;
        unTx++;
      } else {
        received += delta;
        sent += out;
        nTx++;
      }
    }
    return { received, sent, balance: received - sent, unconf, nTx, unTx };
  }

  function envelope(address, script) {
    const t = totals(address, script);
    let balance = t.balance;
    if (state.tamper.balanceDelta) balance += BigInt(state.tamper.balanceDelta);
    return {
      address: state.tamper.wrongAddress ? state.tamper.wrongAddress : address,
      total_received: t.received,
      total_sent: t.sent,
      balance,
      unconfirmed_balance: t.unconf,
      final_balance: balance + t.unconf,
      n_tx: t.nTx,
      unconfirmed_n_tx: t.unTx,
      final_n_tx: t.nTx + t.unTx,
    };
  }

  function txJson(txid, t, includeHex) {
    const conf = confirmations(t);
    const outTotal = t.d.outputs.reduce((s, o) => s + o.value, 0n);
    const ins = t.d.inputs.map((i, k) => {
      // A funding input points at a transaction this fake does not hold: give it a value that pays the outputs plus 0.001 DOGE.
      const pv = prevValue(i) ?? (k === 0 ? outTotal + 100_000n : 0n);
      const owner = inputOwner(i);
      return {
        prev_hash: i.txid,
        output_index: i.vout,
        script: i.scriptSig,
        output_value: pv,
        sequence: i.sequence,
        addresses: owner ? [owner] : [],
        script_type: 'pay-to-pubkey-hash',
        age: t.height ?? state.height,
      };
    });
    const outs = t.d.outputs.map((o, k) => {
      const a = addressOfScript(o.script);
      const by = spentBy(txid, k);
      return { value: o.value, script: o.script, ...(by ? { spent_by: by } : {}), addresses: a ? [a] : null, script_type: a ? 'pay-to-pubkey-hash' : 'null-data' };
    });
    if (state.tamper.outputValueDelta && outs[0]) outs[0].value += BigInt(state.tamper.outputValueDelta);
    const total = t.d.outputs.reduce((s, o) => s + o.value, 0n);
    const inSum = ins.reduce((s, i) => s + BigInt(i.output_value), 0n);
    let hex = t.hex;
    if (state.tamper.flipHex) hex = hex.slice(0, -2) + (hex.endsWith('00') ? '01' : '00');
    return {
      ...(t.height !== null ? { block_hash: blockHash(t.height) } : {}),
      block_height: t.height ?? -1,
      block_index: t.height !== null ? 1 : -1,
      hash: state.tamper.wrongTxid ? state.tamper.wrongTxid : txid,
      ...(includeHex ? { hex } : {}),
      addresses: [...new Set([...ins.flatMap((i) => i.addresses), ...outs.flatMap((o) => o.addresses ?? [])])],
      total,
      fees: inSum - total,
      size: t.hex.length / 2,
      preference: 'low',
      ...(t.height !== null ? { confirmed: iso(t.time) } : {}),
      received: iso(t.time),
      ver: t.d.version,
      lock_time: t.d.locktime,
      double_spend: false,
      vin_sz: ins.length,
      vout_sz: outs.length,
      confirmations: conf,
      ...(conf > 0 ? { confidence: 1 } : {}),
      inputs: ins,
      outputs: outs,
    };
  }

  function utxoRefs(address, script) {
    const refs = [];
    for (const [txid, t] of touching(address, script)) {
      t.d.outputs.forEach((o, k) => {
        if (o.script !== script || spentBy(txid, k)) return;
        const conf = confirmations(t);
        const ref = {
          tx_hash: txid,
          block_height: t.height ?? -1,
          tx_input_n: -1,
          tx_output_n: k,
          value: o.value,
          ref_balance: 0n,
          spent: false,
          confirmations: conf,
          ...(t.height !== null ? { confirmed: iso(t.time) } : { received: iso(t.time) }),
          double_spend: false,
          script: state.tamper.utxoScript ?? o.script,
        };
        if (state.tamper.utxoValueDelta) ref.value += BigInt(state.tamper.utxoValueDelta);
        refs.push(ref);
      });
    }
    return refs;
  }

  function reply(status, body) {
    return { status, body: typeof body === 'string' ? body : toJson(body) };
  }

  /** BlockCypher: path below /v1/doge/main. */
  function blockcypher(method, pathAndQuery, bodyText) {
    state.counts.blockcypher++;
    state.log.push(`BC ${method} ${pathAndQuery}`);
    if (state.bc429) return reply(429, { error: 'Limits reached.' });
    const u = new URL('http://x' + pathAndQuery);
    const p = u.pathname.replace(/\/+$/, '') || '/';
    const q = u.searchParams;
    if (method === 'POST' && p === '/txs/push') {
      let hex;
      try {
        hex = JSON.parse(bodyText).tx;
        const d = decodeTx(hex);
        for (const i of d.inputs) {
          const prev = state.txs.get(i.txid);
          if (!prev || !prev.d.outputs[i.vout]) return reply(400, { error: 'Error validating transaction: Transaction missing input or output..' });
          if (spentBy(i.txid, i.vout)) return reply(400, { error: `Error validating transaction: Transaction ${txidOf(hex)} referenced by input 0 of ${i.txid} has already been spent..` });
        }
      } catch {
        return reply(400, { error: 'Error validating transaction: Transaction missing input or output..' });
      }
      const txid = txidOf(hex);
      state.pushes.push(hex);
      state.txs.set(txid, { hex, d: decodeTx(hex), height: null, time: state.time });
      const t = state.txs.get(txid);
      const answer = txJson(txid, t, false);
      if (state.tamper.pushTxid) answer.hash = state.tamper.pushTxid;
      return reply(201, { tx: answer });
    }
    if (method !== 'GET') return reply(405, { error: 'method not allowed' });
    if (p === '/') return reply(200, { name: 'DOGE.main', height: state.height, hash: state.tamper.tipHash ?? blockHash(state.height), time: iso(state.time), previous_hash: blockHash(state.height - 1) });
    let m = /^\/addrs\/([^/]+)\/balance$/.exec(p);
    if (m) {
      const list = decodeURIComponent(m[1]).split(';');
      const out = [];
      for (const a of list) {
        const s = scriptOf(a);
        if (!s) return reply(404, { error: `Wallet ${a} not found` });
        out.push(envelope(a, s));
      }
      return reply(200, list.length === 1 ? out[0] : out);
    }
    m = /^\/addrs\/([^/;]+)(\/full)?$/.exec(p);
    if (m) {
      const a = decodeURIComponent(m[1]);
      const s = scriptOf(a);
      if (!s) return reply(404, { error: `Wallet ${a} not found` });
      const limit = Math.min(Number(q.get('limit') ?? (m[2] ? 10 : 200)), m[2] ? 50 : 2000);
      const before = q.has('before') ? Number(q.get('before')) : Infinity;
      if (m[2]) {
        const all = touching(a, s).filter(([, t]) => t.height === null || t.height < before);
        const page = all.slice(0, limit);
        const txs = page.map(([id, t]) => txJson(id, t, q.get('includeHex') === 'true'));
        if (state.tamper.foreignTx) txs.push(state.tamper.foreignTx);
        const body = { ...envelope(a, s), txs, ...(all.length > limit || state.tamper.hasMoreForever ? { hasMore: true } : {}) };
        if (state.tamper.dropHistory) body.txs = body.txs.slice(0, -1);
        return reply(200, body);
      }
      const refs = utxoRefs(a, s);
      const conf = refs.filter((r) => r.block_height >= 0 && r.block_height < before);
      const pend = before === Infinity ? refs.filter((r) => r.block_height < 0) : [];
      const page = conf.slice(0, limit);
      return reply(200, {
        ...envelope(a, s),
        txrefs: page,
        ...(pend.length ? { unconfirmed_txrefs: pend } : {}),
        ...(conf.length > limit ? { hasMore: true } : {}),
        tx_url: 'https://api.blockcypher.com/v1/doge/main/txs/',
      });
    }
    m = /^\/txs\/([0-9a-f]{64})$/.exec(p);
    if (m) {
      const t = state.txs.get(m[1]);
      if (!t) return reply(404, { error: `Transaction ${m[1]} not found.` });
      return reply(200, txJson(m[1], t, q.get('includeHex') === 'true'));
    }
    return reply(404, { error: 'not found' });
  }

  /** Blockchair: path below /dogecoin. */
  function blockchair(method, pathAndQuery) {
    state.counts.blockchair++;
    state.log.push(`BCH ${method} ${pathAndQuery}`);
    if (state.blockchairDown) return reply(503, 'Service unavailable');
    const p = new URL('http://x' + pathAndQuery).pathname;
    const ctx = { code: 200, source: 'R', state: state.height, cache: { live: true } };
    if (p === '/stats') {
      return reply(200, { data: { blocks: state.height + 1, transactions: 1n, best_block_height: state.height + (state.tamper.blockchairTipOffset ?? 0), best_block_hash: state.tamper.blockchairTipHash ?? blockHash(state.height + (state.tamper.blockchairTipOffset ?? 0)), circulation: 15_000_000_000_000_000_000n }, context: ctx });
    }
    const m = /^\/raw\/transaction\/([0-9a-f]{64})$/.exec(p);
    if (m) {
      const t = state.txs.get(m[1]);
      if (!t || state.blockchairMissing.has(m[1])) return reply(404, { data: [], context: { ...ctx, code: 404 } });
      return reply(200, { data: { [m[1]]: { raw_transaction: state.tamper.blockchairHex ?? t.hex, decoded_raw_transaction: { txid: m[1], version: t.d.version } } }, context: ctx });
    }
    return reply(404, { data: [], context: { ...ctx, code: 404 } });
  }

  /** A fetch() for tests: routes by URL prefix. */
  function fetchFn(bcBase = 'https://api.blockcypher.com/v1/doge/main', chBase = 'https://api.blockchair.com/dogecoin') {
    return async (url, init = {}) => {
      const method = init.method ?? 'GET';
      let r;
      if (url.startsWith(bcBase)) r = blockcypher(method, url.slice(bcBase.length) || '/', init.body);
      else if (url.startsWith(chBase)) r = blockchair(method, url.slice(chBase.length));
      else throw new TypeError('fetch failed');
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } });
    };
  }

  return { state, addTx, fund, mine, blockcypher, blockchair, fetch: fetchFn, txJson: (id) => txJson(id, state.txs.get(id), true) };
}
