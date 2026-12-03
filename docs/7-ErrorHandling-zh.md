[← 重试策略](6-Retry-zh.md) | 错误处理 [(English)](7-ErrorHandling.md) | [调试模式 →](8-Debugging-zh.md)

---

## 异常处理

当请求失败时，SDK 会抛出 `HttpRequestError` 的实例。该错误对象包含丰富的调试信息。

### 异常类型

`HttpRequestError` 有三种 `name` 类型：

| name | 含义 | 可用字段 |
| --- | --- | --- |
| `ApiException` | 收到服务端的错误响应（参数错误、资源不存在等） | `status`, `data` |
| `NetworkError` | 网络层面的错误（DNS 解析失败、连接超时等） | `message`, `originalError` |
| `Exception` | 其他未归类异常 | `message` |

### 代码示例

```typescript
import { HttpRequestError } from "@volcengine/sdk-core";

try {
  await client.send(command);
} catch (error) {
  if (error instanceof HttpRequestError) {
    if (error.status !== undefined) {
      if (error.status === 0) {
        console.error("SSL Error");
      } else {
        if (error.data?.ResponseMetadata?.Error) {
          const { Code, Message } = error.data.ResponseMetadata.Error;
          const { RequestId } = error.data.ResponseMetadata;
          console.error(`API Error [${Code}]: ${Message}, RequestId: ${RequestId}`);
        }
      }
    } else if (error.name === "NetworkError") {
      console.error(`Network Error: ${error.message}`);
      if (error.originalError && (error.originalError as any).code) {
        console.error(`Code: ${(error.originalError as any).code}`);
      }
    } else {
      console.error("SDK Exception");
    }
  }
}
```

### 错误详情与全量打印

`HttpRequestError.code` 保存业务码或 SDK 诊断码，`serviceMessage` 保存独立诊断描述。传输层拒绝的 HTTP 4xx/5xx 保留既有 `Error.message`（如 `HTTP 400: Bad Request`）；既有 HTTP 200 TOP 业务错误保留 `[Code] Message (RequestId: id)`。业务码、描述和响应信息通过结构化字段获取。SDK 识别 TOP `ResponseMetadata.Error` 和简易 `errorcode/message`，包括 HTTP 200 业务错误。缺失业务码使用 `UnknownError`，JSON 解析失败使用 `SerializationError`。

完整的 HTTP 4xx、5xx 错误响应使用 `ApiException`，保留服务端业务码、描述及 RequestId。Axios 对 HTTP 5xx 和读取中断都可能使用 `ERR_BAD_RESPONSE`，不能仅凭该码归类为 `ReadError`。该码对应的错误没有响应、底层 HTTP 报文明确未读完，或已采集正文明确标记 `body_complete=false` 时使用 `ReadError`。默认 Axios 处理器报告的响应解压失败也使用 `ReadError`，保留 HTTP 状态和 RequestId 并标记正文不完整。仅未采集原始正文不能证明读取中断。取消请求优先处理，使用 `RequestCanceled`。

```typescript
import { getErrorDetails, printError } from "@volcengine/sdk-core";

try {
  await client.send(command);
} catch (error) {
  const details = getErrorDetails(error);
  // details: { type, error, code?, message?, response, causes? }
  await printError(process.stderr, error);
}
```

`printError(writer, error)` 接收 Node.js `Writable`，写入缩进 JSON 和换行；返回的 Promise 反映写入结果，需 `await`。空异常不输出。原异常由调用方持有，写入失败不会修改它。

写入失败后的异步销毁期间保留本次错误监听，销毁完成后释放；`emitClose=false` 的静默销毁也会清理。客户已有监听保留，清理检查不会阻止进程退出。

`error.getResponseDetails()` 返回响应快照副本，包含实际 `status_code/status`、`proto`、`request_id`、多值 `headers/trailers`、`body`、`body_encoding`、`body_captured/body_complete`。默认 Axios 在解析前采集适配器交付的正文；非法 UTF-8 使用 Base64。压缩响应保存解压后的字节。空正文与未采集正文分开标记，不会重新读取响应流。

自定义 RequestHandler 可选返回 `HttpResponse.responseDetails`；没有明确的字节采集来源时，只保存元数据，转换后的 `data` 即使是 string 或 Buffer 也不能证明它是原始 HTTP 正文。底层中断未暴露已读字节时，`body_captured` 为 false。无响应时 `response` 为 null。

解析视图会去除 UTF-8 BOM，快照保留原始字节。已经解码的 JSON 字符串、明确的非 JSON 响应、普通成功 JSON null 和 HTTP 204/205 空正文保留成功语义；内置 STS 凭证交换的 null 响应仍因凭证校验失败而拒绝。取消与读取中断优先于业务解析。

RequestId 优先级：正文 `ResponseMetadata.RequestId` → `X-Top-Requestid` → `X-Top-Request-Id` → `X-Tt-Logid`，头名不区分大小写。详情递归保存 `cause/originalError/errors`，有循环及数量保护。客户 Provider 和下游中间件抛出的异常原样透传，客户异常可选提供 `getResponseDetails()`。

内置 AssumeRole、OIDC、SAML 凭证 Provider 使用相同的 API 错误解析，缺少非空字符串 AK/SK/SessionToken 或存在但无法解析的失效时间会拒绝缓存凭证。直接调用 STS 服务时，按普通服务响应规则处理，不检查凭证字段。参数、文件及客户端本地异常保留原生类型。ECS/IMDS 与 CLI OAuth/Console/Portal 辅助请求保留原生错误及重试行为，尚未接入完整响应快照；不补造 Go 专有码、流式响应支持或底层未暴露的部分字节。

### 资源清理

客户端可能持有网络连接等资源。在应用退出前，调用 `destroy` 方法释放资源。

```typescript
client.destroy();
```

---

[← 重试策略](6-Retry-zh.md) | 错误处理 [(English)](7-ErrorHandling.md) | [调试模式 →](8-Debugging-zh.md)
