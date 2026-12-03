/**
 * Machine-readable reason codes for {@link BackendError}.
 *
 * - NETWORK: the request never produced an HTTP response (DNS, TLS, CORS, offline, aborted by the caller).
 * - HTTP: the server answered with an error status, or Core answered with a JSON-RPC error object.
 * - TIMEOUT: no complete response within the configured time.
 * - BAD_RESPONSE: the response was not what the API documents (wrong type, invalid hex, truncated JSON,
 *   HTML error page, wrong txid, out-of-range value) or several backends disagreed.
 * - UNSUPPORTED: this backend cannot serve the method (for example Core has no address index).
 * - REJECTED: the network/node refused a broadcast transaction.
 * - WRONG_NETWORK: the backend serves a different Dogecoin network than expected (for example a mainnet
 *   indexer behind a testnet configuration), or the backends of a FallbackBackend serve different networks.
 * - RATE_LIMITED: a free public service's request budget is used up (counted on this device), or the
 *   service answered HTTP 429. Nothing was sent. `retryAt` (unix ms) says when the next request fits.
 */
export type BackendErrorCode = 'NETWORK' | 'HTTP' | 'TIMEOUT' | 'BAD_RESPONSE' | 'UNSUPPORTED' | 'REJECTED' | 'WRONG_NETWORK' | 'RATE_LIMITED';

/** Which backends gave which answer when a FallbackBackend could not reach agreement. */
export interface DisagreementGroup {
  /** Names of the backends that gave this answer. */
  backends: readonly string[];
  /** Short human-readable summary of the answer. */
  summary: string;
}

/**
 * Extra facts a {@link BackendError} can carry: HTTP status, JSON-RPC code, the errors of each
 * backend tried and how backends disagreed. Never contains credentials.
 */
export interface BackendErrorDetails {
  /** HTTP status when one was received. */
  status?: number;
  /** JSON-RPC error code from Dogecoin Core (src/rpc/protocol.h), when the server returned one. */
  rpcCode?: number;
  /** Errors from each backend tried by a FallbackBackend. */
  causes?: readonly unknown[];
  cause?: unknown;
  /** WRONG_NETWORK: what the caller wanted and what the backend reported. */
  expectedNetwork?: string;
  actualNetwork?: string;
  /** BAD_RESPONSE from a FallbackBackend without agreement: the answer groups. */
  disagreement?: readonly DisagreementGroup[];
  /** RATE_LIMITED: unix time (ms) when the next request fits the budget. */
  retryAt?: number;
  /**
   * PublicServiceBackend only: which free service the error is about ("SoChain", "BlockCypher", ...), or
   * "all" when none of the free services could answer. Lets an app word it plainly instead of as a CORS problem.
   */
  service?: string;
}

const BRAND: unique symbol = Symbol.for('@dogejs/backends.BackendError');

/**
 * Error thrown by every backend. Messages never contain credentials, the
 * Authorization header or URL user-info.
 */
export class BackendError extends Error {
  readonly code: BackendErrorCode;
  readonly status: number | undefined;
  readonly rpcCode: number | undefined;
  readonly causes: readonly unknown[] | undefined;
  /** WRONG_NETWORK only. */
  readonly expectedNetwork: string | undefined;
  /** WRONG_NETWORK only. */
  readonly actualNetwork: string | undefined;
  /** Set when backends disagreed: one entry per distinct answer. */
  readonly disagreement: readonly DisagreementGroup[] | undefined;
  /** RATE_LIMITED only: unix time (ms) when the next request fits the budget. */
  readonly retryAt: number | undefined;
  /** PublicServiceBackend only: the free service the error is about, or "all". */
  readonly service: string | undefined;

  /**
   * `instanceof BackendError` also works across the separately bundled entry points
   * (`@dogejs/backends`, `/lite`, `/esplora`, ...), which may each carry their own copy of this class.
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && (value as { [BRAND]?: boolean })[BRAND] === true;
  }
  readonly [BRAND] = true;

  constructor(code: BackendErrorCode, message: string, details: BackendErrorDetails = {}) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'BackendError';
    this.code = code;
    this.status = details.status;
    this.rpcCode = details.rpcCode;
    this.causes = details.causes;
    this.expectedNetwork = details.expectedNetwork;
    this.actualNetwork = details.actualNetwork;
    this.disagreement = details.disagreement;
    this.retryAt = details.retryAt;
    this.service = details.service;
  }
}

/** True if `e` is a {@link BackendError}. Works for errors thrown by every backend in this package. */
export function isBackendError(e: unknown): e is BackendError {
  return e instanceof BackendError;
}
