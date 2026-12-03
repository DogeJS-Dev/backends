import { BackendError } from './errors.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpResult {
  status: number;
  ok: boolean;
  text: string;
  /** Response headers a page may read (CORS-exposed ones only in a browser). Absent for hand-made results. */
  headers?: { get(name: string): string | null };
}

export interface RequestLimits {
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal | undefined;
}

export function resolveFetch(f: FetchLike | undefined): FetchLike {
  if (f) return f;
  return (input, init) => {
    if (typeof globalThis.fetch !== 'function') {
      throw new BackendError('UNSUPPORTED', 'No global fetch available: pass a fetch implementation in the backend options.');
    }
    return globalThis.fetch(input, init);
  };
}

/**
 * One HTTP exchange with a hard deadline covering headers AND body, an optional
 * caller signal, and a response size cap. Never includes the URL or headers in
 * error messages (they may contain credentials); `what` is a safe description.
 */
export async function httpRequest(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  limits: RequestLimits,
  what: string,
): Promise<HttpResult> {
  const controller = new AbortController();
  let timedOut = false;
  let aborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, limits.timeoutMs);
  const onCallerAbort = (): void => {
    aborted = true;
    controller.abort();
  };
  if (limits.signal) {
    if (limits.signal.aborted) {
      clearTimeout(timer);
      throw new BackendError('NETWORK', `${what}: aborted by caller.`);
    }
    limits.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  // Rejects when aborted, so we stop waiting even if the fetch implementation ignores the signal.
  const abortPromise = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => {
      reject(
        timedOut
          ? new BackendError('TIMEOUT', `${what}: no complete response within ${limits.timeoutMs} ms.`)
          : new BackendError('NETWORK', `${what}: aborted by caller.`),
      );
    });
  });
  abortPromise.catch(() => undefined);
  try {
    const work = (async (): Promise<HttpResult> => {
      let response: Response;
      try {
        response = await fetchImpl(url, { ...init, signal: controller.signal });
      } catch (e) {
        if (e instanceof BackendError) throw e;
        if (timedOut || aborted) throw e; // abortPromise reports it
        throw new BackendError('NETWORK', `${what}: network error (offline, DNS, TLS or CORS).`, { cause: e });
      }
      const declared = Number(response.headers?.get?.('content-length') ?? NaN);
      if (Number.isFinite(declared) && declared > limits.maxBytes) {
        throw new BackendError('BAD_RESPONSE', `${what}: response larger than the ${limits.maxBytes} byte limit.`);
      }
      let text: string;
      try {
        text = await response.text();
      } catch (e) {
        if (timedOut || aborted) throw e;
        throw new BackendError('NETWORK', `${what}: connection lost while reading the response.`, { cause: e });
      }
      if (text.length > limits.maxBytes) {
        throw new BackendError('BAD_RESPONSE', `${what}: response larger than the ${limits.maxBytes} byte limit.`);
      }
      return { status: response.status, ok: response.ok, text, ...(response.headers && typeof response.headers.get === 'function' ? { headers: response.headers } : {}) };
    })();
    work.catch(() => undefined);
    return await Promise.race([work, abortPromise]);
  } finally {
    clearTimeout(timer);
    limits.signal?.removeEventListener('abort', onCallerAbort);
  }
}

/** Short single-line excerpt of a server body for error messages (never HTML dumps, never credentials). */
export function excerpt(text: string, max = 120): string {
  return text.replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, max);
}

export function checkTimeout(v: number | undefined, fallback: number): number {
  const t = v ?? fallback;
  if (!Number.isFinite(t) || t <= 0) throw new RangeError('timeoutMs must be a positive number');
  return t;
}

export function parseBaseUrl(input: string, label: string): string {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    throw new TypeError(`${label}: not a valid absolute URL (you must supply the endpoint yourself; there is no default).`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new TypeError(`${label}: only http(s) URLs are supported.`);
  if (u.username || u.password) {
    throw new TypeError(`${label}: do not put credentials in the URL; pass them as options.`);
  }
  if (u.search || u.hash) throw new TypeError(`${label}: URL must not contain a query or fragment.`);
  return u.href.replace(/\/+$/, '');
}
