[← Overview](0-Overview.md) | Credentials [(中文)](1-Credentials-zh.md) | [Endpoint Configuration →](2-Endpoint.md)

---

## Credentials

To ensure secure resource access, the Volcengine Node.js SDK supports both explicit credentials and automatic resolution via `CredentialProvider`.

### CredentialProvider Overview

| Provider                                | Purpose                          | Auto-Refresh              | Typical Scenario                      |
| --------------------------------------- | -------------------------------- | ------------------------- | ------------------------------------- |
| `StaticCredentialProvider`              | Static AK/SK(/Token)             | No                        | Server-side long-term credentials     |
| `StsAssumeRoleProvider`                 | STS AssumeRole                   | Yes                       | Role assumption temporary credentials |
| `OidcCredentialProvider`                | STS AssumeRoleWithOIDC           | Yes                       | OIDC federated identity               |
| `SamlCredentialProvider`                | STS AssumeRoleWithSAML           | Yes                       | SAML federated identity               |
| `EnvironmentVariableCredentialProvider` | Read environment variables       | No                        | CI/CD, container injection            |
| `CLIConfigCredentialProvider`           | Read `~/.volcengine/config.json` | Yes for sso / console-login | Reuse CLI configuration               |
| `EcsRoleCredentialProvider`             | Read ECS IMDS                    | Yes                       | ECS instance role                     |
| `DefaultCredentialProvider`             | Default chain wrapper            | Depends on proxy Provider | No AK/SK in business code             |
| `CLIOrDefaultCredentialProvider`        | CLI profile, else default chain  | Depends on selection      | Behave like the CLI                   |

### AK/SK Configuration

AK/SK is a pair of permanent access keys created by Volcengine users in the console. The SDK uses these keys to sign each request for authentication.

> ⚠️ **Important**
>
> 1. Never embed or expose AK/SK in client-side code.
> 2. Use configuration centers or environment variables to store keys.
> 3. Configure least-privilege access policies.

#### 1. Configure in Code (⚠️ Not Recommended)

```typescript
import { ECSClient } from "@volcengine/ecs";

const client = new ECSClient({
  accessKeyId: "YOUR_AK",
  secretAccessKey: "YOUR_SK",
  region: "cn-beijing",
});
```

#### 2. Use Environment Variables (Recommended)

The SDK automatically reads the following environment variables:

- **Access Key ID**: `VOLCENGINE_ACCESS_KEY`
- **Secret Access Key**: `VOLCENGINE_SECRET_KEY`

```bash
export VOLCENGINE_ACCESS_KEY="YOUR_AK"
export VOLCENGINE_SECRET_KEY="YOUR_SK"
```

```typescript
const client = new ECSClient({ region: "cn-beijing" });
```

### STS Token Configuration

STS (Security Token Service) is a temporary credential mechanism provided by Volcengine. Developers call the STS API on the server side to obtain temporary credentials (temporary AK, SK, and Token) with a configurable expiry, suitable for scenarios with high security requirements.

> ⚠️ **Important**
>
> 1. Least privilege: only grant the minimum permissions required, avoid granting full resource/action access with \* wildcards.
> 2. Set a reasonable expiry: the shorter the safer, recommended no more than 1 hour.

```typescript
const client = new ECSClient({
  accessKeyId: "YOUR_TEMP_AK",
  secretAccessKey: "YOUR_TEMP_SK",
  sessionToken: "YOUR_SESSION_TOKEN",
  region: "cn-beijing",
});

// Or via environment variable:
// export VOLCENGINE_SESSION_TOKEN="YOUR_SESSION_TOKEN"
```

### STS AssumeRole Example

STS AssumeRole is a temporary credential mechanism provided by Volcengine. It uses an IAM sub-account role to perform the AssumeRole operation, then obtains temporary credentials to make API requests.

Reference: https://www.volcengine.com/docs/6257/86374

> ⚠️ **Important**
>
> 1. Least privilege: only grant the minimum permissions required.
> 2. Set a reasonable expiry: the shorter the safer, recommended no more than 1 hour.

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
  proxyUrl: "http://127.0.0.1:8080", // Optional: proxy address used for STS requests
  caFile: "/path/to/custom-ca.pem", // Optional: path to a custom CA certificate file
  insecureSkipVerify: false, // Optional: whether to skip TLS certificate verification, default false, for debugging only, do not use in production
});

const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

### STS AssumeRoleWithOIDC Example

`OidcCredentialProvider` obtains temporary credentials via STS `AssumeRoleWithOIDC`. Suitable for scenarios where an OIDC identity provider is already integrated. It uses an OIDC Token to perform the AssumeRoleWithOIDC operation to obtain temporary credentials for API requests.

Reference: https://www.volcengine.com/docs/6257/1494877

> ⚠️ **Important**
>
> 1. Least privilege: only grant the minimum permissions required, avoid granting full resource/action access with \* wildcards.
> 2. Set a reasonable expiry: the shorter the safer, recommended no more than 1 hour.

Supported environment variables:

| Variable                            | Description                  | Required |
| ----------------------------------- | ---------------------------- | :------: |
| `VOLCENGINE_OIDC_ROLE_TRN`          | Role TRN to assume           |    ✅    |
| `VOLCENGINE_OIDC_TOKEN_FILE`        | OIDC token file path         |    ✅    |
| `VOLCENGINE_OIDC_ROLE_SESSION_NAME` | Role session name            |    ❌    |
| `VOLCENGINE_OIDC_ROLE_POLICY`       | Session policy (JSON string) |    ❌    |
| `VOLCENGINE_OIDC_STS_ENDPOINT`      | Custom STS endpoint          |    ❌    |

```typescript
import { OidcCredentialProvider } from "@volcengine/sdk-core";
import { ECSClient } from "@volcengine/ecs";

// Explicit parameters (all options)
const credentialProvider = new OidcCredentialProvider({
  roleTrn: "trn:iam::2110400000:role/oidc-role",
  oidcTokenFile: "/path/to/oidc/token",
  roleSessionName: "my-session",
  host: "sts.volcengineapi.com",
  policy:
    '{"Statement":[{"Effect":"Allow","Action":["ecs:Describe*"],"Resource":["*"]}]}',
  proxyUrl: "http://127.0.0.1:8080", // Optional: proxy address used for STS requests
  caFile: "/path/to/custom-ca.pem", // Optional: path to a custom CA certificate file
  insecureSkipVerify: false, // Optional: whether to skip TLS certificate verification, default false, for debugging only, do not use in production
});

// Or auto-read from environment variables (no-arg constructor)
const credentialProvider2 = new OidcCredentialProvider();

const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

### STS AssumeRoleWithSAML Example

`SamlCredentialProvider` obtains temporary credentials via STS `AssumeRoleWithSAML`. Suitable for SAML federated identity scenarios. It uses a SAML assertion to perform the AssumeRoleWithSAML operation to obtain temporary credentials for API requests.

Reference: https://www.volcengine.com/docs/6257/1631607

> ⚠️ **Important**
>
> 1. Least privilege: only grant the minimum permissions required, avoid granting full resource/action access with \* wildcards.
> 2. Set a reasonable expiry: the shorter the safer, recommended no more than 1 hour.

Supported environment variables:

| Variable                       | Description                     | Required |
| ------------------------------ | ------------------------------- | :------: |
| `VOLCENGINE_SAML_ROLE_TRN`     | Role TRN to assume              |    ✅    |
| `VOLCENGINE_SAML_ACCOUNT_ID`   | Volcengine account ID           |    ✅    |
| `VOLCENGINE_SAML_PROVIDER_TRN` | SAML identity provider TRN      |    ✅    |
| `VOLCENGINE_SAML_ASSERTION`    | SAML assertion (Base64 encoded) |    ✅    |
| `VOLCENGINE_SAML_ENDPOINT`     | Custom STS endpoint             |    ❌    |
| `VOLCENGINE_SAML_POLICY`       | Session policy (JSON string)    |    ❌    |

```typescript
import { SamlCredentialProvider } from "@volcengine/sdk-core";
import { ECSClient } from "@volcengine/ecs";

// Explicit parameters (all options)
const credentialProvider = new SamlCredentialProvider({
  roleTrn: "trn:iam::2110400000:role/saml-role",
  accountId: "2110400000",
  samlProviderTrn: "trn:iam::2110400000:saml-provider/my-provider",
  samlAssertion: "BASE64_ENCODED_SAML_ASSERTION",
  host: "sts.volcengineapi.com",
  policy:
    '{"Statement":[{"Effect":"Allow","Action":["ecs:Describe*"],"Resource":["*"]}]}',
  proxyUrl: "http://127.0.0.1:8080", // Optional: proxy address used for STS requests
  caFile: "/path/to/custom-ca.pem", // Optional: path to a custom CA certificate file
  insecureSkipVerify: false, // Optional: whether to skip TLS certificate verification, default false, for debugging only, do not use in production
});

// Or auto-read from environment variables (no-arg constructor)
const credentialProvider2 = new SamlCredentialProvider();

const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

### Environment Variable Credential Provider

`EnvironmentVariableCredentialProvider` reads the following environment variables:

- `VOLCSTACK_ACCESS_KEY_ID` / `VOLCSTACK_ACCESS_KEY`
- `VOLCSTACK_SECRET_ACCESS_KEY` / `VOLCSTACK_SECRET_KEY`
- `VOLCSTACK_SESSION_TOKEN` (optional)

```typescript
import { ECSClient } from "@volcengine/ecs";
import { EnvironmentVariableCredentialProvider } from "@volcengine/sdk-core";

const credentialProvider = new EnvironmentVariableCredentialProvider();
const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

### CLI Config Credential Provider

`CLIConfigCredentialProvider` reads from `~/.volcengine/config.json` by default.

- Config file priority: `configPath` constructor option > `VOLCENGINE_CLI_CONFIG_FILE` env var > default path `~/.volcengine/config.json`
- Profile priority: `profile` constructor option > `VOLCENGINE_PROFILE` / `VOLCSTACK_PROFILE` env var > `current` in the config file > `default`

```typescript
import { ECSClient } from "@volcengine/ecs";
import { CLIConfigCredentialProvider } from "@volcengine/sdk-core";

const credentialProvider = new CLIConfigCredentialProvider();
// Or explicitly: new CLIConfigCredentialProvider({ configPath: "/path/to/config.json", profile: "dev" })
const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

#### Runtime refresh behavior (sso / console-login)

In `sso` and `console-login` modes the SDK offers two refresh styles:

- **Default (`CLIConfigCredentialProvider` / `DefaultCredentialProvider`): refresh in memory only.**
  Every renewal re-reads `~/.volcengine/login/cache/*.json` (console-login; the
  directory can be overridden with `VOLCENGINE_LOGIN_CACHE_DIRECTORY`) or
  `~/.volcengine/sso/cache/*.json` (SSO). If the cached `access_token` is not
  within the 60-second expiry window it is used directly; otherwise the cached
  `refresh_token` is exchanged via OAuth and the result is kept in memory only.
  No file is written and no lock file is created. In SSO mode the SDK then calls
  Portal `GetRoleCredentials` to obtain the STS triple.
- **Explicit refresh (`refreshCliCredentials`): refresh and write back.** Intended
  for command-line tools that consume CLI credentials: call it at the start of
  each command. When the `access_token` has expired it is refreshed and written
  back to the cache, so later processes (including the default style) reuse it
  instead of refreshing again. The result contains `credentials` plus
  `refreshed`, `persisted` and `persistError`. Other modes (such as `ak`) return
  the credentials directly with `refreshed` set to `false`.

Explicit refresh follows the shared cache protocol used by ve and all language
SDKs (see
[`CLITokenCacheStore.ts`](../packages/sdk-core/src/credentials/CLITokenCacheStore.ts) and
[`CLIConfigCredentialProvider.ts`](../packages/sdk-core/src/credentials/CLIConfigCredentialProvider.ts)):

- The OAuth refresh itself is not locked; the write-back holds
  `<cache file>.lock` (created atomically with O_EXCL). If the lock already
  exists the write-back is skipped; a lock file older than 10 seconds (by
  modification time) is treated as stale, removed, and acquisition is retried
  once. The cache is re-read after the lock is acquired; right before the rename
  the SDK re-checks that the lock is still its own and the cache is byte-identical
  to the copy re-read under the lock, and abandons the write-back if a login /
  logout happened in between (credentials are still returned). This narrows, but
  cannot fully close, the window against a concurrent login / logout: in rare
  timing, a cache may reappear once after logout, or one new login may be
  overwritten; simply run `ve logout` / `ve login` again.
- If the cache has been removed (`ve logout` / `ve sso logout`) it is not
  recreated; if another process has already updated it the write-back is
  abandoned. In both cases `persisted` is `false` and `persistError` is
  `undefined`.
- The write-back is based on the latest content on disk, replaces only the
  fields updated by this refresh, keeps every other field verbatim (including
  unknown fields such as large integers), and atomically replaces the whole file
  via a temporary file in the same directory plus rename. Concurrent writers
  always leave a complete file; the last replacement wins.
- When the write-back fails (directory not writable, disk full, ...)
  `persistError` carries the reason. The returned credentials are still valid,
  the cache file is left untouched, and the next process will refresh again. A
  write-back in progress by another process is skipped silently.
- For long-lived credential objects (e.g. long-running processes) use
  `PersistentCLIConfigCredentialProvider`; later renewals are written back as
  well, and `lastPersistError()` reports the latest write-back failure.
- The SDK never writes `config.json`; SSO role STS credentials are kept in
  memory only.
- `saveTokenCacheFile` / `removeTokenCacheFile` (for CLI login / logout) take
  priority: they remove the lock file first, then atomically write or delete the
  cache. `loginTokenCachePath` / `ssoTokenCachePath` return cache paths
  consistent with ve.

Common behavior of both styles:

- **Logout**: once the cache is removed, the SDK no longer renews with an
  in-memory `refresh_token`; STS credentials already obtained remain usable
  until they expire.
- **Invalid refresh_token**: when the server rejects the `refresh_token`, the
  SDK raises an error asking the user to re-run `ve login` (console-login) or
  `ve sso login` (SSO).
- **Concurrency**: concurrent calls on the same provider instance share a single
  resolution / refresh.

```typescript
import { refreshCliCredentials } from "@volcengine/sdk-core";

const result = await refreshCliCredentials(); // default config file; profile chosen by VOLCENGINE_PROFILE / VOLCSTACK_PROFILE > current > default
if (result.persistError) {
  // credentials are usable; only the cache write-back failed
}
console.log(result.credentials.accessKeyId);
```

### CLI Profile or Default Chain Provider

`CLIOrDefaultCredentialProvider` selects credentials the same way the `ve` CLI does:
it uses a CLI profile when one is selected and falls back to `DefaultCredentialProvider`
otherwise. It is intended for tools that should behave like `ve` (implementation:
[`CLIOrDefaultCredentialProvider.ts`](../packages/sdk-core/src/credentials/CLIOrDefaultCredentialProvider.ts)).

Selection happens once, in the constructor (options: `profile`, `configPath`):

1. Load the config file: `configPath` > `VOLCENGINE_CLI_CONFIG_FILE` > `~/.volcengine/config.json`. A missing, unreadable
   or malformed (non-JSON-object) config file is treated as "no config", like `ve`.
2. `profile` (trimmed, non-empty) is an explicit selection: the profile must exist, otherwise
   the constructor throws `profile '<name>' not found in config file.` (also when there is no
   config file). Source: `explicit`.
3. Otherwise the first non-empty value of `current` in the config file, `VOLCENGINE_PROFILE`,
   `VOLCSTACK_PROFILE` is used (**`current` takes precedence over the environment variables**,
   unlike `CLIConfigCredentialProvider` used on its own). If that profile exists it is
   selected (source `current` / `env:VOLCENGINE_PROFILE` / `env:VOLCSTACK_PROFILE`); if it does not exist the
   default chain is used, without trying the next candidate.
4. A selected profile is resolved by `CLIConfigCredentialProvider` with the profile name and
   config path passed explicitly, so environment AK/SK or profile variables never override it.
5. With no selected profile: if `VOLCENGINE_DISABLE_DEFAULT_CREDENTIALS=true` the constructor throws; otherwise
   `DefaultCredentialProvider` is used (source `default-chain`).

The instance exposes read-only `profileName` (`null` for the default chain), `source` and
`usesDefaultChain`. Like the other providers it refreshes in memory only and writes no files;
use `refreshCliCredentials` to write the CLI token cache back.

```typescript
import { ECSClient } from "@volcengine/ecs";
import { CLIOrDefaultCredentialProvider } from "@volcengine/sdk-core";

const credentialProvider = new CLIOrDefaultCredentialProvider({ profile: process.env.MY_TOOL_PROFILE });
console.log(credentialProvider.profileName, credentialProvider.source);
const client = new ECSClient({ region: "cn-beijing", credentialProvider });
```

### ECS Role Credential Provider

`EcsRoleCredentialProvider` obtains temporary credentials from the ECS Instance Metadata Service (IMDSv2):

- `roleName` priority: constructor parameter > `VOLCENGINE_ECS_METADATA` > auto-detect from IMDS
- Disable switch: `VOLCENGINE_ECS_METADATA_DISABLED=true`
- IMDS endpoint: `http://100.96.0.96` (IMDSv2 token-based authentication)
- Credentials are automatically refreshed before expiration (5-minute buffer by default)

> ⚠️ **Notes**
>
> 1. Only works on ECS instances with an IAM role attached.
> 2. Pass `roleName` explicitly or set `VOLCENGINE_ECS_METADATA` to avoid ambiguity; otherwise the SDK auto-detects the role name from IMDS.

| Variable                           | Description                                                             |
| ---------------------------------- | ----------------------------------------------------------------------- |
| `VOLCENGINE_ECS_METADATA`          | Specify ECS instance role name; if unset, auto-detected from IMDS       |
| `VOLCENGINE_ECS_METADATA_DISABLED` | Set to `true` to disable IMDS credential retrieval                      |

```typescript
import { EcsRoleCredentialProvider } from "@volcengine/sdk-core";
import { ECSClient } from "@volcengine/ecs";

// Explicit role name; omit roleName to read VOLCENGINE_ECS_METADATA or auto-detect from IMDS.
const credentialProvider = new EcsRoleCredentialProvider({
  roleName: "your-ecs-role-name",
});

// Custom timeout and retry
const credentialProvider2 = new EcsRoleCredentialProvider({
  roleName: "your-ecs-role-name",
  connectTimeout: 2, // Connect timeout (seconds), default 1
  readTimeout: 2, // Read timeout (seconds), default 1
  maxRetries: 5, // Max retry attempts, default 3
  retryInterval: 2, // Retry interval (seconds), default 1
  expiredBufferSeconds: 600, // Early refresh window (seconds), default 300
});

const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

### DefaultCredentialProvider (Default Credential Chain)

`DefaultCredentialProvider` attempts to obtain credentials in the following order, returning the first successful result:

1. **EnvironmentVariableCredentialProvider** — read from environment variables
2. **OidcCredentialProvider** — obtain temporary credentials via OIDC
3. **CLIConfigCredentialProvider** — read from CLI config file
4. **EcsRoleCredentialProvider** — obtain temporary credentials via ECS IMDS (skipped when `VOLCENGINE_ECS_METADATA_DISABLED=true`)

```typescript
import { ECSClient } from "@volcengine/ecs";
import { DefaultCredentialProvider } from "@volcengine/sdk-core";

// Basic usage
const credentialProvider = new DefaultCredentialProvider();

const client = new ECSClient({
  region: "cn-beijing",
  credentialProvider,
});
```

With `DefaultCredentialProvider`, the SDK automatically traverses the credential chain without manually specifying AK/SK.

---

[← Overview](0-Overview.md) | Credentials [(中文)](1-Credentials-zh.md) | [Endpoint Configuration →](2-Endpoint.md)
