// Address <-> output script, derived locally so the public-service clients never have to trust an
// address, script or input owner that a service reports. Self-contained (this package has no
// dependencies); the tests cross-check every function against @dogejs/core.
import { sha256, bytesToHex, hexToBytes } from './sha256.js';

/*
 * Base58 version bytes, copied from Dogecoin Core src/chainparams.cpp:
 *   mainnet  PUBKEY_ADDRESS 30, SCRIPT_ADDRESS 22   (lines 167-168, CMainParams)
 *   testnet  PUBKEY_ADDRESS 113, SCRIPT_ADDRESS 196 (lines 327-328, CTestNetParams)
 *   regtest  PUBKEY_ADDRESS 111, SCRIPT_ADDRESS 196 (lines 472-473, CRegTestParams)
 */
export const ADDRESS_VERSIONS = {
  mainnet: { p2pkh: 30, p2sh: 22 },
  testnet: { p2pkh: 113, p2sh: 196 },
  regtest: { p2pkh: 111, p2sh: 196 },
} as const;
export type AddressNetwork = keyof typeof ADDRESS_VERSIONS;

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new TypeError('address must be Base58');
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== '1') break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

function base58Encode(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = '';
  while (n > 0n) {
    s = ALPHABET[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const x of b) {
    if (x !== 0) break;
    s = '1' + s;
  }
  return s;
}

const checksum = (payload: Uint8Array): Uint8Array => sha256(sha256(payload)).slice(0, 4);

/** Decoded address: network, type and the 20-byte hash. Throws TypeError for anything that is not a valid Dogecoin address. */
export function decodeAddress(address: string): { network: AddressNetwork | 'testnet-or-regtest'; type: 'p2pkh' | 'p2sh'; hash: Uint8Array } {
  if (typeof address !== 'string' || address.length < 25 || address.length > 40) throw new TypeError('address must be a Dogecoin address');
  const raw = base58Decode(address);
  if (raw.length !== 25) throw new TypeError('address has the wrong length');
  const payload = raw.slice(0, 21);
  const sum = checksum(payload);
  for (let i = 0; i < 4; i++) if (raw[21 + i] !== sum[i]) throw new TypeError('address checksum does not match');
  const v = payload[0] as number;
  const hash = payload.slice(1);
  if (v === ADDRESS_VERSIONS.mainnet.p2pkh) return { network: 'mainnet', type: 'p2pkh', hash };
  if (v === ADDRESS_VERSIONS.mainnet.p2sh) return { network: 'mainnet', type: 'p2sh', hash };
  if (v === ADDRESS_VERSIONS.testnet.p2pkh) return { network: 'testnet', type: 'p2pkh', hash };
  if (v === ADDRESS_VERSIONS.regtest.p2pkh) return { network: 'regtest', type: 'p2pkh', hash };
  if (v === ADDRESS_VERSIONS.testnet.p2sh) return { network: 'testnet-or-regtest', type: 'p2sh', hash };
  throw new TypeError('address version is not a Dogecoin one');
}

/** The output script (hex) that pays `address`, which must be a valid address of `network`. */
export function scriptHexForAddress(address: string, network: AddressNetwork): string {
  const d = decodeAddress(address);
  const ok = d.network === network || (d.network === 'testnet-or-regtest' && network !== 'mainnet');
  if (!ok) throw new TypeError(`address is not a ${network} address`);
  const h = bytesToHex(d.hash);
  return d.type === 'p2pkh' ? `76a914${h}88ac` : `a914${h}87`;
}

/** Address of a standard P2PKH or P2SH output script, or undefined for any other script. */
export function addressForScriptHex(scriptHex: string, network: AddressNetwork): string | undefined {
  const s = scriptHex.toLowerCase();
  let version: number;
  let h: string;
  if (/^76a914[0-9a-f]{40}88ac$/.test(s)) {
    version = ADDRESS_VERSIONS[network].p2pkh;
    h = s.slice(6, 46);
  } else if (/^a914[0-9a-f]{40}87$/.test(s)) {
    version = ADDRESS_VERSIONS[network].p2sh;
    h = s.slice(4, 44);
  } else return undefined;
  return encodeHashAddress(version, hexToBytes(h));
}

export function encodeHashAddress(version: number, hash: Uint8Array): string {
  const payload = new Uint8Array(21);
  payload[0] = version;
  payload.set(hash, 1);
  const full = new Uint8Array(25);
  full.set(payload);
  full.set(checksum(payload), 21);
  return base58Encode(full);
}

/* ---------------------------------------------------------------- RIPEMD-160 (for HASH160) */

const RL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8, 3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12, 1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2, 4, 0, 5, 9, 7, 12, 2, 10, 14, 1, 3, 8, 11, 6, 15, 13];
const RR = [5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12, 6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2, 15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13, 8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14, 12, 15, 10, 4, 1, 5, 8, 7, 6, 2, 13, 14, 0, 3, 9, 11];
const SL = [11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8, 7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12, 11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5, 11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12, 9, 15, 5, 11, 6, 8, 13, 12, 5, 12, 13, 14, 11, 8, 5, 6];
const SR = [8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6, 9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11, 9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5, 15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8, 8, 5, 12, 9, 12, 5, 14, 6, 8, 13, 6, 5, 15, 13, 11, 11];
const KL = [0x00000000, 0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xa953fd4e];
const KR = [0x50a28be6, 0x5c4dd124, 0x6d703ef3, 0x7a6d76e9, 0x00000000];

function f(j: number, x: number, y: number, z: number): number {
  if (j < 16) return x ^ y ^ z;
  if (j < 32) return (x & y) | (~x & z);
  if (j < 48) return (x | ~y) ^ z;
  if (j < 64) return (x & z) | (y & ~z);
  return x ^ (y | ~z);
}
const rotl = (x: number, n: number): number => (x << n) | (x >>> (32 - n));

export function ripemd160(data: Uint8Array): Uint8Array {
  const padded = new Uint8Array(((data.length + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, (data.length << 3) >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(data.length / 0x20000000), true);
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const x = new Array<number>(16);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) x[i] = view.getUint32(off + i * 4, true);
    let al = h0, bl = h1, cl = h2, dl = h3, el = h4;
    let ar = h0, br = h1, cr = h2, dr = h3, er = h4;
    for (let j = 0; j < 80; j++) {
      const r = j >> 4;
      let t = (al + f(j, bl, cl, dl) + (x[RL[j] as number] as number) + (KL[r] as number)) | 0;
      t = (rotl(t, SL[j] as number) + el) | 0;
      al = el; el = dl; dl = rotl(cl, 10); cl = bl; bl = t;
      t = (ar + f(79 - j, br, cr, dr) + (x[RR[j] as number] as number) + (KR[r] as number)) | 0;
      t = (rotl(t, SR[j] as number) + er) | 0;
      ar = er; er = dr; dr = rotl(cr, 10); cr = br; br = t;
    }
    const t = (h1 + cl + dr) | 0;
    h1 = (h2 + dl + er) | 0;
    h2 = (h3 + el + ar) | 0;
    h3 = (h4 + al + br) | 0;
    h4 = (h0 + bl + cr) | 0;
    h0 = t;
  }
  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4].forEach((v, i) => ov.setUint32(i * 4, v >>> 0, true));
  return out;
}

export const hash160 = (b: Uint8Array): Uint8Array => ripemd160(sha256(b));

/** Splits a script into its data pushes. Undefined if it contains anything but pushes or is malformed. */
export function scriptPushes(scriptHex: string): Uint8Array[] | undefined {
  const s = hexToBytes(scriptHex);
  const out: Uint8Array[] = [];
  let i = 0;
  while (i < s.length) {
    const op = s[i++] as number;
    let len: number;
    if (op === 0) len = 0;
    else if (op >= 1 && op <= 75) len = op;
    else if (op === 76) { if (i + 1 > s.length) return undefined; len = s[i] as number; i += 1; }
    else if (op === 77) { if (i + 2 > s.length) return undefined; len = (s[i] as number) | ((s[i + 1] as number) << 8); i += 2; }
    else return undefined;
    if (i + len > s.length) return undefined;
    out.push(s.slice(i, i + len));
    i += len;
  }
  return out;
}

/**
 * Who spent an input, derived from its scriptSig alone (no trust in the service):
 * - P2PKH spend `<sig> <pubkey>`: the pubkey is 33 bytes (02/03) or 65 bytes (04) -> P2PKH address of HASH160(pubkey);
 * - P2SH spend: pushes only, `OP_0 <sig>... <redeemScript>` (multisig form) -> P2SH address of HASH160(redeemScript).
 * Returns undefined when the script is neither form (then the input's owner is unknown, never guessed).
 */
export function inputAddress(scriptSigHex: string, network: AddressNetwork): string | undefined {
  const pushes = scriptPushes(scriptSigHex);
  if (!pushes || pushes.length < 2) return undefined;
  const last = pushes[pushes.length - 1] as Uint8Array;
  if (pushes.length === 2) {
    const sig = pushes[0] as Uint8Array;
    const isKey = (last.length === 33 && (last[0] === 2 || last[0] === 3)) || (last.length === 65 && last[0] === 4);
    if (isKey && sig.length >= 9 && sig[0] === 0x30) return encodeHashAddress(ADDRESS_VERSIONS[network].p2pkh, hash160(last));
  }
  // Multisig-style P2SH spend: leading OP_0 (empty push), signatures, then the redeem script.
  if ((pushes[0] as Uint8Array).length === 0 && last.length > 0) return encodeHashAddress(ADDRESS_VERSIONS[network].p2sh, hash160(last));
  return undefined;
}
