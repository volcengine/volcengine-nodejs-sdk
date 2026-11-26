[← Retries](6-Retry.md) | Error Handling [(中文)](7-ErrorHandling-zh.md) | [Debugging →](8-Debugging.md)

---

## Exception Handling

When a request fails, the SDK throws an instance of `HttpRequestError` containing rich debugging information.

### Exception Types

| name | Meaning | Available Fields |
| --- | --- | --- |
| `ApiException` | Server error response (parameter error, resource not found, etc.) | `status`, `data` |
| `NetworkError` | Network-level error (DNS failure, connection timeout, etc.) | `message`, `originalError` |
| `Exception` | Other unclassified exceptions | `message` |

### Code Example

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

### Error Details and Full Output

`HttpRequestError.code` contains the service or diagnostic code; `serviceMessage` holds the diagnostic description separately. Rejected HTTP 4xx/5xx responses keep the legacy `Error.message` (for example, `HTTP 400: Bad Request`); existing TOP business errors on HTTP 200 keep `[Code] Message (RequestId: id)`. Use the structured fields for the service code, description, and response. TOP `ResponseMetadata.Error` and simple `errorcode/message` responses are checked even with HTTP 200. Missing codes use `UnknownError`, and JSON parsing failures use `SerializationError`.

Complete HTTP 4xx and 5xx responses use `ApiException` and preserve the service code, message, and RequestId. Axios uses `ERR_BAD_RESPONSE` for both HTTP 5xx and interrupted reads, so that code alone does not imply `ReadError`. The SDK uses `ReadError` when this code has no response, the underlying HTTP message is explicitly incomplete, or captured bytes are marked `body_complete=false`. Response decompression failures reported by the default Axios handler also use `ReadError`; the snapshot retains the HTTP status and RequestId, and the body is marked incomplete. An uncaptured body alone does not prove a read interruption. Cancellation takes priority and uses `RequestCanceled`.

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

`printError(writer, error)` accepts a Node.js `Writable` and writes indented JSON with a newline. Await its Promise to observe output failures. Null errors produce no output. Printing never modifies the original error.

After a failed write, listeners added by this call remain during asynchronous destruction and are removed when destruction finishes, including silent destruction with `emitClose=false`. Existing customer listeners are preserved, and cleanup checks do not keep the process alive.

`error.getResponseDetails()` returns a copy containing actual `status_code/status`, `proto`, `request_id`, multivalue `headers/trailers`, `body`, `body_encoding`, and `body_captured/body_complete`. The default Axios adapter captures delivered bytes before decoding. Invalid UTF-8 is Base64 encoded; compressed responses contain decompressed bytes. Empty and uncaptured bodies are distinct, and printing never reads the stream again.

Custom handlers may optionally supply `HttpResponse.responseDetails`. Without explicit byte capture, only metadata is available: a string or Buffer in transformed `data` is not proof of raw HTTP bytes. If the adapter does not expose bytes from an interrupted read, `body_captured` is false. With no response, `response` is null.

The decoding view removes a UTF-8 BOM while the snapshot retains its bytes. Already decoded JSON strings, explicit non-JSON responses, ordinary successful JSON null, and HTTP 204/205 empty bodies retain their success semantics. A null response during an internal STS credential exchange still fails credential validation. Cancellation and interrupted reads take priority over business parsing.

RequestId priority: body `ResponseMetadata.RequestId`, then `X-Top-Requestid`, `X-Top-Request-Id`, and `X-Tt-Logid` (case insensitive). Details follow `cause/originalError/errors` with cycle and traversal limits. Customer provider and downstream middleware errors retain their identity; custom errors may implement `getResponseDetails()`.

The built-in AssumeRole, OIDC, and SAML credential providers use the same API error parser and check for nonempty string AK/SK/SessionToken fields and a parseable expiration, when present, before caching credentials. Direct STS service calls use the same response rules as other service clients, without credential-specific validation. Local parameter, file, and client errors retain their native types. ECS/IMDS and CLI OAuth/Console/Portal auxiliary requests retain their native error and retry behavior; they do not yet provide this full response snapshot. Go-only diagnostic codes, streaming response support, and unavailable partial bytes are not synthesized.

### Resource Cleanup

The client may hold resources such as network connections. Call `destroy` before the application exits.

```typescript
client.destroy();
```

---

[← Retries](6-Retry.md) | Error Handling [(中文)](7-ErrorHandling-zh.md) | [Debugging →](8-Debugging.md)
