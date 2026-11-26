[← 超时配置](5-Timeout-zh.md) | 重试策略 [(English)](6-Retry.md) | [错误处理 →](7-ErrorHandling-zh.md)

---

## 重试机制

请求的处理逻辑内置了网络异常重试逻辑，即当遇到网络异常问题或限流错误时，系统会自动尝试重新发起请求。若请求因业务逻辑错误而报错（如参数错误、资源不存在等），SDK 不会执行重试。

### 开启与配置重试

> **默认**
>
> - `autoRetry` — `true`
> - `maxRetries` — 3（总共尝试 4 次）

```typescript
const client = new ECSClient({
  region: "cn-beijing",
  // autoRetry: false,  // 完全禁用重试
  maxRetries: 5,
});
```

### 重试条件

SDK 只会对特定的错误进行重试：

1. 网络错误（如 `ECONNRESET`, `ETIMEDOUT` 等）
2. HTTP 状态码为 `429`, `500`, `502`, `503`, `504` 的服务端错误
3. 服务端限流码（包括 HTTP 200 的 `Throttling`、`RequestLimitExceeded` 等），以及 `RequestTimeout`、`ResponseTimeout`、`RequestTimeoutException`。
4. 凭证刷新：收到以下服务错误码，且本次请求的凭证来源可刷新时，重试前重新获取凭证并重新签名：

   - `ExpiredToken`
   - `ExpiredTokenException`
   - `RequestExpired`
   - `InvalidAccessKey`

   内置 STS、OIDC、SAML、ECS、CLI 和默认凭证链支持失效刷新；自定义 Provider 可选实现 `invalidateCredentials()`，原有 `Provider` 接口保持不变。

   凭证直接通过客户端选项传入、由 `StaticCredentialProvider` 提供，或从环境变量读取（包括经默认凭证链读取）时，上述错误码本身不会触发重试。内置 STS 凭证交换也适用这条规则。可重试的 HTTP 状态码、限流和瞬时错误仍按正常规则处理。

识别会递归检查 `cause`、`originalError` 和聚合错误的 `errors`，限制遍历深度及节点数。聚合错误必须全部原因均可重试；单个错误优先检查可重试 HTTP 状态，否则 `ReadError`、`SerializationError` 需要明确可重试的底层原因。取消、证书校验失败及 TLS 协议错误默认不重试；终止错误扫描被截断时也停止重试。HTTP 501 不按状态码重试。

凭证过期时，SDK 失效的是为本次请求提供凭证的 Provider，即使默认链禁用了 Provider 复用。CLI SSO 跳过被拒绝的内联 STS 凭证；console-login 强制刷新 access token，并在内存保留轮换后的 refresh token。刷新后的凭证不带 session token 时，重新签名前清理上轮 SDK token。重试回调与刷新失败保留原异常。

`isErrorRetryable(error)`、`isErrorThrottle(error)`、`isErrorExpiredCreds(error)` 可从核心包导入，仅判断错误本身；客户端的默认重试策略还会判断本次请求的凭证来源。`retryStrategy.retryIf` 仍优先于默认规则；`autoRetry: false` 或 `maxRetries: 0` 只发送一次。

### 退避策略

> **默认**
>
> - `ExponentialWithRandomJitterBackoffStrategy`
> - `minRetryDelay` — 300ms
> - `maxRetryDelay` — 300000ms (5 分钟)

边界值说明：`minRetryDelay` 最小延迟时间，`maxRetryDelay` 最大延迟时间，`n` 为当前重试次数（从 1 开始）。

| 策略名称                                     | 说明                     | 公式                                                                                                       |
| -------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `NoBackoffStrategy`                          | 不使用退避，立即重试     | `delay = 0`                                                                                                |
| `ExponentialBackoffStrategy`                 | 指数退避                 | `delay = min(minRetryDelay * 2^(n-1), maxRetryDelay)`                                                      |
| `ExponentialWithRandomJitterBackoffStrategy` | 带抖动的指数退避（默认） | `base = min(minRetryDelay * 2^(n-1), maxRetryDelay)`, `delay = min(base + random(0, base), maxRetryDelay)` |

```typescript
import { StrategyName } from "@volcengine/sdk-core";

const client = new ECSClient({
  region: "cn-beijing",
  strategyName: StrategyName.ExponentialWithRandomJitterBackoffStrategy,
});
```

### 自定义重试策略

通过 `retryStrategy` 字段，你可以更精细地控制重试行为：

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

[← 超时配置](5-Timeout-zh.md) | 重试策略 [(English)](6-Retry.md) | [错误处理 →](7-ErrorHandling-zh.md)
