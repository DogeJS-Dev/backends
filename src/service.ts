import { BackendError } from './errors.js';
import { checkTimeout, httpRequest, resolveFetch, type FetchLike, type HttpResult } from './http.js';
import { RequestBudget, type BudgetStore, type BudgetWindow } from './budget.js';

/** Settings shared by the free public-service clients ({@link BlockCypherBackend}, {@link BlockchairBackend}). */
export interface PublicServiceClientOptions {
  /** Base URL. Default: the service's public mainnet API. Tests and proxies may point it elsewhere. */
  baseUrl?: string;
  /** Per-request deadline covering headers and body. Default 15000. */
  timeoutMs?: number;
  /** Largest accepted response body (characters). Default 4 MiB. */
  maxResponseBytes?: number;
  /** The request budget. Default: a new one with the service's free limits and `budgetStore`. */
  budget?: RequestBudget;
  /** Where the default budget keeps its counts (for example localStorage). Ignored when `budget` is given. */
  budgetStore?: BudgetStore;
  /** Limits of the default budget. Default: the service's published free limits. */
  limits?: readonly BudgetWindow[];
  /** How long identical reads are answered from memory (ms). Default 20000. 0 turns the cache off (requests in flight are still shared). */
  cacheMs?: number;
  /** Custom fetch (tests, proxies). Defaults to global fetch. */
  fetch?: FetchLike;
  /** Label used in errors. */
  name?: string;
  /** Clock (tests). */
  now?: () => number;
}

/** Seconds of a readable `Retry-After` header (delta-seconds form only), or undefined. */
export function retryAfterSeconds(r: HttpResult): number | undefined {
  const v = r.headers?.get('retry-after');
  if (v === null || v === undefined || !/^\s*\d{1,6}\s*$/.test(v)) return undefined;
  return Number(v);
}

interface Entry {
  at: number;
  ttl: number;
  p: Promise<HttpResult>;
}

/**
 * HTTP for a free, rate-limited JSON service: every request first takes a slot from the budget
 * (or fails with RATE_LIMITED and is not sent), identical GETs in flight are shared, and answers
 * are reused for a short time so that several screens asking the same thing cost one request.
 * HTTP 429 pauses the budget and fails with RATE_LIMITED.
 */
export class ServiceClient {
  readonly base: string;
  readonly budget: RequestBudget;
  readonly name: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, Entry>();
  /** Called with every HTTP answer before it is judged (a service client reads its limit headers here). */
  observe: ((r: HttpResult) => void) | undefined;
  /** Requests actually sent (not answered from the cache). For tests and the "requests used" display. */
  sent = 0;

  constructor(o: PublicServiceClientOptions, defaults: { baseUrl: string; limits: readonly BudgetWindow[]; name: string }) {
    const base = o.baseUrl ?? defaults.baseUrl;
    let u: URL;
    try {
      u = new URL(base);
    } catch {
      throw new TypeError(`${defaults.name}: baseUrl is not a valid absolute URL.`);
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new TypeError(`${defaults.name}: only http(s) URLs are supported.`);
    if (u.username || u.password || u.search || u.hash) throw new TypeError(`${defaults.name}: baseUrl must not contain credentials, a query or a fragment.`);
    this.base = u.href.replace(/\/+$/, '');
    this.name = o.name ?? defaults.name;
    this.now = o.now ?? Date.now;
    this.budget = o.budget ?? new RequestBudget({ windows: o.limits ?? defaults.limits, ...(o.budgetStore ? { store: o.budgetStore } : {}), now: this.now, name: this.name });
    this.fetchImpl = resolveFetch(o.fetch);
    this.timeoutMs = checkTimeout(o.timeoutMs, 15_000);
    this.maxBytes = o.maxResponseBytes ?? 4 * 1024 * 1024;
    this.cacheMs = o.cacheMs ?? 20_000;
    if (!Number.isFinite(this.cacheMs) || this.cacheMs < 0) throw new RangeError('cacheMs must be 0 or more');
  }

  /** Forgets cached answers (for example after a broadcast, so the next read is fresh). */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * GET `path` (already URL-encoded). `cost` is how many budget slots the request uses (a batched call
   * counts every item). `ttl` overrides the cache time for this read.
   */
  async get(path: string, what: string, opts: { signal?: AbortSignal | undefined; cost?: number; ttl?: number } = {}): Promise<HttpResult> {
    const now = this.now();
    const ttl = opts.ttl ?? this.cacheMs;
    const hit = this.cache.get(path);
    if (hit && now - hit.at < Math.max(hit.ttl, 0)) return withSignal(hit.p, opts.signal, what, this.name);
    for (const [k, e] of this.cache) if (now - e.at >= e.ttl) this.cache.delete(k);
    if (opts.signal?.aborted) throw new BackendError('NETWORK', `${this.name} ${what}: aborted by caller.`);
    // The budget is taken before anything is sent; RATE_LIMITED here means nothing went out.
    const p = (async () => {
      await this.budget.acquire(opts.cost ?? 1);
      return this.exchange('GET', path, undefined, what, undefined);
    })();
    // In flight: shared at once; once answered, kept for `ttl`. Failures are never kept.
    const entry: Entry = { at: now, ttl: Number.POSITIVE_INFINITY, p };
    this.cache.set(path, entry);
    p.then(
      () => {
        entry.at = this.now();
        entry.ttl = ttl;
        if (ttl === 0 && this.cache.get(path) === entry) this.cache.delete(path);
      },
      () => {
        if (this.cache.get(path) === entry) this.cache.delete(path);
      },
    );
    return withSignal(p, opts.signal, what, this.name);
  }

  /** POST a JSON body. Never cached or shared. */
  async post(path: string, body: string, what: string, signal?: AbortSignal): Promise<HttpResult> {
    await this.budget.acquire(1, signal);
    return this.exchange('POST', path, body, what, signal);
  }

  private async exchange(method: 'GET' | 'POST', path: string, body: string | undefined, what: string, signal: AbortSignal | undefined): Promise<HttpResult> {
    this.sent++;
    const init: RequestInit = {
      method,
      // Only CORS-safelisted request headers on GET, so no preflight is needed; POST sends JSON (preflight verified for BlockCypher).
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      ...(body !== undefined ? { body } : {}),
    };
    const r = await httpRequest(this.fetchImpl, this.base + path, init, { timeoutMs: this.timeoutMs, maxBytes: this.maxBytes, signal }, `${this.name} ${what}`);
    this.observe?.(r);
    if (r.status === 429) {
      // A Retry-After the page can read (SoChain and Dogechain expose it) says exactly when; otherwise 5 minutes, doubling.
      const ra = retryAfterSeconds(r);
      const until = ra !== undefined ? this.budget.pauseUntil(this.now() + Math.max(1, ra) * 1000) : this.budget.pause();
      throw new BackendError('RATE_LIMITED', `${this.name}: the service says too many requests (HTTP 429). Paused until ${new Date(until).toISOString()}.`, { status: 429, retryAt: until });
    }
    this.budget.ok();
    return r;
  }
}

function withSignal<T>(p: Promise<T>, signal: AbortSignal | undefined, what: string, name: string): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new BackendError('NETWORK', `${name} ${what}: aborted by caller.`));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new BackendError('NETWORK', `${name} ${what}: aborted by caller.`));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}
