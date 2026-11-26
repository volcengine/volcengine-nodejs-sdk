[← Timeouts](5-Timeout.md) | Retries [(中文)](6-Retry-zh.md) | [Error Handling →](7-ErrorHandling.md)

---

## Retry Mechanism

The SDK has built-in automatic retry logic for network errors and throttling. Business logic errors (e.g., parameter errors, resource not found) will not trigger retries.

### Enable and Configure Retry

> **Default**
>
> - `autoRetry` — `true`
> - `maxRetries` — 3 (total 4 attempts)

```typescript
const client = new ECSClient({
  region: "cn-beijing",
  // autoRetry: false,  // Completely disable retry
  maxRetries: 5,
});
```

### Retry Conditions

The SDK retries on:

1. Network errors (e.g., `ECONNRESET`, `ETIMEDOUT`)
2. HTTP status codes `429`, `500`, `502`, `503`, `504`
3. Service throttling codes, including HTTP 200 business errors such as `Throttling` and `RequestLimitExceeded`, plus `RequestTimeout`, `ResponseTimeout`, and `RequestTimeoutException`.
4. Credential refresh: resolve credentials again and sign the next attempt if the active source can refresh and returns one of these service error codes:

   - `ExpiredToken`
   - `ExpiredTokenException`
   - `RequestExpired`
   - `InvalidAccessKey`

   Built-in STS, OIDC, SAML, ECS, CLI, and default providers support cache invalidation. Custom providers may optionally implement `invalidateCredentials()`; the existing `Provider` interface is unchanged.

   These codes alone do not trigger a retry when credentials are supplied directly in the client options, provided by `StaticCredentialProvider`, or read from environment variables (including through the default chain). The same rule applies to internal STS credential exchanges. Retryable HTTP statuses, throttling, and transient failures still follow the normal rules.

Classification follows `cause`, `originalError`, and aggregate `errors`, with depth and node limits. Every aggregate cause must be retryable. For a single error, retryable HTTP status takes priority; otherwise `ReadError` and `SerializationError` require known retryable causes. Cancellation, certificate validation failures, and TLS protocol errors are terminal by default; an incomplete terminal-error scan also stops retries. HTTP 501 is not retried based on its status.

On credential expiration, the SDK invalidates the provider that supplied credentials for this request, including through the default chain with provider reuse disabled. CLI SSO skips rejected inline STS credentials; console-login refreshes its access token while retaining rotated refresh tokens in memory. If refreshed credentials have no session token, the previous SDK token is removed before signing. Retry callbacks and refresh failures retain their original exceptions.

Import `isErrorRetryable(error)`, `isErrorThrottle(error)`, and `isErrorExpiredCreds(error)` from the core package. These helpers classify the error itself; the default client retry policy also checks the request's credential source. `retryStrategy.retryIf` still overrides the default rules. `autoRetry: false` or `maxRetries: 0` sends one attempt.

### Backoff Strategies

> **Default**
>
> - `ExponentialWithRandomJitterBackoffStrategy`
> - `minRetryDelay` — 300ms
> - `maxRetryDelay` — 300000ms (5 minutes)

Where `minRetryDelay` is minimum delay, `maxRetryDelay` is maximum delay, `n` is the current retry attempt number (starting from 1).

| Strategy | Description | Formula |
| --- | --- | --- |
| `NoBackoffStrategy` | No backoff, retry immediately | `delay = 0` |
| `ExponentialBackoffStrategy` | Exponential backoff | `delay = min(minRetryDelay * 2^(n-1), maxRetryDelay)` |
| `ExponentialWithRandomJitterBackoffStrategy` | Exponential with jitter (default) | `base = min(minRetryDelay * 2^(n-1), maxRetryDelay)`, `delay = min(base + random(0, base), maxRetryDelay)` |

```typescript
import { StrategyName } from "@volcengine/sdk-core";

const client = new ECSClient({
  region: "cn-beijing",
  strategyName: StrategyName.ExponentialWithRandomJitterBackoffStrategy,
});
```

### Custom Retry Strategy

```typescript
const client = new ECSClient({
  region: "cn-beijing",
  retryStrategy: {
    minRetryDelay: 500,
    maxRetryDelay: 20000,

    retryIf: (error) => {
      if (error.data?.ResponseMetadata?.Error?.Code === "ResourceIsBusy") {
        return true;
      }
      return false;
    },

    delay: (attemptNumber) => {
      return 1000;
    },
  },
});
```

---

[← Timeouts](5-Timeout.md) | Retries [(中文)](6-Retry-zh.md) | [Error Handling →](7-ErrorHandling.md)
