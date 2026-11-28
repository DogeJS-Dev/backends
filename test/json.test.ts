import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { parseJsonExact, RawNumber, toPlain } from '../src/json';
import { sha256, txidOfRawHex, hexToBytes, bytesToHex } from '../src/sha256';
import { asDogeAmount, asKoinu, asSafeInt, decimalToScaled, MAX_MONEY } from '../src/validate';
import { fixture } from './helpers';

describe('parseJsonExact', () => {
  it('keeps number text exactly', () => {
    const v = parseJsonExact('{"a":0.30000000,"b":9007199254740993,"c":[1e-3,-0]}') as any;
    expect(v.a).toBeInstanceOf(RawNumber);
    expect(v.a.text).toBe('0.30000000');
    expect(v.b.text).toBe('9007199254740993');
    expect(v.c[0].text).toBe('1e-3');
  });
  it('parses strings, escapes, literals and nesting', () => {
    expect(parseJsonExact('"a\\n\\u0041\\"x"')).toBe('a\nA"x');
    expect(parseJsonExact(' [true,false,null,{} ,[]] ')).toEqual([true, false, null, {}, []]);
  });
  it.each([
    '', '{', '{"a":1', '[1,2', '"abc', '<html><body>502 Bad Gateway</body></html>', '{"a":1}x', '{"a":1,}', '[1,]', '01', '1.', '.5', '+1', 'NaN',
    'tru', '{"a" 1}', '{a:1}', '"\\x"', '"\\u12"', '"a\u0001b"', "{'a':1}",
  ])('rejects %j as BAD_RESPONSE', (text) => {
    expect(() => parseJsonExact(text)).toThrow(expect.objectContaining({ code: 'BAD_RESPONSE' }));
  });
  it('rejects duplicate keys', () => {
    expect(() => parseJsonExact('{"a":1,"a":2}')).toThrow(/duplicate/);
  });
  it('treats __proto__ as plain data and does not pollute', () => {
    const v = parseJsonExact('{"__proto__":{"polluted":true}}') as any;
    expect(Object.keys(v)).toEqual(['__proto__']);
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(v)).toBeNull();
  });
  it('limits nesting depth', () => {
    expect(() => parseJsonExact('['.repeat(100) + ']'.repeat(100))).toThrow(/too deep/);
    expect(() => parseJsonExact('['.repeat(60) + ']'.repeat(60))).not.toThrow();
  });
  it('toPlain converts numbers to doubles', () => {
    expect(toPlain(parseJsonExact('{"a":[1,2.5],"b":"x"}'))).toEqual({ a: [1, 2.5], b: 'x' });
  });
});

describe('decimal and amount conversion', () => {
  it('0.1 + 0.2 style values are exact', () => {
    expect(decimalToScaled('0.1', 8, 'exact', 'x')).toBe(10_000_000n);
    expect(decimalToScaled('0.2', 8, 'exact', 'x')).toBe(20_000_000n);
    expect(decimalToScaled('0.30000000', 8, 'exact', 'x')).toBe(30_000_000n);
    expect(decimalToScaled('0.1', 8, 'exact', 'x') + decimalToScaled('0.2', 8, 'exact', 'x')).toBe(30_000_000n);
    // the double 0.1+0.2 would be 0.30000000000000004
    expect(decimalToScaled('1.00000001', 8, 'exact', 'x')).toBe(100_000_001n);
  });
  it('handles 8 decimals, integers, leading zeros, big totals', () => {
    expect(decimalToScaled('0.00000001', 8, 'exact', 'x')).toBe(1n);
    expect(decimalToScaled('12345', 8, 'exact', 'x')).toBe(1_234_500_000_000n);
    expect(decimalToScaled('0000.50', 8, 'exact', 'x')).toBe(50_000_000n);
    expect(decimalToScaled('9999999999.99999999', 8, 'exact', 'x')).toBe(MAX_MONEY - 1n);
  });
  it('exact mode rejects more than 8 decimals, floor mode truncates', () => {
    expect(() => decimalToScaled('0.123456789', 8, 'exact', 'x')).toThrow(/at most 8 decimals/);
    expect(decimalToScaled('0.123456789', 8, 'floor', 'x')).toBe(12_345_678n);
  });
  it('supports exponents within bounds', () => {
    expect(decimalToScaled('1e-8', 8, 'exact', 'x')).toBe(1n);
    expect(decimalToScaled('1.5e2', 8, 'exact', 'x')).toBe(15_000_000_000n);
    expect(decimalToScaled('1e-3', 3, 'floor', 'x')).toBe(1n);
    expect(() => decimalToScaled('1e400', 8, 'exact', 'x')).toThrow();
    expect(() => decimalToScaled('1e-70', 8, 'floor', 'x')).toThrow();
  });
  it.each(['-1', '+1', '', '.5', '1.', 'abc', '1,5', ' 1', '0x10', '1e', 'Infinity', '1'.repeat(40)])('rejects %j', (t) => {
    expect(() => decimalToScaled(t, 8, 'exact', 'x')).toThrow(expect.objectContaining({ code: 'BAD_RESPONSE' }));
  });
  it('asDogeAmount enforces MAX_MONEY and number type', () => {
    expect(asDogeAmount(new RawNumber('10000000000.00000000'), 'v')).toBe(MAX_MONEY);
    expect(() => asDogeAmount(new RawNumber('10000000000.00000001'), 'v')).toThrow(/MAX_MONEY/);
    expect(() => asDogeAmount('1.0' as any, 'v')).toThrow();
    expect(() => asDogeAmount(new RawNumber('-0.5'), 'v')).toThrow();
  });
  it('asKoinu is exact beyond MAX_SAFE_INTEGER and rejects bad values', () => {
    expect(asKoinu(new RawNumber('9007199254740993'), 'v')).toBe(9007199254740993n);
    expect(asKoinu(new RawNumber('0'), 'v')).toBe(0n);
    for (const t of ['-1', '1.5', '1e3', '1.0', '1000000000000000000000'] ) expect(() => asKoinu(new RawNumber(t), 'v')).toThrow(/BAD|must be/);
    expect(() => asKoinu('5' as any, 'v')).toThrow();
    expect(() => asKoinu(null, 'v')).toThrow();
  });
  it('asSafeInt rejects unsafe, negative and fractional', () => {
    expect(asSafeInt(new RawNumber('5000000'), 'v')).toBe(5_000_000);
    for (const t of ['9007199254740993', '-1', '1.5', '1e2']) expect(() => asSafeInt(new RawNumber(t), 'v')).toThrow();
  });
});

describe('sha256 / txid', () => {
  it('matches node:crypto on assorted lengths', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 5000]) {
      const data = new Uint8Array(n).map((_, i) => (i * 31 + n) & 0xff);
      expect(bytesToHex(sha256(data))).toBe(createHash('sha256').update(data).digest('hex'));
    }
    expect(bytesToHex(sha256(new TextEncoder().encode('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('txidOfRawHex is the byte-reversed double sha256 (fixture built independently with Python hashlib)', () => {
    const f = fixture('raw-tx.json');
    expect(txidOfRawHex(f.hex)).toBe(f.txid);
    expect(txidOfRawHex(f.hex2)).toBe(f.txid2);
    expect(bytesToHex(hexToBytes('00ff10'))).toBe('00ff10');
  });
});
