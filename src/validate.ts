import { BackendError } from './errors.js';
import { RawNumber, type JsonValue } from './json.js';

export const KOINU_PER_DOGE = 100_000_000n;
/** Dogecoin Core's per-value sanity limit (src/amount.h MAX_MONEY = 10_000_000_000 * COIN), also used by `@dogejs/core`. */
export const MAX_MONEY = 10_000_000_000n * KOINU_PER_DOGE;

export type JsonObject = { [key: string]: JsonValue };

export function bad(path: string, expected: string): never {
  throw new BackendError('BAD_RESPONSE', `Unexpected response: ${path} must be ${expected}.`);
}

export function asObject(v: JsonValue | undefined, path: string): JsonObject {
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v) || v instanceof RawNumber) return bad(path, 'an object');
  return v as JsonObject;
}
export function asArray(v: JsonValue | undefined, path: string): JsonValue[] {
  if (!Array.isArray(v)) return bad(path, 'an array');
  return v;
}
export function asString(v: JsonValue | undefined, path: string, maxLength = 4096): string {
  if (typeof v !== 'string' || v.length > maxLength) return bad(path, 'a string');
  return v;
}
export function asBool(v: JsonValue | undefined, path: string): boolean {
  if (typeof v !== 'boolean') return bad(path, 'a boolean');
  return v;
}
/** Optional field: missing or null -> undefined. */
export function opt(o: JsonObject, key: string): JsonValue | undefined {
  const v = o[key];
  return v === null ? undefined : v;
}

/** Non-negative (or >= min) plain integer that fits Number.MAX_SAFE_INTEGER. Used for heights, indexes, times. */
export function asSafeInt(v: JsonValue | undefined, path: string, min = 0): number {
  if (!(v instanceof RawNumber) || !/^-?\d+$/.test(v.text)) return bad(path, 'an integer');
  const n = Number(v.text);
  if (!Number.isSafeInteger(n) || n < min) return bad(path, `an integer >= ${min} within the safe integer range`);
  return n;
}

/**
 * Integer koinu from a JSON number or digit string. Exact for any size (the raw
 * text is converted with BigInt, never through a double); rejects negatives,
 * fractions, exponents and values above MAX_MONEY.
 */
export function asKoinu(v: JsonValue | undefined, path: string): bigint {
  if (!(v instanceof RawNumber) || !/^\d{1,30}$/.test(v.text)) return bad(path, 'a non-negative integer koinu amount');
  const n = BigInt(v.text);
  if (n > MAX_MONEY) return bad(path, 'a koinu amount not above MAX_MONEY (10 billion DOGE)');
  return n;
}

const TXID = /^[0-9a-fA-F]{64}$/;
export function isTxid(s: unknown): s is string {
  return typeof s === 'string' && TXID.test(s);
}
export function asTxid(v: JsonValue | undefined, path: string): string {
  if (typeof v !== 'string' || !TXID.test(v)) return bad(path, 'a 64-character hex transaction/block id');
  return v.toLowerCase();
}
export function normalizeTxid(txid: string): string {
  if (!isTxid(txid)) throw new TypeError('txid must be 64 hex characters');
  return txid.toLowerCase();
}

export function isHex(s: string): boolean {
  return s.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(s);
}
export function asHex(v: JsonValue | undefined, path: string, maxBytes = 2_000_000): string {
  if (typeof v !== 'string' || v.length > maxBytes * 2 || !isHex(v)) return bad(path, 'an even-length hex string');
  return v.toLowerCase();
}

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{25,64}$/;
/** Light sanity check (Base58 alphabet and length) so an address can never alter the request path. No checksum: use `@dogejs/core` for that. */
export function assertAddress(address: string): void {
  if (typeof address !== 'string' || !ADDRESS.test(address)) throw new TypeError('address must be a Base58 Dogecoin address string');
}

/**
 * Converts a decimal text (digits, optional fraction, optional exponent) to an
 * integer scaled by 10^scale, using only string/BigInt arithmetic (no floating
 * point). mode "exact" rejects anything that is not exactly representable (more
 * than `scale` decimals); "floor" truncates. Rejects negatives and absurd sizes.
 */
export function decimalToScaled(text: string, scale: number, mode: 'exact' | 'floor', path: string): bigint {
  const m = /^(\d{1,30})(?:\.(\d{1,40}))?(?:[eE]([+-]?\d{1,3}))?$/.exec(text);
  if (!m) return bad(path, 'a non-negative decimal number');
  const intPart = m[1] as string;
  const fracPart = m[2] ?? '';
  const exp = m[3] === undefined ? 0 : parseInt(m[3], 10);
  if (Math.abs(exp) > 60) return bad(path, 'a number with a sane exponent');
  const digits = intPart + fracPart;
  const shift = scale + exp - fracPart.length; // multiply digits by 10^shift
  if (shift >= 0) return BigInt(digits) * 10n ** BigInt(shift);
  const cut = -shift;
  const padded = digits.padStart(cut + 1, '0');
  const keep = padded.slice(0, padded.length - cut);
  const dropped = padded.slice(padded.length - cut);
  if (mode === 'exact' && /[1-9]/.test(dropped)) return bad(path, `an amount with at most ${scale} decimals`);
  return BigInt(keep);
}

/** DOGE decimal JSON number (as Core prints it) -> koinu, exactly. Rejects > 8 decimals, negatives and > MAX_MONEY. */
export function asDogeAmount(v: JsonValue | undefined, path: string): bigint {
  if (!(v instanceof RawNumber)) return bad(path, 'a DOGE amount');
  const k = decimalToScaled(v.text, 8, 'exact', path);
  if (k > MAX_MONEY) return bad(path, 'an amount not above MAX_MONEY');
  return k;
}
