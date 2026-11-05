[← Credentials](1-Credentials.md) | Endpoint Configuration [(中文)](2-Endpoint-zh.md) | [Transport →](3-Transport.md)

---

## Endpoint Configuration

> **Default**
>
> When no Endpoint is specified, [Automatic Endpoint Addressing](#automatic-endpoint-addressing) is used.

### Custom Endpoint

By directly specifying `host` in the client configuration, you can force the SDK to send all requests to that address. This is the highest priority configuration.

```typescript
const client = new ECSClient({
  host: "open.volcengineapi.com",
  region: "cn-beijing",
});
```

### Custom RegionId

```typescript
const client = new ECSClient({
  region: "cn-beijing",
});
```

### Automatic Endpoint Addressing

> **Default**
>
> Automatic addressing is supported by default, no need to manually specify Endpoint.

The SDK automatically constructs a reasonable access address based on service name, region, and other information, and supports DualStack.

#### Default Endpoint Addressing

##### Addressing Logic

1. **Whether to auto-address Region**
   The SDK only performs auto-addressing for regions in the built-in bootstrap region list; other regions return `open.volcengineapi.com` by default.

   Built-in bootstrap region list (source: [packages/sdk-core/src/utils/endpoint.ts](../packages/sdk-core/src/utils/endpoint.ts#L154-L160)):

   - `cn-beijing-autodriving`
   - `ap-southeast-2`
   - `ap-southeast-3`
   - `cn-shanghai-autodriving`
   - `cn-beijing-selfdrive`

   Extend via `VOLC_BOOTSTRAP_REGION_LIST_CONF` env var (file path) or `customBootstrapRegion` (Record<string, any>) in code.

2. **DualStack Support (IPv6)**
   Enable via `useDualStack: true` or `VOLC_ENABLE_DUALSTACK` env var. Priority: `useDualStack` > `VOLC_ENABLE_DUALSTACK`.
   When enabled, the domain suffix switches from `volcengineapi.com` to `volcengine-api.com`.

3. **Auto-construct Endpoint address**

   - **Global Services (e.g., CDN, IAM)**: `<ServiceName>.volcengineapi.com`
   - **Regional Services (e.g., ECS, RDS)**: `<ServiceName>.<RegionName>.volcengineapi.com`
   - **Unregistered Services**: If the service is not in the SDK's built-in service list, `open.volcengineapi.com` is returned even if the region is in the bootstrap list

   > Service names are standardized when constructing the domain: uppercase → lowercase, underscore `_` → hyphen `-`. For example, `rds_mysql` → `rds-mysql.cn-beijing.volcengineapi.com`

##### Code Example

```typescript
import { ECSClient } from "@volcengine/ecs";

// SDK auto-resolves Endpoint for bootstrap regions to: ecs.cn-beijing-autodriving.volcengineapi.com
const client = new ECSClient({
  region: "cn-beijing-autodriving",
});
```

##### Region and service validation

The region and service are embedded in the endpoint host name and in the signing credential scope. To prevent endpoint injection (SSRF), the SDK requires each of them to be a single host name label:

- Only ASCII letters, digits, `-` and `_` are allowed.
- It must start with a letter and must not end with `-` or `_` (equivalent regex: `^[A-Za-z]([A-Za-z0-9_-]*[A-Za-z0-9])?$`).
- An empty string, `undefined` or `null` is treated as unset and is not validated (when no `region` is configured, the client uses the default `cn-beijing`).
- A non-string value is converted with `String()` before validation; for example, the number `123` is rejected because it does not start with a letter.

When and where the check runs:

- `Client.send` / `Client.presign`: when no explicit `host` is set, the check runs before the whole middleware stack (endpoint resolution, credential resolution, signing and any custom middleware), so an invalid value neither triggers credential resolution nor sends a request.
- Default endpoint resolution: the check runs before every branch, including the bootstrap region check; an invalid value throws instead of falling back to `open.volcengineapi.com`.
- RDS `buildAuthToken`: `region` is always validated, whether or not `host` is set (this entry point writes `host` into `X-HOST`, clears `host` and resolves the endpoint from `region`), and the check runs before `client.config` is modified.
- SSO mode of the CLI config file: the SSO region (which is part of the `cloudidentity` host name) is validated before the inlined STS credential cache is used and before any request is sent.

When `host` is set explicitly (except for RDS `buildAuthToken`), the SDK does not build a host name from region / service, so the check is skipped.

On failure the SDK throws `EndpointValidationError` (extends `Error`, `name` is `"EndpointValidationError"`). Its `code` is either `ErrCodeInvalidRegion` (`"InvalidRegion"`) or `ErrCodeInvalidService` (`"InvalidService"`). The `message` looks like:

```text
invalid region "cn-beijing@127.0.0.1": illegal character at index 10, region must start with a letter, end with a letter or digit, and contain only letters, digits, '-' and '_'
```

`EndpointValidationError`, `ErrCodeInvalidRegion`, `ErrCodeInvalidService` and the validators `validateRegion`, `validateService` and `validateServiceAndRegion` are exported from `@volcengine/sdk-core`; the validators can also be used to check external input up front.

```typescript
import {
  EndpointValidationError,
  ErrCodeInvalidRegion,
  ErrCodeInvalidService,
} from "@volcengine/sdk-core";

try {
  await client.send(command);
} catch (err) {
  if (err instanceof EndpointValidationError) {
    if (err.code === ErrCodeInvalidRegion) {
      // Invalid region, e.g. "cn-beijing@127.0.0.1" or "  cn-beijing  "
    } else if (err.code === ErrCodeInvalidService) {
      // Invalid service
    }
  }
  throw err;
}
```

> **Behavior change**
>
> - A region with leading or trailing whitespace (e.g. `"  cn-beijing  "`) is no longer tolerated and now throws `InvalidRegion`. Previously such a value was trimmed only for the bootstrap region lookup, while the host name and the signing credential scope still used the original value. Regions read from the CLI config file are still trimmed first and are not affected.
> - In SSO mode of the CLI config file, the region is now validated before the STS temporary credentials inlined in the profile are used. Previously, unexpired inlined credentials were returned directly without validating the region, and an invalid region only threw once they expired; now an invalid region throws immediately. A cache hit sends no request, so this is not an SSRF issue; the change only surfaces configuration errors earlier.

#### DualStack Support

```typescript
const client = new ECSClient({
  region: "cn-beijing-autodriving",
  useDualStack: true,
});
// Generated Endpoint: ecs.cn-beijing-autodriving.volcengine-api.com
```

#### Non-Bootstrap Regions

If the `region` is not in the SDK's bootstrap region list, the SDK defaults to `open.volcengineapi.com`.
For example, with the default configuration, `cn-beijing` is not in the built-in bootstrap region list, so ECS auto endpoint resolution falls back to `open.volcengineapi.com`. To generate `ecs.cn-beijing.volcengineapi.com`, add `cn-beijing` to the bootstrap region list via `customBootstrapRegion` or `VOLC_BOOTSTRAP_REGION_LIST_CONF`.

### Custom Bootstrap Region List

Extend via `VOLC_BOOTSTRAP_REGION_LIST_CONF` env var pointing to a file (one region per line), or via `customBootstrapRegion` parameter:

```typescript
import { ECSClient } from "@volcengine/ecs";

const client = new ECSClient({
  region: "my-private-region",
  customBootstrapRegion: {
    "my-private-region": {},
  },
});
// Generated Endpoint: ecs.my-private-region.volcengineapi.com
```

### Standard Endpoint Addressing

| Global Service | DualStack | Format                                  |
| -------------- | --------- | --------------------------------------- |
| Yes            | Yes       | `{Service}.volcengine-api.com`          |
| Yes            | No        | `{Service}.volcengineapi.com`           |
| No             | Yes       | `{Service}.{region}.volcengine-api.com` |
| No             | No        | `{Service}.{region}.volcengineapi.com`  |

---

[← Credentials](1-Credentials.md) | Endpoint Configuration [(中文)](2-Endpoint-zh.md) | [Transport →](3-Transport.md)
