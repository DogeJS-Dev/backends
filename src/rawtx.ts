// Strict decoder for a serialized Dogecoin transaction (no segwit on Dogecoin): enough to read the
// outpoints, scripts and output values from raw hex that has already been hash-checked against its txid.
import { BackendError } from './errors.js';
import { bytesToHex, hexToBytes } from './sha256.js';

export interface RawInput {
  txid: string;
  vout: number;
  scriptSigHex: string;
  sequence: number;
}
export interface RawOutput {
  valueKoinu: bigint;
  scriptHex: string;
}
export interface RawTx {
  version: number;
  inputs: RawInput[];
  outputs: RawOutput[];
  locktime: number;
}

const fail = (what: string): never => {
  throw new BackendError('BAD_RESPONSE', `Raw transaction could not be decoded (${what}).`);
};

/** Decodes raw transaction hex. Throws BAD_RESPONSE when it is truncated, has trailing bytes or absurd counts. */
export function decodeRawTx(hex: string): RawTx {
  const b = hexToBytes(hex);
  let i = 0;
  const need = (n: number): void => {
    if (i + n > b.length) fail('truncated');
  };
  const u32 = (): number => {
    need(4);
    const v = ((b[i] as number) | ((b[i + 1] as number) << 8) | ((b[i + 2] as number) << 16) | ((b[i + 3] as number) << 24)) >>> 0;
    i += 4;
    return v;
  };
  const varint = (): number => {
    need(1);
    const first = b[i++] as number;
    if (first < 0xfd) return first;
    if (first === 0xfd) {
      need(2);
      const v = (b[i] as number) | ((b[i + 1] as number) << 8);
      i += 2;
      return v;
    }
    if (first === 0xfe) return u32();
    return fail('oversized count');
  };
  const bytes = (n: number): Uint8Array => {
    need(n);
    const out = b.subarray(i, i + n);
    i += n;
    return out;
  };
  const version = u32();
  const nIn = varint();
  if (nIn === 0 || nIn > 100_000) fail('input count');
  const inputs: RawInput[] = [];
  for (let k = 0; k < nIn; k++) {
    const prev = bytesToHex(Uint8Array.from(bytes(32)).reverse());
    const vout = u32();
    const scriptSigHex = bytesToHex(bytes(varint()));
    inputs.push({ txid: prev, vout, scriptSigHex, sequence: u32() });
  }
  const nOut = varint();
  if (nOut > 100_000) fail('output count');
  const outputs: RawOutput[] = [];
  for (let k = 0; k < nOut; k++) {
    need(8);
    let v = 0n;
    for (let j = 7; j >= 0; j--) v = (v << 8n) | BigInt(b[i + j] as number);
    i += 8;
    outputs.push({ valueKoinu: v, scriptHex: bytesToHex(bytes(varint())) });
  }
  const locktime = u32();
  if (i !== b.length) fail('trailing bytes');
  return { version, inputs, outputs, locktime };
}
