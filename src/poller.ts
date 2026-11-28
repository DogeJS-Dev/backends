/**
 * Shared polling loop for the address and transaction watchers: timer, jitter, failure backoff,
 * pause while the browser tab is hidden, abort handling, and the `poll` / `error` events.
 */

export interface PollOptions {
  /** Seconds between polls. Default 15. */
  pollSeconds?: number;
  /**
   * Upper bound for the delay after failures, in seconds. Default `max(300, pollSeconds)`.
   * It does not have to exceed `pollSeconds`: a smaller value is raised to `pollSeconds`, so a retry
   * is never sooner than the normal poll interval.
   */
  maxBackoffSeconds?: number;
  /** Stop watching when this signal aborts. */
  signal?: AbortSignal;
  /** In a browser, do not poll while `document.hidden`; poll immediately when the tab is visible again. Default true. */
  pauseWhenHidden?: boolean;
  /** Random source in [0,1) for jitter (tests). Default Math.random. */
  random?: () => number;
}

/** Detail of the `poll` event, emitted after EVERY successful poll (also when nothing changed). */
export interface PollDetail {
  /** `Date.now()` when the poll finished, milliseconds. Show it as "last checked". */
  at: number;
  /** How long the poll took, milliseconds. */
  durationMs: number;
}
/**
 * Payload of a watcher's `error` event: the error, how many polls in a row failed and the delay
 * before the next try.
 */
export interface ErrorDetail {
  error: unknown;
  consecutiveFailures: number;
  retryInMs: number;
}

/** The event object a watcher emits (a DOM `Event`); the payload is in `detail`. */
export class WatchEvent<T> extends Event {
  readonly detail: T;
  constructor(type: string, detail: T) {
    super(type);
    this.detail = detail;
  }
}

export interface ResolvedPolling {
  pollSeconds: number;
  maxBackoffSeconds: number;
  pauseWhenHidden: boolean;
  random: () => number;
}

/** Validates and normalises the shared options. Throws RangeError. */
export function resolvePolling(o: PollOptions): ResolvedPolling {
  const pollSeconds = o.pollSeconds ?? 15;
  if (!(pollSeconds > 0) || !Number.isFinite(pollSeconds)) throw new RangeError('pollSeconds must be a positive number');
  const requested = o.maxBackoffSeconds ?? Math.max(300, pollSeconds);
  if (!(requested > 0) || !Number.isFinite(requested)) throw new RangeError('maxBackoffSeconds must be a positive number');
  return { pollSeconds, maxBackoffSeconds: Math.max(requested, pollSeconds), pauseWhenHidden: o.pauseWhenHidden ?? true, random: o.random ?? Math.random };
}

interface DocLike {
  hidden: boolean;
  addEventListener(type: string, l: () => void): void;
  removeEventListener(type: string, l: () => void): void;
}

export abstract class Poller<M extends { poll: PollDetail; error: ErrorDetail }> extends EventTarget {
  readonly done: Promise<void>;
  protected readonly abort = new AbortController();
  protected stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private paused = false;
  private resolveDone!: () => void;
  private doc: DocLike | undefined;
  private externalSignal: AbortSignal | undefined;
  private readonly onVisibility = (): void => {
    if (this.stopped || !this.paused || (this.doc && this.doc.hidden)) return;
    this.paused = false;
    clearTimeout(this.timer);
    void this.tick();
  };
  private readonly onExternalAbort = (): void => this.stop();

  protected constructor(private readonly polling: ResolvedPolling) {
    super();
    this.done = new Promise<void>((r) => (this.resolveDone = r));
  }

  /** One poll. Return true when it ran to the end (false when it was cut short because the watcher stopped). */
  protected abstract poll(signal: AbortSignal): Promise<boolean>;

  /** Called by the subclass constructor, last, after its own validation. */
  protected begin(signal: AbortSignal | undefined): void {
    const d = (globalThis as { document?: DocLike }).document;
    this.doc = this.polling.pauseWhenHidden && d && typeof d.addEventListener === 'function' ? d : undefined;
    this.doc?.addEventListener('visibilitychange', this.onVisibility);
    if (signal) {
      if (signal.aborted) this.stop();
      else signal.addEventListener('abort', this.onExternalAbort, { once: true });
      this.externalSignal = signal;
    }
    void Promise.resolve().then(() => this.tick());
  }

  /** Subscribe; returns an unsubscribe function. */
  on<K extends keyof M & string>(type: K, listener: (detail: M[K]) => void): () => void {
    const l = (e: Event): void => listener((e as WatchEvent<M[K]>).detail);
    this.addEventListener(type, l);
    return () => this.removeEventListener(type, l);
  }

  /** Stops polling, aborts the request in flight and resolves `done`. Safe to call repeatedly. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    this.abort.abort();
    this.doc?.removeEventListener('visibilitychange', this.onVisibility);
    this.externalSignal?.removeEventListener('abort', this.onExternalAbort);
    this.resolveDone();
  }

  protected emit<K extends keyof M & string>(type: K, detail: M[K]): void {
    if (this.stopped && type !== 'error' && type !== 'poll') return;
    this.dispatchEvent(new WatchEvent(type, detail));
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.doc && this.doc.hidden) {
      this.paused = true; // resumes from the visibilitychange listener
      return;
    }
    const base = this.polling.pollSeconds * 1000;
    const started = Date.now();
    try {
      const completed = await this.poll(this.abort.signal);
      if (this.stopped && !completed) return;
      this.failures = 0;
      if (completed) {
        const at = Date.now();
        this.emit('poll' as keyof M & string, { at, durationMs: at - started } as M[keyof M & string]);
      }
      this.schedule(base + this.polling.random() * base * 0.1);
    } catch (error) {
      if (this.stopped) return;
      this.failures++;
      const cap = this.polling.maxBackoffSeconds * 1000;
      const exp = Math.min(cap, base * 2 ** this.failures);
      // "equal jitter" in [exp/2, exp], never below the normal interval (matters only when the cap is below 2x the interval).
      const retryInMs = Math.max(base, Math.round(exp / 2 + (this.polling.random() * exp) / 2));
      this.emit('error' as keyof M & string, { error, consecutiveFailures: this.failures, retryInMs } as M[keyof M & string]);
      this.schedule(retryInMs);
    }
  }
}

/** Confirmations from a transaction status and the chain tip (1 when the height is unknown). */
export function confirmationsOf(status: { confirmed: boolean; blockHeight?: number }, tip: number | undefined): number {
  return !status.confirmed ? 0 : status.blockHeight === undefined || tip === undefined ? 1 : Math.max(1, tip - status.blockHeight + 1);
}
