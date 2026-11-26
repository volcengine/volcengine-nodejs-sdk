import { StrategyName, RetryStrategy } from "../types/types";
import { errorChildren, errorField } from "./error-details";

const THROTTLE_CODES = new Set([
  "ProvisionedThroughputExceededException", "Throttling", "ThrottlingException",
  "RequestLimitExceeded", "RequestThrottled", "RequestThrottledException",
  "TooManyRequestsException", "PriorRequestNotComplete", "TransactionInProgressException",
]);
const EXPIRED_CODES = new Set([
  "ExpiredToken", // Public service error code.
  "ExpiredTokenException", // Public service error code.
  "RequestExpired",
  "InvalidAccessKey",
]);
const TRANSIENT_CODES = new Set(["RequestTimeout", "ResponseTimeout", "RequestTimeoutException",
  "ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "ECONNREFUSED", "ENOTFOUND", "EPIPE", "EAI_AGAIN",
  "EHOSTUNREACH", "ENETUNREACH"]);
const TERMINAL_CODES = new Set(["RequestCanceled", "ERR_CANCELED", "ABORT_ERR",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "EPROTO", "SSLError"]);

function scan(error: any, predicate: (value: any) => boolean): { match: boolean; complete: boolean } {
  const pending = [error];
  const seen = new Set<any>(pending);
  let complete = true;
  for (let index = 0; index < pending.length && index < 256; index++) {
    const value = pending[index];
    if (value == null) continue;
    if (predicate(value)) return { match: true, complete: true };
    const batch = errorField(value, "errors");
    if (Array.isArray(batch) && batch.length > 256) complete = false;
    for (const child of errorChildren(value)) {
      if (seen.has(child)) continue;
      seen.add(child);
      if (pending.length >= 256) { complete = false; continue; }
      pending.push(child);
    }
  }
  return { match: false, complete };
}

export function isErrorThrottle(error: any): boolean {
  return scan(error, value => THROTTLE_CODES.has(errorField(value, "code"))).match;
}

export function isErrorExpiredCreds(error: any): boolean {
  return scan(error, value => EXPIRED_CODES.has(errorField(value, "code"))).match;
}

/**
 * Determine if an error should be retried
 * Default retry strategy: retry network errors and 5xx server errors
 */
export function shouldRetry(error: any, allowExpiredCredentialRetry = true): boolean {
  const terminal = scan(error, value => TERMINAL_CODES.has(errorField(value, "code")) ||
    errorField(value, "name") === "AbortError");
  if (terminal.match || !terminal.complete) return false;
  let nodes = 0;
  const path = new Set<any>();
  const retry = (value: any, depth: number): boolean => {
    if (value == null || depth >= 64 || nodes++ >= 256 || path.has(value)) return false;
    path.add(value);
    try {
      const children = errorChildren(value);
      const code = errorField(value, "code");
      const status = errorField(value, "status") ?? errorField(errorField(value, "response"), "status");
      const batch = errorField(value, "errors");
      if (Array.isArray(batch) && batch.length) {
        return children.length > 0 && children.every(child => retry(child, depth + 1));
      }
      if ([500, 502, 503, 504, 429].includes(status)) return true;
      if (code === "SerializationError" || code === "ReadError") {
        return children.length > 0 && children.every(child => retry(child, depth + 1));
      }
      if (THROTTLE_CODES.has(code) || TRANSIENT_CODES.has(code) ||
        (allowExpiredCredentialRetry && EXPIRED_CODES.has(code))) return true;
      if (code === "RequestError" && !children.length) return true;
      return children.some(child => retry(child, depth + 1));
    } finally { path.delete(value); }
  };
  return retry(error, 0);
}

export function isErrorRetryable(error: any): boolean {
  return shouldRetry(error);
}

/**
 * Calculate retry delay (milliseconds)
 */
export function calculateRetryDelay(
  attemptNumber: number,
  retryStrategy?: RetryStrategy
): number {
  const strategyName =
    retryStrategy?.strategyName ||
    StrategyName.ExponentialWithRandomJitterBackoffStrategy;
  const minRetryDelay = retryStrategy?.minRetryDelay ?? 300; // Default 300ms
  const maxRetryDelay = retryStrategy?.maxRetryDelay ?? 300 * 1000; // Default 300s

  if (strategyName === StrategyName.NoBackoffStrategy) {
    return 0;
  }

  if (strategyName === StrategyName.ExponentialBackoffStrategy) {
    // delay = min(min_retry_delay * 2^n, max_retry_delay)
    return Math.min(
      minRetryDelay * Math.pow(2, attemptNumber - 1),
      maxRetryDelay
    );
  }

  // Default to ExponentialWithRandomJitterBackoffStrategy

  const base = Math.min(
    minRetryDelay * Math.pow(2, attemptNumber - 1),
    maxRetryDelay
  );
  return Math.floor(Math.min(maxRetryDelay, base + Math.random() * base));
}
