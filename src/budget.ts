import { BackendError } from './errors.js';

/** One limit: at most `max` requests in any `ms` long window. */
export interface BudgetWindow {
  /** Window length in milliseconds. */
  ms: number;
  max: number;
  /** Short name for messages and status ("second", "hour", "day"). */
  label: string;
}

/**
 * Where a {@link RequestBudget} keeps its counts between page loads (and between tabs of the same
 * site, which share one IP address and so one allowance). `localStorage` fits: pass
 * `{ get: () => localStorage.getItem(k), set: (v) => localStorage.setItem(k, v) }`. Both calls must be
 * synchronous; failures are ignored (the budget then lives in memory only).
 */
export interface BudgetStore {
  get(): string | null;
  set(value: string): void;
}

/** Remaining requests in one window, and when the next slot in it frees up. */
export interface BudgetWindowStatus {
  label: string;
  max: number;
  used: number;
  remaining: number;
  /** Unix ms when one more request fits this window again (now when `remaining > 0`). */
  nextAt: number;
}

/** Snapshot of a budget: every window, a 429 pause if any, and when the next request may go. */
export interface BudgetStatus {
  windows: BudgetWindowStatus[];
  /** Set after an HTTP 429: no request before this unix ms time. */
  pausedUntil?: number;
  /** Unix ms when the next single request fits every window (now when it fits already). */
  nextAt: number;
}

/** BlockCypher's published free allowance (pricing page, per IP): 3 per second, 100 per hour, 1000 per day. */
export const BLOCKCYPHER_FREE_LIMITS: readonly BudgetWindow[] = [
  { ms: 1000, max: 3, label: 'second' },
  { ms: 3_600_000, max: 100, label: 'hour' },
  { ms: 86_400_000, max: 1000, label: 'day' },
];

/** Blockchair's documented keyless allowance (about 30 per minute and 1,440 per day per IP; not verified by DogeJS). */
export const BLOCKCHAIR_FREE_LIMITS: readonly BudgetWindow[] = [
  { ms: 1000, max: 2, label: 'second' },
  { ms: 60_000, max: 30, label: 'minute' },
  { ms: 86_400_000, max: 1440, label: 'day' },
];

/**
 * SoChain's keyless allowance (sochain.com/docs/limits, checked 2026-12-03): 2,500 lookups a day per IP,
 * resetting at 00:00 UTC; more at once than it serves in parallel answers 429 with `Retry-After: 1`. The
 * per-second window here only spreads bursts; the service's own `X-RateLimit-*` headers are read too.
 */
export const SOCHAIN_FREE_LIMITS: readonly BudgetWindow[] = [
  { ms: 1000, max: 4, label: 'second' },
  { ms: 86_400_000, max: 2500, label: 'day' },
];

/** Dogechain.com's published keyless allowance (its OpenAPI description): 120 a minute per client address, bursts of 30. */
export const DOGECHAIN_FREE_LIMITS: readonly BudgetWindow[] = [
  { ms: 1000, max: 3, label: 'second' },
  { ms: 60_000, max: 100, label: 'minute' },
];

/** Settings of a {@link RequestBudget}. */
export interface RequestBudgetOptions {
  /** The limits. Default: {@link BLOCKCYPHER_FREE_LIMITS}. */
  windows?: readonly BudgetWindow[];
  /** Persistence (localStorage, or anything with get/set). Default: memory only. */
  store?: BudgetStore;
  /** Clock (tests). Default Date.now. */
  now?: () => number;
  /** Requests may wait up to this long for a short window (the per-second one) instead of failing. Default 2000 ms. */
  maxWaitMs?: number;
  /** Name used in errors. */
  name?: string;
}

const FIRST_PAUSE_MS = 5 * 60_000;
/** Windows up to this length only make requests wait; they never refuse a batch. */
const SHORT_WINDOW_MS = 10_000;
const MAX_PAUSE_MS = 60 * 60_000;

/**
 * Counts this device's requests to a free public service so it never goes over the published
 * allowance. Every window is a SLIDING window (a log of request times), which is stricter than a
 * refilling token bucket: a token bucket of 100 per hour lets up to 200 requests through in some
 * hour-long spans (a full bucket, then the refill), a sliding window never more than 100.
 *
 * `acquire()` waits briefly when only the short per-second window is full and otherwise throws a
 * {@link BackendError} with code `RATE_LIMITED` and `retryAt`, without making the request. After an
 * HTTP 429 from the service, call `pause()`: nothing is sent for 5 minutes (doubling on repeats, at
 * most an hour). The counts are saved through the optional store, so a reload or a second tab of the
 * same site does not start from zero.
 */
export class RequestBudget {
  readonly windows: readonly BudgetWindow[];
  private readonly store: BudgetStore | undefined;
  private readonly now: () => number;
  private readonly maxWaitMs: number;
  private readonly name: string;
  private log: number[] = [];
  private pausedUntil = 0;
  private pauseMs = 0;

  constructor(options: RequestBudgetOptions = {}) {
    this.windows = [...(options.windows ?? BLOCKCYPHER_FREE_LIMITS)].sort((a, b) => a.ms - b.ms);
    if (this.windows.length === 0) throw new RangeError('a budget needs at least one window');
    for (const w of this.windows) {
      if (!Number.isInteger(w.max) || w.max < 1 || !Number.isFinite(w.ms) || w.ms <= 0) throw new RangeError('budget windows need a positive max and length');
    }
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.maxWaitMs = options.maxWaitMs ?? 2000;
    this.name = options.name ?? 'free service';
    this.load();
  }

  private get longest(): number {
    return (this.windows[this.windows.length - 1] as BudgetWindow).ms;
  }

  private load(): void {
    if (!this.store) return;
    let raw: string | null = null;
    try {
      raw = this.store.get();
    } catch {
      return;
    }
    if (!raw) return;
    try {
      const v = JSON.parse(raw) as { v?: unknown; t?: unknown; p?: unknown; pm?: unknown };
      if (v.v !== 1 || !Array.isArray(v.t)) return;
      const now = this.now();
      const cap = Math.max(...this.windows.map((w) => w.max)) * 2;
      // Times in the future (a clock set back) are kept as "now", so they still count.
      this.log = v.t.filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > now - this.longest).map((x) => Math.min(x, now)).sort((a, b) => a - b).slice(-cap);
      if (typeof v.p === 'number' && Number.isFinite(v.p)) this.pausedUntil = Math.min(v.p, now + MAX_PAUSE_MS);
      if (typeof v.pm === 'number' && Number.isFinite(v.pm)) this.pauseMs = Math.min(Math.max(0, v.pm), MAX_PAUSE_MS);
    } catch {
      /* unreadable: start empty */
    }
  }

  private save(): void {
    if (!this.store) return;
    try {
      this.store.set(JSON.stringify({ v: 1, t: this.log, ...(this.pausedUntil > this.now() ? { p: this.pausedUntil, pm: this.pauseMs } : {}) }));
    } catch {
      /* storage full or blocked: memory only */
    }
  }

  private prune(now: number): void {
    const from = now - this.longest;
    let k = 0;
    while (k < this.log.length && (this.log[k] as number) <= from) k++;
    if (k > 0) this.log.splice(0, k);
  }

  /** Remaining requests per window, the 429 pause and the next time a request fits. */
  status(): BudgetStatus {
    this.load();
    const now = this.now();
    this.prune(now);
    const windows = this.windows.map((w) => this.windowStatus(w, now, 1));
    const paused = this.pausedUntil > now ? this.pausedUntil : 0;
    const nextAt = Math.max(now, paused, ...windows.map((w) => w.nextAt));
    return { windows, ...(paused ? { pausedUntil: paused } : {}), nextAt };
  }

  /** Remaining requests in the window called `label` (for example "hour"), or undefined when there is none. */
  remaining(label: string): number | undefined {
    return this.status().windows.find((w) => w.label === label)?.remaining;
  }

  /** When `n` more requests fit every window (unix ms; now when they fit already). */
  whenFits(n = 1): number {
    this.load();
    const now = this.now();
    this.prune(now);
    let at = Math.max(now, this.pausedUntil);
    for (const w of this.windows) at = Math.max(at, this.windowStatus(w, now, n).nextAt);
    return at;
  }

  private windowStatus(w: BudgetWindow, now: number, n: number): BudgetWindowStatus {
    const inWin = this.log.filter((t) => t > now - w.ms);
    const used = inWin.length;
    const remaining = Math.max(0, w.max - used);
    // More requests than a short window holds are simply spread out (acquire waits); only a long window can rule them out.
    if (n > w.max) {
      if (w.ms > SHORT_WINDOW_MS) return { label: w.label, max: w.max, used, remaining, nextAt: Infinity };
      n = w.max;
    }
    // To fit n more, the oldest (used + n - max) entries must have left the window.
    const over = used + n - w.max;
    const nextAt = over <= 0 ? now : (inWin[over - 1] as number) + w.ms;
    return { label: w.label, max: w.max, used, remaining, nextAt };
  }

  /** True when `n` more requests fit now (or after at most `maxWaitMs`, the short per-second wait). */
  canAfford(n = 1, maxWaitMs = this.maxWaitMs): boolean {
    return this.whenFits(n) - this.now() <= maxWaitMs;
  }

  /**
   * Reserves `n` requests (counted at once). Waits up to `maxWaitMs` when only a short window is full;
   * otherwise throws RATE_LIMITED with `retryAt` and counts nothing.
   */
  async acquire(n = 1, signal?: AbortSignal): Promise<void> {
    for (let round = 0; round < 50; round++) {
      const at = this.whenFits(n);
      const now = this.now();
      if (at <= now) {
        for (let k = 0; k < n; k++) this.log.push(now);
        this.save();
        return;
      }
      if (at - now > this.maxWaitMs || !Number.isFinite(at)) throw this.limitedError(at);
      await sleep(at - now, signal);
    }
    throw this.limitedError(this.whenFits(n));
  }

  /** Counts `n` requests without waiting or checking (for requests made outside `acquire`). */
  record(n = 1): void {
    this.load();
    const now = this.now();
    for (let k = 0; k < n; k++) this.log.push(now);
    this.prune(now);
    this.save();
  }

  /** After an HTTP 429: pause for 5 minutes, doubling on repeats (at most an hour). Returns the end of the pause. */
  pause(): number {
    this.load();
    const now = this.now();
    this.pauseMs = this.pauseMs > 0 ? Math.min(this.pauseMs * 2, MAX_PAUSE_MS) : FIRST_PAUSE_MS;
    this.pausedUntil = now + this.pauseMs;
    this.save();
    return this.pausedUntil;
  }

  /**
   * The service said when to come back (a readable `Retry-After`, or its own limit headers): no request
   * before `at` (unix ms; at most an hour ahead here, a day for a daily limit). Later than any pause already
   * set wins. Returns the end of the pause.
   */
  pauseUntil(at: number, maxMs = 86_400_000): number {
    this.load();
    const now = this.now();
    if (!Number.isFinite(at)) return this.pausedUntil;
    const until = Math.min(Math.max(at, now), now + maxMs);
    if (until > this.pausedUntil) this.pausedUntil = until;
    this.save();
    return this.pausedUntil;
  }

  /** After a normal answer: a 429 pause no longer grows. */
  ok(): void {
    if (this.pauseMs === 0) return;
    this.pauseMs = 0;
    this.save();
  }

  private limitedError(at: number): BackendError {
    const retryAt = Number.isFinite(at) ? at : this.now() + this.longest;
    return new BackendError('RATE_LIMITED', `${this.name}: paused to stay within the free service's limits (next request at ${new Date(retryAt).toISOString()}). Nothing was sent.`, { retryAt });
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new BackendError('NETWORK', 'aborted by caller.'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new BackendError('NETWORK', 'aborted by caller.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
