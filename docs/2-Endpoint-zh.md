[← 访问凭据](1-Credentials-zh.md) | Endpoint 配置 [(English)](2-Endpoint.md) | [Transport →](3-Transport-zh.md)

---

## Endpoint 配置

> **默认**
>
> 不指定 Endpoint 时，走 [自动化 Endpoint 寻址](#自动化-endpoint-寻址)。

### 自定义 Endpoint

通过在客户端配置中直接指定 `host`，可以强制 SDK 将所有请求发送到该地址。这是最高优先级的配置。

```typescript
const client = new ECSClient({
  host: "open.volcengineapi.com",
  region: "cn-beijing",
});
```

### 自定义 RegionId

Region 是大多数火山引擎服务的关键概念。你可以在客户端级别配置一个默认的 `region`。

```typescript
const client = new ECSClient({
  region: "cn-beijing",
});
```

### 自动化 Endpoint 寻址

> **默认**
>
> 默认支持自动寻址，无需手动指定 Endpoint。

为了简化用户配置，Volcengine 提供了灵活的 Endpoint 自动寻址机制。用户无需手动指定服务地址，SDK 会根据服务名称、区域（Region）等信息自动拼接出合理的访问地址，并支持 DualStack（双栈）。

#### Endpoint 默认寻址

##### 寻址逻辑

1. **是否自动寻址 Region**
   SDK 仅对内置引导区域列表中的区域执行自动寻址；其他区域默认返回 Endpoint：`open.volcengineapi.com`。

   内置引导区域列表（源码：[packages/sdk-core/src/utils/endpoint.ts](../packages/sdk-core/src/utils/endpoint.ts#L154-L160)）：

   - `cn-beijing-autodriving`
   - `ap-southeast-2`
   - `ap-southeast-3`
   - `cn-shanghai-autodriving`
   - `cn-beijing-selfdrive`

   用户可通过环境变量 `VOLC_BOOTSTRAP_REGION_LIST_CONF`（配置文件地址）或代码中自定义 `customBootstrapRegion`（Record<string, any>）来扩展引导区域列表。

2. **DualStack 支持（IPv6）**
   SDK 支持双栈网络（IPv4 + IPv6）访问地址，自动启用条件如下：
   显式传入参数 `useDualStack`，或设置环境变量 `VOLC_ENABLE_DUALSTACK`。优先级：`useDualStack` > `VOLC_ENABLE_DUALSTACK`。
   启用后，域名后缀将从 `volcengineapi.com` 切换为 `volcengine-api.com`。

3. **根据服务名和区域自动构造 Endpoint 地址**

   - **全局服务（如 CDN、IAM）**：使用 `<服务名>.volcengineapi.com`（或启用双栈时使用 `volcengine-api.com`）。示例：`cdn.volcengineapi.com`
   - **区域服务（如 ECS、RDS）**：使用 `<服务名>.<区域名>.volcengineapi.com`。示例：`ecs.cn-beijing.volcengineapi.com`
   - **未注册的服务**：如果服务未在 SDK 内置的服务列表中注册，即使区域在引导列表中，仍返回默认 Endpoint `open.volcengineapi.com`

   > 服务名在拼接域名时会进行标准化：大写转小写，下划线 `_` 转连字符 `-`。例如 `rds_mysql` → `rds-mysql.cn-beijing.volcengineapi.com`

##### 代码示例

```typescript
import { ECSClient } from "@volcengine/ecs";

// SDK 会根据引导区域自动推导 Endpoint 为: ecs.cn-beijing-autodriving.volcengineapi.com
const client = new ECSClient({
  region: "cn-beijing-autodriving",
});
```

##### region / service 合法性校验

region 和 service 会被拼进 Endpoint 主机名并进入签名的 credential scope。为防止 Endpoint 注入（SSRF），SDK 要求它们必须是单个主机名标签：

- 只能包含 ASCII 字母、数字、`-` 和 `_`；
- 以字母开头，且不以 `-` 或 `_` 结尾（等价正则：`^[A-Za-z]([A-Za-z0-9_-]*[A-Za-z0-9])?$`）；
- 空字符串、`undefined`、`null` 视为未设置，不做校验（客户端未配置 `region` 时使用默认值 `cn-beijing`）；
- 非字符串值按 `String()` 转换后再校验，例如数字 `123` 会因不以字母开头被拒绝。

校验时机与覆盖入口：

- `Client.send` / `Client.presign`：未显式设置 `host` 时，在整个中间件栈（寻址、取凭证、签名以及自定义中间件）执行之前校验，非法值不会触发凭证解析，也不会发出请求。
- 默认 Endpoint 解析：在判断引导区域等所有分支之前校验，非法值直接抛错，不会回退到 `open.volcengineapi.com`。
- RDS `buildAuthToken`：无论是否设置 `host` 都会校验 `region`（该入口会把 `host` 写入 `X-HOST` 后清空 `host`、按 `region` 自动寻址），且在改写 `client.config` 之前校验。
- CLI 配置文件的 SSO 模式：在使用 profile 内联 STS 凭证缓存、以及请求 `cloudidentity` 服务（主机名包含 region）之前，先校验 SSO region。

显式设置 `host` 时（RDS `buildAuthToken` 除外），SDK 不使用 region / service 拼接主机名，因此跳过上述校验。

校验失败时抛出 `EndpointValidationError`（继承自 `Error`，`name` 为 `"EndpointValidationError"`），通过 `code` 区分错误码 `ErrCodeInvalidRegion`（`"InvalidRegion"`）和 `ErrCodeInvalidService`（`"InvalidService"`）。`message` 形如：

```text
invalid region "cn-beijing@127.0.0.1": illegal character at index 10, region must start with a letter, end with a letter or digit, and contain only letters, digits, '-' and '_'
```

`EndpointValidationError`、`ErrCodeInvalidRegion`、`ErrCodeInvalidService` 以及校验函数 `validateRegion`、`validateService`、`validateServiceAndRegion` 均从 `@volcengine/sdk-core` 导出，校验函数也可用于提前校验外部输入。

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
      // region 非法，例如 "cn-beijing@127.0.0.1" 或 "  cn-beijing  "
    } else if (err.code === ErrCodeInvalidService) {
      // service 非法
    }
  }
  throw err;
}
```

> **与旧版本不同**
>
> - 带首尾空白的 region（如 `"  cn-beijing  "`）不再被容忍，改为直接抛出 `InvalidRegion`。此前这类值仅在判断是否属于引导区域时被 trim，拼接主机名和签名 credential scope 仍使用原值。从 CLI 配置文件读取的 region 仍会先 trim，不受影响。
> - CLI 配置 SSO 模式下，region 校验提前到使用 profile 内联 STS 临时凭证之前。此前凭证未过期时会直接返回、不校验 region，凭证过期后才因 region 非法而抛错；现在 region 非法会立即抛错。缓存命中本身不发请求，不涉及 SSRF，仅让配置错误尽早暴露。

#### 双栈支持 (DualStack)

```typescript
const client = new ECSClient({
  region: "cn-beijing-autodriving",
  useDualStack: true,
});
// 生成的 Endpoint: ecs.cn-beijing-autodriving.volcengine-api.com
```

#### 非引导区域

如果请求的 `region` 不在 SDK 的引导区域列表中，SDK 将默认使用 `open.volcengineapi.com` 作为 Endpoint。
例如，默认配置下 `cn-beijing` 不在内置引导区域列表中，ECS 自动 Endpoint 会回退为 `open.volcengineapi.com`；如需生成 `ecs.cn-beijing.volcengineapi.com`，请通过 `customBootstrapRegion` 或 `VOLC_BOOTSTRAP_REGION_LIST_CONF` 将 `cn-beijing` 加入引导区域列表。

### 自定义引导区域列表

SDK 内部维护了一个引导区域列表。你可以通过环境变量 `VOLC_BOOTSTRAP_REGION_LIST_CONF` 指向一个文件路径来扩展这个列表，该文件每行一个区域代码。

```bash
# /path/to/my_regions.conf
us-east-1
eu-central-1
```

```bash
export VOLC_BOOTSTRAP_REGION_LIST_CONF=/path/to/my_regions.conf
```

或者在创建 Client 时通过 `customBootstrapRegion` 参数直接指定：

```typescript
import { ECSClient } from "@volcengine/ecs";

const client = new ECSClient({
  region: "my-private-region",
  customBootstrapRegion: {
    "my-private-region": {},
  },
});
// 生成的 Endpoint: ecs.my-private-region.volcengineapi.com
```

### Endpoint 标准寻址

| Global 服务 | 双栈 | 格式                                    |
| ----------- | ---- | --------------------------------------- |
| 是          | 是   | `{Service}.volcengine-api.com`          |
| 是          | 否   | `{Service}.volcengineapi.com`           |
| 否          | 是   | `{Service}.{region}.volcengine-api.com` |
| 否          | 否   | `{Service}.{region}.volcengineapi.com`  |

---

[← 访问凭据](1-Credentials-zh.md) | Endpoint 配置 [(English)](2-Endpoint.md) | [Transport →](3-Transport-zh.md)
