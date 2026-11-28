import { BackendError } from './errors.js';

/**
 * A JSON number kept as its exact source text. Dogecoin Core prints amounts as
 * JSON numbers with 8 decimals (`ValueFromAmount`, src/rpc/server.cpp:137 formats
 * "%d.%08d") and Esplora prints koinu as u64 numbers; `JSON.parse` would turn both
 * into IEEE doubles and silently lose precision. This parser keeps the text.
 */
export class RawNumber {
  constructor(readonly text: string) {}
}

/** A parsed JSON value. Numbers are kept as {@link RawNumber} so amounts are never rounded. */
export type JsonValue = null | boolean | string | RawNumber | JsonValue[] | { [key: string]: JsonValue };

const MAX_DEPTH = 64;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * Strict RFC 8259 parser. Differences from JSON.parse: numbers are {@link RawNumber};
 * duplicate object keys are rejected (ambiguous, a hostile server could use them to
 * show different things to different parsers); objects have a null prototype so a
 * `__proto__` key is plain data; nesting is limited to 64 levels.
 * Throws BackendError BAD_RESPONSE on any syntax problem (truncated body, HTML, ...).
 */
export function parseJsonExact(text: string): JsonValue {
  let i = 0;
  const fail = (msg: string): never => {
    throw new BackendError('BAD_RESPONSE', `Invalid JSON in response (${msg} at offset ${i}); body was truncated or not JSON.`);
  };
  const ws = (): void => {
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) i++;
      else break;
    }
  };
  const str = (): string => {
    i++; // opening quote
    let out = '';
    let start = i;
    for (;;) {
      if (i >= text.length) return fail('unterminated string');
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        out += text.slice(start, i);
        i++;
        return out;
      }
      if (c < 0x20) return fail('control character in string');
      if (c === 0x5c) {
        out += text.slice(start, i);
        const e = text[i + 1];
        i += 2;
        switch (e) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'u': {
            const hex = text.slice(i, i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) return fail('bad \\u escape');
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
            break;
          }
          default: return fail('bad escape');
        }
        start = i;
      } else i++;
    }
  };
  const value = (depth: number): JsonValue => {
    if (depth > MAX_DEPTH) return fail('nesting too deep');
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const obj: { [key: string]: JsonValue } = Object.create(null);
      ws();
      if (text[i] === '}') { i++; return obj; }
      for (;;) {
        ws();
        if (text[i] !== '"') return fail('expected object key');
        const key = str();
        if (key in obj) return fail(`duplicate key "${key.slice(0, 40)}"`);
        ws();
        if (text[i] !== ':') return fail('expected ":"');
        i++;
        obj[key] = value(depth + 1);
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return obj; }
        return fail('expected "," or "}"');
      }
    }
    if (c === '[') {
      i++;
      const arr: JsonValue[] = [];
      ws();
      if (text[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(value(depth + 1));
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return arr; }
        return fail('expected "," or "]"');
      }
    }
    if (c === '"') return str();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (m) {
      i += m[0].length;
      return new RawNumber(m[0]);
    }
    return fail('unexpected token');
  };
  const result = value(0);
  ws();
  if (i < text.length) fail('trailing data');
  return result;
}

/** Converts to plain JS values (numbers become IEEE doubles: lossy for amounts). */
export function toPlain(v: JsonValue): unknown {
  if (v instanceof RawNumber) return Number(v.text);
  if (Array.isArray(v)) return v.map(toPlain);
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) Object.defineProperty(out, k, { value: toPlain(v[k] as JsonValue), enumerable: true, writable: true, configurable: true });
    return out;
  }
  return v;
}
