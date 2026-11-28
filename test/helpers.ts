import { readFileSync } from 'node:fs';
import { vi } from 'vitest';

export function fixtureText(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}
export function fixture<T = any>(name: string): T {
  return JSON.parse(fixtureText(name)) as T;
}

export interface Reply {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  /** Never answer (until aborted). */
  hang?: boolean;
  /** Reject like a network failure. */
  fail?: boolean;
  /** Ignore the abort signal when hanging. */
  ignoreSignal?: boolean;
}
export interface Call {
  url: string;
  init: RequestInit;
  path: string;
}

/** A mocked global fetch. `handler` returns the canned reply for each request. */
export function mockFetch(handler: (call: Call) => Reply | Promise<Reply>) {
  const calls: Call[] = [];
  const fn = vi.fn((url: string, init: RequestInit = {}) => {
    const call: Call = { url, init, path: new URL(url).pathname };
    calls.push(call);
    return (async () => {
      const r = await handler(call);
      if (r.fail) throw new TypeError('fetch failed');
      if (r.hang) {
        return new Promise<Response>((_res, rej) => {
          if (!r.ignoreSignal) init.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
        });
      }
      return new Response(r.body ?? '', { status: r.status ?? 200, headers: r.headers ?? {} });
    })();
  });
  return Object.assign(fn, { calls });
}

export const ADDR = 'D5ERdEN1gsouFSs7zsq7VYJxyWP6dP28H1';
export const OTHER = 'D74bC9ArmF6nzyGVzzHeWcHvsGkjphyRNE';
export const id = (n: number | string): string => (typeof n === 'number' ? n.toString(16).padStart(64, '0') : n.repeat(64).slice(0, 64));
