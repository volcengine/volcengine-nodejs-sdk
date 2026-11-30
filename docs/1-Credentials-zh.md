[← 概览](0-Overview-zh.md) | 访问凭据 [(English)](1-Credentials.md) | [Endpoint 配置 →](2-Endpoint-zh.md)

---

## 访问凭据

为保障资源访问安全，火山引擎 Node.js SDK 支持显式凭证和 `CredentialProvider` 自动解析两种方式。

### CredentialProvider 总览

| Provider                                | 用途                             | 是否自动刷新        | 典型场景           |
| --------------------------------------- | -------------------------------- | ------------------- | ------------------ |
| `StaticCredentialProvider`              | 静态 AK/SK(/Token)               | 否                  | 服务端长期凭证     |
| `StsAssumeRoleProvider`                 | STS AssumeRole                   | 是                  | 角色扮演临时凭证   |
| `OidcCredentialProvider`                | STS AssumeRoleWithOIDC           | 是                  | OIDC 联邦身份      |
| `SamlCredentialProvider`                | STS AssumeRoleWithSAML           | 是                  | SAML 联邦身份      |
| `EnvironmentVariableCredentialProvider` | 读取环境变量                     | 否                  | CI/CD、容器注入    |
| `CLIConfigCredentialProvider`           | 读取 `~/.volcengine/config.json` | sso / console-login 是 | 复用 CLI 配置      |
| `EcsRoleCredentialProvider`             | 读取 ECS IMDS                    | 是                  | ECS 实例角色       |
| `DefaultCredentialProvider`             | 默认链包装                       | 取决于代理 Provider | 业务代码不写 AK/SK |
| `CLIOrDefaultCredentialProvider`        | CLI profile，否则默认链          | 取决于选中的 Provider | 与 CLI 行为一致    |

### AK/SK 设置

AK/SK 是由火山引擎用户在控制台创建的一对永久访问密钥。SDK 使用该密钥对每次请求进行签名，从而完成身份验证。

> ⚠️ **注意事项**
>
> 1. 不得在客户端嵌入或暴露 AK/SK。
> 2. 推荐使用配置中心或环境变量存储密钥。
> 3. 配置合理的最小权限访问策略。

#### 1. 在代码中配置（⚠️ 不建议明文传入）

```typescript
import { ECSClient } from "@volcengine/ecs";

const client = new ECSClient({
  accessKeyId: "YOUR_AK",
  secretAccessKey: "YOUR_SK",
  region: "cn-beijing",
});
```

#### 2. 使用环境变量（推荐）

SDK 会自动读取以下环境变量：

- **Access Key ID**: `VOLCENGINE_ACCESS_KEY`
- **Secret Access Key**: `VOLCENGINE_SECRET_KEY`

```bash
export VOLCENGINE_ACCESS_KEY="YOUR_AK"
export VOLCENGINE_SECRET_KEY="YOUR_SK"
```

```typescript
const client = new ECSClient({ region: "cn-beijing" });
```

### STS Token 设置

STS（Security Token Service）是火山引擎提供的临时访问凭证机制。开发者通过服务端调用 STS 接口获取临时凭证（临时 AK、SK 和 Token），有效期可配置，适用于安全要求较高的场景。

> ⚠️ **注意事项**
>
> 1. 最小权限：仅授予调用方访问所需资源的最小权限，避免使用 \* 通配符授予全资源、全操作权限。
> 2. 设置合理的有效期：请根据实际情况设置合理有效期，越短越安全，建议不要超过 1 小时。

```typescript
const client = new ECSClient({
  accessKeyId: "YOUR_TEMP_AK",
  secretAccessKey: "YOUR_TEMP_SK",
  sessionToken: "YOUR_SESSION_TOKEN",
  region: "cn-beijing",
});

// 或通过环境变量设置：
// export VOLCENGINE_SESSION_TOKEN="YOUR_SESSION_TOKEN"
```

### STS AssumeRole 示例

STS AssumeRole 是火山引擎提供的临时访问凭证机制。使用 IAM 子账号角色进行 AssumeRole 操作后，获取临时凭证发起 API 请求。

参考文档：https://www.volcengine.com/docs/6257/86374

> ⚠️ **注意事项**
>
> 1. 最小权限：仅授予调用方访问所需资源的最小权限。
> 2. 设置合理的有效期：越短越安全，建议不要超过 1 小时。

```typescript
import { StsAssumeRoleProvider } from "@volcengine/sdk-core";
import { ECSClient } from "@volcengine/ecs";

const credentialProvider = new StsAssumeRoleProvider({
  accessKeyId: "ASSUME_ROLE_CALLER_AK",
  secretAccessKey: "ASSUME_ROLE_CALLER_SK",
  roleTrn: "trn:iam::2110400000:role/role123",
  region: "cn-beijing",
  host: "sts.volcengineapi.com",
  protocol: "https",
  durationSeconds: 3600,
  policy:
    '{"Statement":[{"Effect":"Allow","Action":["iam:ListUsers"],"Resource":["*"]}]}',
  tags: [{ Key: "project", Value: "sdk-test" }],
  proxyUrl: "http://127.0.0.1:8080", // 可选：STS 请求使用的代理地址
  caFile: "/path/to/custom-ca.pem", // 可选：自定义 CA 证书文件路径
  insecureSkipVerify: false, // 可选：是否跳过 TLS 证书校验，默认 false，仅限联调，生产禁用
});

const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

### STS AssumeRoleWithOIDC 示例

`OidcCredentialProvider` 通过 STS `AssumeRoleWithOIDC` 接口获取临时凭证，适用于已接入 OIDC 身份提供者的场景。使用 OIDC Token 进行 AssumeRoleWithOIDC 操作后，获取临时凭证发起 API 请求。

参考文档：https://www.volcengine.com/docs/6257/1494877

> ⚠️ **注意事项**
>
> 1. 最小权限：仅授予调用方访问所需资源的最小权限，避免使用 \* 通配符授予全资源、全操作权限。
> 2. 设置合理的有效期：越短越安全，建议不要超过 1 小时。

支持的环境变量：

| 环境变量                            | 说明                    | 必填 |
| ----------------------------------- | ----------------------- | :--: |
| `VOLCENGINE_OIDC_ROLE_TRN`          | 要扮演的角色 TRN        |  ✅  |
| `VOLCENGINE_OIDC_TOKEN_FILE`        | OIDC Token 文件路径     |  ✅  |
| `VOLCENGINE_OIDC_ROLE_SESSION_NAME` | 角色会话名称            |  ❌  |
| `VOLCENGINE_OIDC_ROLE_POLICY`       | 会话策略（JSON 字符串） |  ❌  |
| `VOLCENGINE_OIDC_STS_ENDPOINT`      | 自定义 STS Endpoint     |  ❌  |

```typescript
import { OidcCredentialProvider } from "@volcengine/sdk-core";
import { ECSClient } from "@volcengine/ecs";

// 显式传参（全部参数）
const credentialProvider = new OidcCredentialProvider({
  roleTrn: "trn:iam::2110400000:role/oidc-role",
  oidcTokenFile: "/path/to/oidc/token",
  roleSessionName: "my-session",
  host: "sts.volcengineapi.com",
  policy:
    '{"Statement":[{"Effect":"Allow","Action":["ecs:Describe*"],"Resource":["*"]}]}',
  proxyUrl: "http://127.0.0.1:8080", // 可选：STS 请求使用的代理地址
  caFile: "/path/to/custom-ca.pem", // 可选：自定义 CA 证书文件路径
  insecureSkipVerify: false, // 可选：是否跳过 TLS 证书校验，默认 false，仅限联调，生产禁用
});

// 或从环境变量自动读取（无参构造）
const credentialProvider2 = new OidcCredentialProvider();

const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

### STS AssumeRoleWithSAML 示例

`SamlCredentialProvider` 通过 STS `AssumeRoleWithSAML` 接口获取临时凭证，适用于 SAML 联邦身份场景。使用 SAML 断言进行 AssumeRoleWithSAML 操作后，获取临时凭证发起 API 请求。

参考文档：https://www.volcengine.com/docs/6257/1631607

> ⚠️ **注意事项**
>
> 1. 最小权限：仅授予调用方访问所需资源的最小权限，避免使用 \* 通配符授予全资源、全操作权限。
> 2. 设置合理的有效期：越短越安全，建议不要超过 1 小时。

支持的环境变量：

| 环境变量                       | 说明                     | 必填 |
| ------------------------------ | ------------------------ | :--: |
| `VOLCENGINE_SAML_ROLE_TRN`     | 要扮演的角色 TRN         |  ✅  |
| `VOLCENGINE_SAML_ACCOUNT_ID`   | 火山引擎账号 ID          |  ✅  |
| `VOLCENGINE_SAML_PROVIDER_TRN` | SAML 身份提供者 TRN      |  ✅  |
| `VOLCENGINE_SAML_ASSERTION`    | SAML 断言（Base64 编码） |  ✅  |
| `VOLCENGINE_SAML_ENDPOINT`     | 自定义 STS Endpoint      |  ❌  |
| `VOLCENGINE_SAML_POLICY`       | 会话策略（JSON 字符串）  |  ❌  |

```typescript
import { SamlCredentialProvider } from "@volcengine/sdk-core";
import { ECSClient } from "@volcengine/ecs";

// 显式传参（全部参数）
const credentialProvider = new SamlCredentialProvider({
  roleTrn: "trn:iam::2110400000:role/saml-role",
  accountId: "2110400000",
  samlProviderTrn: "trn:iam::2110400000:saml-provider/my-provider",
  samlAssertion: "BASE64_ENCODED_SAML_ASSERTION",
  host: "sts.volcengineapi.com",
  policy:
    '{"Statement":[{"Effect":"Allow","Action":["ecs:Describe*"],"Resource":["*"]}]}',
  proxyUrl: "http://127.0.0.1:8080", // 可选：STS 请求使用的代理地址
  caFile: "/path/to/custom-ca.pem", // 可选：自定义 CA 证书文件路径
  insecureSkipVerify: false, // 可选：是否跳过 TLS 证书校验，默认 false，仅限联调，生产禁用
});

// 或从环境变量自动读取（无参构造）
const credentialProvider2 = new SamlCredentialProvider();

const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

### 环境变量凭证 Provider

`EnvironmentVariableCredentialProvider` 读取以下环境变量：

- `VOLCSTACK_ACCESS_KEY_ID` / `VOLCSTACK_ACCESS_KEY`
- `VOLCSTACK_SECRET_ACCESS_KEY` / `VOLCSTACK_SECRET_KEY`
- `VOLCSTACK_SESSION_TOKEN`（可选）

```typescript
import { ECSClient } from "@volcengine/ecs";
import { EnvironmentVariableCredentialProvider } from "@volcengine/sdk-core";

const credentialProvider = new EnvironmentVariableCredentialProvider();
const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

### CLI 配置凭证 Provider

`CLIConfigCredentialProvider` 默认读取 `~/.volcengine/config.json`。

- 配置文件优先级：构造参数 `configPath` > `VOLCENGINE_CLI_CONFIG_FILE` 环境变量 > 默认路径 `~/.volcengine/config.json`
- Profile 优先级：构造参数 `profile` > `VOLCENGINE_PROFILE` / `VOLCSTACK_PROFILE` 环境变量 > 配置文件中的 `current` > `default`

```typescript
import { ECSClient } from "@volcengine/ecs";
import { CLIConfigCredentialProvider } from "@volcengine/sdk-core";

const credentialProvider = new CLIConfigCredentialProvider();
// 也可以显式指定：new CLIConfigCredentialProvider({ configPath: "/path/to/config.json", profile: "dev" })
const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

#### 运行时刷新行为（sso / console-login）

`sso` 与 `console-login` 模式下，SDK 提供两种刷新方式：

- **默认（`CLIConfigCredentialProvider` / `DefaultCredentialProvider`）：只在内存中刷新**。
  每次需要续期时，SDK 都会重新读取 `~/.volcengine/login/cache/*.json`
  （console-login，可用 `VOLCENGINE_LOGIN_CACHE_DIRECTORY` 指定目录）或
  `~/.volcengine/sso/cache/*.json`（SSO）；缓存中的 `access_token` 尚未进入到期
  窗口（60 秒）时直接使用，否则用缓存中的 `refresh_token` 调 OAuth 续期，结果只
  保存在内存中，不写任何文件、不创建锁文件。SSO 模式续期后再调 Portal
  `GetRoleCredentials` 获取 STS 三元组。
- **主动刷新（`refreshCliCredentials`）：刷新并写回缓存**。适用于接入 CLI 凭证的
  命令行工具：在每次命令开始时调用，`access_token` 过期时续期并写回缓存，后续
  进程（包括默认方式）直接复用，不必每次都刷新。返回值包含 `credentials` 以及
  `refreshed`、`persisted`、`persistError`。其他模式（如 `ak`）直接返回凭证，
  `refreshed` 为 `false`。

主动刷新遵循 ve 与各语言 SDK 共用的共享缓存协议（实现见
[`CLITokenCacheStore.ts`](../packages/sdk-core/src/credentials/CLITokenCacheStore.ts)、
[`CLIConfigCredentialProvider.ts`](../packages/sdk-core/src/credentials/CLIConfigCredentialProvider.ts)）：

- 刷新 OAuth token 不加锁；写回时持有 `<缓存文件>.lock`（以 O_EXCL 原子创建）。
  锁已存在时跳过写回；锁文件超过 10 秒（按修改时间）视为残留，删除后再试一次。
  持锁后重读缓存；rename 前再次确认锁仍归本进程、缓存与持锁重读的内容一致，期间
  发生 login / logout 则放弃写回（凭证照常返回）。这只能缩小、不能完全消除与
  login/logout 并发时的窗口：极端时序下，logout 后缓存可能被写回一次，或一次新的
  login 被覆盖；重新执行 `ve logout` / `ve login` 即可。
- 缓存已被删除（`ve logout` / `ve sso logout`）则不重建；缓存已被其他进程更新
  则放弃写回。这两种情况下 `persisted` 为 `false`，`persistError` 为 `undefined`。
- 写回以磁盘上的最新内容为基底，只替换本次更新的字段，其他字段（包括大整数等
  未知字段）按原文保留，并通过同目录临时文件 + rename 整文件原子替换；多个进程
  并发写入时文件始终完整，最后一次替换生效。
- 目录不可写、磁盘已满等写回失败时，`persistError` 给出原因；返回的凭证仍然
  可用，缓存文件保持原样，下一个进程会重新刷新。其他进程正在写回时静默跳过。
- 需要长期复用同一凭证对象（如长时间运行的进程）时，可使用
  `PersistentCLIConfigCredentialProvider`，后续到期续期同样会写回缓存，写回失败
  原因可通过 `lastPersistError()` 获取。
- SDK 不写 `config.json`；SSO 的角色 STS 只保存在内存中。
- 供 CLI 使用的 `saveTokenCacheFile` / `removeTokenCacheFile`（login / logout）
  优先级最高：先删除锁文件，再原子写入或删除缓存；`loginTokenCachePath` /
  `ssoTokenCachePath` 返回与 ve 一致的缓存路径。

两种方式的共同行为：

- **登出**：缓存被删除后，SDK 不会再用内存中的 `refresh_token` 续期；已经取得
  的 STS 在到期前仍可使用。
- **refresh_token 失效**：服务端拒绝 `refresh_token` 时，SDK 报错并提示重跑
  `ve login`（console-login）或 `ve sso login`（SSO）。
- **并发**：同一 Provider 实例内的并发调用共享同一次解析 / 刷新。

```typescript
import { refreshCliCredentials } from "@volcengine/sdk-core";

const result = await refreshCliCredentials(); // 默认配置文件；profile 按 VOLCENGINE_PROFILE / VOLCSTACK_PROFILE > current > default 选择
if (result.persistError) {
  // 凭证可用，只是未能写回缓存
}
console.log(result.credentials.accessKeyId);
```

### CLI Profile 或默认凭证链 Provider

`CLIOrDefaultCredentialProvider` 按 `ve` CLI 的规则选择凭证：选中 CLI profile 时使用该
profile，否则回落到 `DefaultCredentialProvider`。适用于需要与 `ve` 行为一致的工具（实现见
[`CLIOrDefaultCredentialProvider.ts`](../packages/sdk-core/src/credentials/CLIOrDefaultCredentialProvider.ts)）。

选择在构造时一次性完成（参数：`profile`、`configPath`）：

1. 读取配置文件：`configPath` > `VOLCENGINE_CLI_CONFIG_FILE` > `~/.volcengine/config.json`。配置文件不存在、无法读取或
   不是合法 JSON 对象时视为没有配置，与 `ve` 一致。
2. `profile` 去除首尾空白后非空即为显式指定：该 profile 必须存在，否则构造时抛出
   `profile '<name>' not found in config file.`（没有配置文件时同样抛错）。来源为 `explicit`。
3. 否则依次取配置文件的 `current`、`VOLCENGINE_PROFILE`、`VOLCSTACK_PROFILE` 中第一个非空值
   （**`current` 优先于环境变量**，与单独使用 `CLIConfigCredentialProvider` 时不同）。
   该 profile 存在则选中（来源为 `current` / `env:VOLCENGINE_PROFILE` / `env:VOLCSTACK_PROFILE`）；
   不存在则直接使用默认凭证链，不再尝试下一个候选。
4. 选中 profile 后由 `CLIConfigCredentialProvider` 解析，并显式传入 profile 名称与配置文件
   路径，环境变量中的 AK/SK 或 profile 变量都不会覆盖选中的 profile。
5. 未选中 profile 时：`VOLCENGINE_DISABLE_DEFAULT_CREDENTIALS=true` 则构造时抛错，否则使用
   `DefaultCredentialProvider`（来源为 `default-chain`）。

实例提供只读属性 `profileName`（使用默认凭证链时为 `null`）、`source` 与 `usesDefaultChain`。
与其他 Provider 一样只在内存中刷新、不写任何文件；需要写回 CLI token cache 时使用
`refreshCliCredentials`。

```typescript
import { ECSClient } from "@volcengine/ecs";
import { CLIOrDefaultCredentialProvider } from "@volcengine/sdk-core";

const credentialProvider = new CLIOrDefaultCredentialProvider({ profile: process.env.MY_TOOL_PROFILE });
console.log(credentialProvider.profileName, credentialProvider.source);
const client = new ECSClient({ region: "cn-beijing", credentialProvider });
```

### ECS Role 凭证 Provider

`EcsRoleCredentialProvider` 从 ECS 实例元数据服务（IMDSv2）获取临时凭证：

- `roleName` 优先级：构造参数 > `VOLCENGINE_ECS_METADATA` > 从 IMDS 自动探测
- 禁用开关：`VOLCENGINE_ECS_METADATA_DISABLED=true`
- IMDS 端点：`http://100.96.0.96`（IMDSv2 基于 token 的认证）
- 凭证在过期前自动刷新（默认 5 分钟缓冲窗口）

> ⚠️ **注意事项**
>
> 1. 仅在绑定了 IAM 角色的 ECS 实例上可用。
> 2. 显式传入 `roleName` 或设置 `VOLCENGINE_ECS_METADATA` 可避免歧义；否则 SDK 会从 IMDS 自动探测角色名。

| 环境变量                           | 说明                                                  |
| ---------------------------------- | ----------------------------------------------------- |
| `VOLCENGINE_ECS_METADATA`          | 指定 ECS 实例角色名；未设置时从 IMDS 自动探测         |
| `VOLCENGINE_ECS_METADATA_DISABLED` | 设为 `true` 禁用 IMDS 凭证获取                        |

```typescript
import { EcsRoleCredentialProvider } from "@volcengine/sdk-core";
import { ECSClient } from "@volcengine/ecs";

// 显式指定角色名；省略 roleName 时读取 VOLCENGINE_ECS_METADATA 或从 IMDS 自动探测。
const credentialProvider = new EcsRoleCredentialProvider({
  roleName: "your-ecs-role-name",
});

const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

### DefaultCredentialProvider（默认凭证链）

`DefaultCredentialProvider` 会按以下顺序尝试获取凭证，返回第一个成功的结果：

1. **EnvironmentVariableCredentialProvider** — 从环境变量读取
2. **OidcCredentialProvider** — 通过 OIDC 获取临时凭证
3. **CLIConfigCredentialProvider** — 从 CLI 配置文件读取
4. **EcsRoleCredentialProvider** — 通过 ECS IMDS 获取临时凭证（`VOLCENGINE_ECS_METADATA_DISABLED=true` 时跳过）

```typescript
import { ECSClient } from "@volcengine/ecs";
import { DefaultCredentialProvider } from "@volcengine/sdk-core";

// 基本用法
const credentialProvider = new DefaultCredentialProvider();

const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

使用 `DefaultCredentialProvider` 后，SDK 会自动遍历凭证链，无需手动指定 AK/SK。

---

[← 概览](0-Overview-zh.md) | 访问凭据 [(English)](1-Credentials.md) | [Endpoint 配置 →](2-Endpoint-zh.md)
