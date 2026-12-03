import fs from "fs";
import http from "http";
import https from "https";
import path from "path";
import { URL } from "url";
import type { CredentialValue, Provider } from "./types";
import { EcsRoleCredentialProvider } from "./EcsRoleCredentialProvider";
import { OidcCredentialProvider } from "./OidcCredentialProvider";
import { StsAssumeRoleProvider } from "./StsAssumeRoleProvider";
import { loadEnv } from "../utils/env";
import { validateRegion } from "../utils/endpoint-validation";
import {
  CONSOLE_LOGIN_BASELINE_KEYS,
  SSO_BASELINE_KEYS,
  consoleLoginAccessTokenJson,
  formatRfc3339,
  loginTokenCachePath,
  persistRefreshedToken,
  ssoTokenCachePath,
} from "./CLITokenCacheStore";

const DEFAULT_REGION = "cn-beijing";
const MODE_AK = "ak";
// 用 AK/SK 调 STS AssumeRole 扮演 IAM 角色的模式，规范名称为 iamrole。
const MODE_IAM_ROLE = "iamrole";
// 兼容别名：ramrolearn 为历史名称，行为与 iamrole 完全相同。
const MODE_RAM_ROLE_ARN = "ramrolearn";

const MODE_OIDC = "oidc";
const MODE_ECS_ROLE = "ecsrole";
const MODE_SSO = "sso";
const MODE_CONSOLE_LOGIN = "console-login";
const MODE_STS_TOKEN = "ststoken";
const SSO_CACHE_DIR = "sso/cache";
const LOGIN_CACHE_DIR = "login/cache";
const LOGIN_CACHE_DIRECTORY_ENV = "VOLCENGINE_LOGIN_CACHE_DIRECTORY";
const OAUTH_TOKEN_PATH = "/token";
const DEFAULT_CONSOLE_LOGIN_ENDPOINT = "https://signin.volcengine.com";
const CONSOLE_LOGIN_TOKEN_PATH = "/authorize/oauth/token";
const PORTAL_ROLE_CREDENTIALS_PATH = "/federation/credentials";
const PORTAL_TOKEN_HEADER = "x-bd-cloudidentity-bearer-token";
const EXPIRE_BUFFER_MS = 60_000;

/**
 * 解析 CLI 配置文件路径（CLIConfigCredentialProvider 与 CLIOrDefaultCredentialProvider 共用）。
 * 优先级：configPath 参数 > VOLCENGINE_CLI_CONFIG_FILE 环境变量（相对路径基于用户主目录）> ~/.volcengine/config.json。
 *
 * @internal
 */
export function resolveCliConfigFilePath(configPath?: string): string {
  if (configPath) {
    return path.resolve(configPath);
  }
  // 兼容 Windows（USERPROFILE）和 Unix（HOME）
  const homeDir = process.env.HOME || process.env.USERPROFILE;
  if (!homeDir) {
    throw new Error(
      "HOME / USERPROFILE environment variable is not set; unable to locate config file",
    );
  }
  // 优先使用环境变量指定的配置文件路径
  const configFilePath = loadEnv()?.credentials?.configFilePath;
  if (configFilePath) {
    return path.resolve(homeDir, configFilePath);
  }
  return path.resolve(homeDir, ".volcengine/config.json");
}

/**
 * 内部 Provider：将一份带过期时间的 STS 临时凭证缓存为 Provider，
 * 用于 SSO / console-login / StsToken 模式，避免每次重新走完整流程。
 *
 * 调用方应在每次使用前检查 isExpired()，已过期则清空 delegate 重新走流程。
 */
class ExpiringCredentialDelegate implements Provider {
  readonly providerName: string;
  private readonly credentials: CredentialValue;
  private readonly expiresAtMs: number;

  constructor(
    credentials: CredentialValue,
    expiresAtMs: number,
    providerName: string,
  ) {
    this.credentials = credentials;
    this.expiresAtMs = expiresAtMs;
    this.providerName = providerName;
  }

  isExpired(): boolean {
    return Date.now() >= this.expiresAtMs - EXPIRE_BUFFER_MS;
  }

  async resolveCredentials(): Promise<CredentialValue> {
    return this.credentials;
  }
}

export interface CLIConfigCredentialProviderOptions {
  /**
   * CLI 配置文件路径；未设置时按 VOLCENGINE_CLI_CONFIG_FILE 环境变量 >
   * ~/.volcengine/config.json 解析。
   */
  configPath?: string;
  /**
   * profile 名称；未设置时按 VOLCENGINE_PROFILE / VOLCSTACK_PROFILE >
   * configData.current > default 解析。
   */
  profile?: string;
}

/** refreshCliCredentials 的返回结果。 */
export interface RefreshCliCredentialsResult {
  /** 可用的凭证。只要 refreshCliCredentials 未抛错就有效。 */
  credentials: CredentialValue;
  /** 本次是否调用了 OAuth refresh；cache 中的 token 仍有效时为 false。 */
  refreshed: boolean;
  /** 刷新结果是否已写回 token cache。 */
  persisted: boolean;
  /**
   * 写回失败的原因（如目录不可写、磁盘已满）。凭证本身仍然可用，下一个进程会
   * 重新刷新。其他进程正在写回、cache 已被 logout 删除或已被其他进程更新时
   * 不写回，此时 persisted 为 false 且 persistError 为 undefined。
   */
  persistError?: Error;
}

interface RefreshOutcome {
  refreshed: boolean;
  persisted: boolean;
  persistError?: Error;
}

/** 记录每个 provider 最近一次 console-login / SSO 刷新与写回的结果。 */
const refreshOutcomes = new WeakMap<
  CLIConfigCredentialProvider,
  RefreshOutcome
>();

/**
 * 从 CLI 配置文件 ~/.volcengine/config.json 读取凭证。
 *
 * 配置文件路径优先级：
 *   1. options.configPath（如果设置）
 *   2. 环境变量 VOLCENGINE_CLI_CONFIG_FILE（如果设置）
 *   3. ${HOME || USERPROFILE}/.volcengine/config.json
 *
 * Profile 选择：
 *   - options.profile > VOLCENGINE_PROFILE / VOLCSTACK_PROFILE > configData.current > default
 *
 * 按 profile.mode（大小写不敏感）分发，空 mode 等价于 ak。
 *
 * sso / console-login 模式：每次需要续期时都从磁盘重新读取 token cache（可复用
 * ve 或其他进程写回的结果）；cache 中 access_token 未进入 60 秒到期窗口则直接
 * 使用，否则用 cache 中的 refresh_token 刷新。本类只在内存中保存刷新结果，不写
 * 任何文件；需要写回 cache 时使用 refreshCliCredentials 或
 * PersistentCLIConfigCredentialProvider。
 */
export class CLIConfigCredentialProvider implements Provider {
  readonly providerName = "CLIConfigCredentialProvider";

  private delegate?: Provider;
  private forceCredentialRefresh = false;
  async invalidateCredentials(): Promise<void> {
    const delegate = this.delegate as (Provider & { invalidateCredentials?(): Promise<void> | void }) | undefined;
    await delegate?.invalidateCredentials?.();
    this.delegate = undefined;
    this.forceCredentialRefresh = true;
  }
  private profileName = "default";
  private pending?: Promise<CredentialValue>;
  private readonly options: CLIConfigCredentialProviderOptions;

  constructor(options: CLIConfigCredentialProviderOptions = {}) {
    this.options = { ...options };
  }

  /** 为 true 时按共享 cache 协议把刷新后的 token 写回 cache。 */
  protected persistTokenCache(): boolean {
    return false;
  }

  async resolveCredentials(): Promise<CredentialValue> {
    if (this.delegate) {
      // 对于带过期时间的 delegate（SSO/console-login/StsToken），过期后清空重走流程
      if (
        this.delegate instanceof ExpiringCredentialDelegate &&
        this.delegate.isExpired()
      ) {
        this.delegate = undefined;
      } else {
        return this.delegate.resolveCredentials();
      }
    }

    // 进程内并发调用共享同一次解析 / 刷新。
    if (!this.pending) {
      this.pending = this.resolveFromConfig().finally(() => {
        this.pending = undefined;
      });
    }
    return this.pending;
  }

  private async resolveFromConfig(): Promise<CredentialValue> {
    refreshOutcomes.set(this, { refreshed: false, persisted: false });
    const configPath = this.resolveConfigPath();

    if (!fs.existsSync(configPath)) {
      throw new Error(
        `${this.providerName}: config file not found at '${configPath}'.`,
      );
    }

    let configData: any;
    try {
      configData = JSON.parse(
        fs.readFileSync(configPath, { encoding: "utf-8" }),
      );
    } catch (err: any) {
      throw new Error(
        `${this.providerName}: failed to parse config file '${configPath}': ${err.message}`,
      );
    }

    const profileName = this.resolveProfileName(configData);
    this.profileName = profileName;
    const profile = configData?.profiles?.[profileName];

    if (!profile) {
      throw new Error(
        `${this.providerName}: profile '${profileName}' not found in config file.`,
      );
    }

    const mode = String(profile.mode || "")
      .trim()
      .toLowerCase();

    switch (mode) {
      case "":
      case MODE_AK:
        return this.resolveAK(profile);
      case MODE_IAM_ROLE:
      case MODE_RAM_ROLE_ARN: // 兼容别名
        return this.resolveIamRole(profile);
      case MODE_OIDC:
        return this.resolveOIDC(profile);
      case MODE_ECS_ROLE:
        return this.resolveEcsRole(profile);
      case MODE_SSO:
        return this.resolveSSO(profile, configData, configPath);
      case MODE_CONSOLE_LOGIN:
        return this.resolveConsoleLogin(profile, configPath);
      case MODE_STS_TOKEN:
        return this.resolveCachedStsToken(profile, mode);
      default:
        throw new Error(`${this.providerName}: unsupported mode: ${mode}`);
    }
  }

  private resolveAK(profile: any): CredentialValue {
    const accessKeyId: string | undefined = profile["access-key"];
    const secretAccessKey: string | undefined = profile["secret-key"];

    if (!accessKeyId || !secretAccessKey) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' does not contain valid access-key and secret-key.`,
      );
    }

    return {
      accessKeyId,
      secretAccessKey,
      sessionToken: profile["session-token"] || undefined,
      providerName: this.providerName,
    };
  }

  private resolveIamRole(profile: any): Promise<CredentialValue> {
    const accessKeyId: string | undefined = profile["access-key"];
    const secretAccessKey: string | undefined = profile["secret-key"];
    const accountId: string | undefined = this.trimToUndefined(
      profile["account-id"],
    );
    const roleName: string | undefined = this.trimToUndefined(
      profile["role-name"],
    );
    const roleTrn: string | undefined =
      this.trimToUndefined(profile["role-trn"]) ||
      (accountId && roleName
        ? `trn:iam::${accountId}:role/${roleName}`
        : undefined);

    if (!accessKeyId || !secretAccessKey) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' mode is iamrole but access-key/secret-key is not set.`,
      );
    }
    if (!roleTrn) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' mode is iamrole but role-trn (or account-id/role-name) is not set.`,
      );
    }

    this.delegate = new StsAssumeRoleProvider({
      accessKeyId,
      secretAccessKey,
      roleTrn,
      region: this.trimToUndefined(profile.region) || DEFAULT_REGION,
      protocol: profile["disable-ssl"] ? "http" : "https",
      durationSeconds: 3600,
    });
    return this.delegate.resolveCredentials();
  }

  private resolveOIDC(profile: any): Promise<CredentialValue> {
    const roleTrn = this.trimToUndefined(profile["role-trn"]);
    const oidcTokenFile = this.trimToUndefined(profile["oidc-token-file"]);

    if (!roleTrn) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' mode is OIDC but role-trn is not set.`,
      );
    }
    if (!oidcTokenFile) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' mode is OIDC but oidc-token-file is not set.`,
      );
    }

    this.delegate = new OidcCredentialProvider({
      roleTrn,
      oidcTokenFile,
      region: this.trimToUndefined(profile.region) || DEFAULT_REGION,
      protocol: profile["disable-ssl"] ? "http" : "https",
      durationSeconds: 3600,
    });
    return this.delegate.resolveCredentials();
  }

  private resolveEcsRole(profile: any): Promise<CredentialValue> {
    const roleName = this.trimToUndefined(profile["role-name"]);
    if (!roleName) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' mode is EcsRole but role-name is not set.`,
      );
    }

    this.delegate = new EcsRoleCredentialProvider({ roleName });
    return this.delegate.resolveCredentials();
  }

  private resolveCachedStsToken(profile: any, mode: string): CredentialValue {
    const expiration = profile["sts-expiration"];
    if (expiration === undefined || expiration === null || expiration === "") {
      const credentials = this.resolveAK(profile);
      if (!credentials.sessionToken) {
        throw new Error(
          `${this.providerName}: profile '${this.profileName}' mode is ${mode} but session-token is not set.`,
        );
      }
      return credentials;
    }

    const cached = this.tryResolveCachedStsToken(profile);
    if (!cached) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' ${mode} STS temporary credentials have expired.`,
      );
    }
    this.delegate = new ExpiringCredentialDelegate(
      cached.credentials,
      cached.expiresAtMs,
      this.providerName,
    );
    return cached.credentials;
  }

  private tryResolveCachedStsToken(
    profile: any,
  ): { credentials: CredentialValue; expiresAtMs: number } | undefined {
    const expiration = profile["sts-expiration"];
    if (expiration === undefined || expiration === null || expiration === "") {
      return undefined;
    }
    const expiredTime = this.parseUnixTimestamp(Number(expiration));
    if (Number.isNaN(expiredTime.getTime())) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' has an invalid sts-expiration.`,
      );
    }
    if (Date.now() > expiredTime.getTime()) {
      return undefined;
    }

    const credentials = this.resolveAK(profile);
    if (!credentials.sessionToken) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' STS temporary credentials do not contain session-token.`,
      );
    }
    return { credentials, expiresAtMs: expiredTime.getTime() };
  }

  private async resolveSSO(
    profile: any,
    configData: any,
    configPath: string,
  ): Promise<CredentialValue> {
    // region 会被拼进 cloudidentity 主机名。读取 profile 后、命中内联 STS 缓存快路径前
    // 先校验，让非法 region 配置第一时间暴露，而不是等缓存过期后才报错。
    // session 此处仅宽松查找（缺失不抛错），以保持缓存命中时无需 sso-session 的既有行为。
    const sessionName = this.trimToUndefined(profile["sso-session-name"]);
    const session = sessionName
      ? configData?.["sso-session"]?.[sessionName]
      : undefined;
    const region =
      this.trimToUndefined(session?.region) ||
      this.trimToUndefined(profile.region) ||
      DEFAULT_REGION;
    validateRegion(region);

    const cached = this.forceCredentialRefresh ? undefined : this.tryResolveSsoCachedStsToken(profile);
    if (cached) {
      this.delegate = new ExpiringCredentialDelegate(
        cached.credentials,
        cached.expiresAtMs,
        this.providerName,
      );
      return cached.credentials;
    }

    if (!sessionName) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' mode is sso but sso-session-name is not set.`,
      );
    }

    if (!session) {
      throw new Error(
        `${this.providerName}: sso-session '${sessionName}' not found in config file.`,
      );
    }

    const startUrl = this.trimToUndefined(session["start-url"]);
    if (!startUrl) {
      throw new Error(
        `${this.providerName}: sso-session '${sessionName}' does not contain start-url.`,
      );
    }

    const tokenCachePath = this.resolveSsoTokenCachePath(
      configPath,
      startUrl,
      sessionName,
    );

    // 每次续期都从磁盘重新读取 token cache，复用 ve 或其他进程写回的结果；
    // cache 已被删除（ve sso logout）时报错，不会用内存中旧的 refresh_token 续期。
    const { cache: tokenCache, text: tokenCacheText } =
      this.loadSsoTokenCache(tokenCachePath);

    let accessToken = this.trimToUndefined(tokenCache.access_token);

    if (!accessToken) {
      throw new Error(
        `${this.providerName}: SSO token cache '${tokenCachePath}' does not contain access_token; please run 've sso login' to re-authenticate.`,
      );
    }

    if (this.isSsoAccessTokenExpired(tokenCache.expires_at, tokenCachePath)) {
      const refreshed = await this.refreshSsoAccessToken(
        tokenCache,
        region,
        tokenCachePath,
      );
      accessToken = refreshed.accessToken;
      const outcome = this.markRefreshed();
      if (this.persistTokenCache()) {
        // 先写回 OAuth token，再调 Portal；角色 STS 只保存在内存中。
        const patch: Record<string, string> = {
          access_token: JSON.stringify(refreshed.accessToken),
          expires_at: JSON.stringify(refreshed.expiresAt),
        };
        if (refreshed.refreshToken) {
          patch.refresh_token = JSON.stringify(refreshed.refreshToken);
        }
        Object.assign(
          outcome,
          persistRefreshedToken(
            tokenCachePath,
            tokenCacheText,
            SSO_BASELINE_KEYS,
            patch,
          ),
        );
      }
    }

    const credentials = await this.getSsoRoleCredentials(accessToken, profile, region);
    this.forceCredentialRefresh = false;
    return credentials;
  }

  /**
   * SSO 模式下读取 profile 内联的 STS 临时凭证快路径。
   *
   * 与 Python `_try_cached_sts_credentials` 对齐：sts-expiration 缺失/无效/已过期，
   * 或 access-key/secret-key 缺失时，返回 undefined 以回退到完整 SSO 流程，而不是抛错。
   * session-token 在 SSO 模式下可选。
   */
  private tryResolveSsoCachedStsToken(
    profile: any,
  ): { credentials: CredentialValue; expiresAtMs: number } | undefined {
    const expiration = profile["sts-expiration"];
    if (expiration === undefined || expiration === null || expiration === "") {
      return undefined;
    }
    const expValue = Number(expiration);
    if (!expValue || expValue <= 0) {
      return undefined;
    }
    const expiredTime = this.parseUnixTimestamp(expValue);
    if (
      Number.isNaN(expiredTime.getTime()) ||
      Date.now() >= expiredTime.getTime()
    ) {
      return undefined;
    }

    const accessKeyId = this.trimToUndefined(profile["access-key"]);
    const secretAccessKey = this.trimToUndefined(profile["secret-key"]);
    if (!accessKeyId || !secretAccessKey) {
      return undefined;
    }

    return {
      credentials: {
        accessKeyId,
        secretAccessKey,
        sessionToken: this.trimToUndefined(profile["session-token"]),
        providerName: this.providerName,
      },
      expiresAtMs: expiredTime.getTime(),
    };
  }

  private async resolveConsoleLogin(
    profile: any,
    configPath: string,
  ): Promise<CredentialValue> {
    const loginSession = this.trimToUndefined(profile["login-session"]);
    if (!loginSession) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' mode is console-login but login-session is not set; run 've login' first.`,
      );
    }

    const cacheDir =
      process.env[LOGIN_CACHE_DIRECTORY_ENV] ||
      path.join(path.dirname(configPath), LOGIN_CACHE_DIR);
    const cachePath = loginTokenCachePath(cacheDir, loginSession);

    // 每次续期都从磁盘重新读取 login cache，复用 ve 或其他进程写回的结果；
    // cache 已被删除（ve logout）时报错，不会用内存中旧的 refresh_token 续期。
    const { cache: tokenCache, text: tokenCacheText } =
      this.loadConsoleLoginCache(cachePath);

    const cached = this.forceCredentialRefresh ? undefined : this.tryApplyConsoleLoginCache(tokenCache, cachePath);
    if (cached) {
      this.delegate = new ExpiringCredentialDelegate(
        cached.credentials,
        cached.expiresAtMs,
        this.providerName,
      );
      return cached.credentials;
    }

    const credentials = await this.refreshConsoleLoginWithOAuth(
      tokenCache,
      tokenCacheText,
      cachePath,
    );
    this.forceCredentialRefresh = false;
    return credentials;
  }

  private loadConsoleLoginCache(cachePath: string): {
    cache: any;
    text: string;
  } {
    let text: string;
    try {
      text = fs.readFileSync(cachePath, { encoding: "utf-8" });
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        throw new Error(
          `${this.providerName}: console-login token cache file '${cachePath}' does not exist; please run 've login' to re-authenticate.`,
        );
      }
      throw new Error(
        `${this.providerName}: failed to read console-login token cache '${cachePath}': ${err.message}`,
      );
    }

    try {
      return { cache: JSON.parse(text), text };
    } catch (err: any) {
      throw new Error(
        `${this.providerName}: failed to parse console-login token cache '${cachePath}': ${err.message}; please run 've login' to re-authenticate.`,
      );
    }
  }

  private tryApplyConsoleLoginCache(
    tokenCache: any,
    cachePath: string,
  ): { credentials: CredentialValue; expiresAtMs: number } | undefined {
    const expiresAtMs = this.getConsoleLoginCacheExpiresAt(
      tokenCache,
      cachePath,
    );
    if (Date.now() >= expiresAtMs - EXPIRE_BUFFER_MS) {
      return undefined;
    }

    try {
      return {
        credentials: this.parseConsoleLoginAccessToken(
          tokenCache.access_token,
          cachePath,
        ),
        expiresAtMs,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * 用 cache 中的 refresh_token 调 OAuth refresh。默认只在内存中使用新 token；
   * persistTokenCache() 为 true 时再按共享 cache 协议写回（见 CLITokenCacheStore）。
   */
  private async refreshConsoleLoginWithOAuth(
    tokenCache: any,
    tokenCacheText: string,
    cachePath: string,
  ): Promise<CredentialValue> {
    const refreshToken = this.trimToUndefined(tokenCache.refresh_token);
    const clientId = this.trimToUndefined(tokenCache.client_id);
    const endpoint =
      this.trimToUndefined(tokenCache.endpoint_url) ||
      DEFAULT_CONSOLE_LOGIN_ENDPOINT;
    const scope = this.trimToUndefined(tokenCache.scope);

    if (!refreshToken) {
      throw new Error(
        `${this.providerName}: console-login cache lacks refresh_token; please run 've login' first.`,
      );
    }
    if (!clientId) {
      throw new Error(
        `${this.providerName}: console-login cache lacks client_id; please run 've login' to regenerate.`,
      );
    }

    const requestBody: Record<string, string> = {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
    };
    if (scope) {
      requestBody.scope = scope;
    }

    const issuedAt = new Date();
    let tokenResp: any;
    try {
      tokenResp = await this.requestFormUrlEncoded(
        `${endpoint.replace(/\/+$/, "")}${CONSOLE_LOGIN_TOKEN_PATH}`,
        requestBody,
      );
    } catch (err: any) {
      if (this.isInvalidGrantError(err)) {
        throw new Error(
          `${this.providerName}: console-login refresh token has been rejected by signin service; please run 've login' to re-authenticate. underlying error: ${err.message}`,
        );
      }
      throw err;
    }
    const accessToken = tokenResp.access_token;
    const expiresIn = Number(tokenResp.expires_in);
    if (!accessToken || !expiresIn || expiresIn <= 0) {
      throw new Error(
        `${this.providerName}: console-login refresh response missing access_token or expires_in`,
      );
    }

    let credentials: CredentialValue;
    try {
      credentials = this.parseConsoleLoginAccessToken(accessToken, cachePath);
    } catch {
      throw new Error(
        `${this.providerName}: console-login refresh succeeded but the new access_token could not be parsed into STS credentials`,
      );
    }
    this.delegate = new ExpiringCredentialDelegate(
      credentials,
      issuedAt.getTime() + expiresIn * 1000,
      this.providerName,
    );
    const outcome = this.markRefreshed();
    if (!this.persistTokenCache()) {
      return credentials;
    }

    const patch: Record<string, string> = {
      access_token: consoleLoginAccessTokenJson(accessToken),
      issued_at: JSON.stringify(formatRfc3339(issuedAt)),
      expires_in: JSON.stringify(expiresIn),
    };
    // refresh_token 等字段仅当服务端返回新值时更新（与 ve cli 行为对齐）。
    for (const key of ["refresh_token", "token_type", "id_token", "scope"]) {
      if (this.trimToUndefined(tokenResp[key])) {
        patch[key] = JSON.stringify(tokenResp[key]);
      }
    }
    Object.assign(
      outcome,
      persistRefreshedToken(
        cachePath,
        tokenCacheText,
        CONSOLE_LOGIN_BASELINE_KEYS,
        patch,
      ),
    );
    return credentials;
  }

  /** 标记本次解析调用了 OAuth refresh，返回可继续填写写回结果的 outcome。 */
  private markRefreshed(): RefreshOutcome {
    const outcome: RefreshOutcome = { refreshed: true, persisted: false };
    refreshOutcomes.set(this, outcome);
    return outcome;
  }

  private parseConsoleLoginAccessToken(
    accessToken: unknown,
    cachePath: string,
  ): CredentialValue {
    let stsCredentials: any;
    if (typeof accessToken === "string") {
      try {
        stsCredentials = JSON.parse(accessToken);
      } catch (err: any) {
        throw new Error(
          `${this.providerName}: failed to parse console-login access_token in '${cachePath}': ${err.message}`,
        );
      }
    } else if (typeof accessToken === "object" && accessToken !== null) {
      stsCredentials = accessToken;
    } else {
      throw new Error(
        `${this.providerName}: console-login token cache '${cachePath}' does not contain valid access_token.`,
      );
    }

    const accessKeyId = this.trimToUndefined(stsCredentials.access_key_id);
    const secretAccessKey = this.trimToUndefined(
      stsCredentials.secret_access_key,
    );
    const sessionToken = this.trimToUndefined(stsCredentials.session_token);
    if (!accessKeyId || !secretAccessKey || !sessionToken) {
      throw new Error(
        `${this.providerName}: console-login access_token in '${cachePath}' is missing STS credential fields.`,
      );
    }

    return {
      accessKeyId,
      secretAccessKey,
      sessionToken,
      providerName: this.providerName,
    };
  }

  private getConsoleLoginCacheExpiresAt(
    tokenCache: any,
    cachePath: string,
  ): number {
    const issuedAt = this.trimToUndefined(tokenCache.issued_at);
    const expiresIn = Number(tokenCache.expires_in);
    if (!issuedAt) {
      throw new Error(
        `${this.providerName}: console-login token cache '${cachePath}' does not contain issued_at.`,
      );
    }
    if (!expiresIn || expiresIn <= 0) {
      throw new Error(
        `${this.providerName}: console-login token cache '${cachePath}' does not contain valid expires_in.`,
      );
    }

    const issuedAtMs = Date.parse(issuedAt);
    if (Number.isNaN(issuedAtMs)) {
      throw new Error(
        `${this.providerName}: failed to parse console-login issued_at in '${cachePath}'.`,
      );
    }
    return issuedAtMs + expiresIn * 1000;
  }

  private resolveSsoTokenCachePath(
    configPath: string,
    startUrl: string,
    sessionName: string,
  ): string {
    return ssoTokenCachePath(
      path.join(path.dirname(configPath), SSO_CACHE_DIR),
      startUrl,
      sessionName,
    );
  }

  private loadSsoTokenCache(tokenCachePath: string): {
    cache: any;
    text: string;
  } {
    let text: string;
    try {
      text = fs.readFileSync(tokenCachePath, { encoding: "utf-8" });
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        throw new Error(
          `${this.providerName}: SSO token cache file not found at '${tokenCachePath}'; please run 've sso login' to re-authenticate.`,
        );
      }
      throw new Error(
        `${this.providerName}: failed to read SSO token cache '${tokenCachePath}': ${err.message}; please run 've sso login' to re-authenticate.`,
      );
    }

    try {
      return { cache: JSON.parse(text), text };
    } catch (err: any) {
      throw new Error(
        `${this.providerName}: failed to parse SSO token cache '${tokenCachePath}': ${err.message}; please run 've sso login' to re-authenticate.`,
      );
    }
  }

  private isSsoAccessTokenExpired(
    expiresAt: unknown,
    tokenCachePath: string,
  ): boolean {
    const value = this.trimToUndefined(expiresAt);
    if (!value) {
      // 与 Python SDK 对齐：expires_at 缺失时不视为过期，继续用现有 access_token。
      return false;
    }
    const expiresAtMs = Date.parse(value);
    if (Number.isNaN(expiresAtMs)) {
      throw new Error(
        `${this.providerName}: failed to parse expires_at in '${tokenCachePath}'; please run 've sso login' to re-authenticate.`,
      );
    }
    // 与 console-login 一致：进入 60 秒到期窗口即视为过期。
    return Date.now() >= expiresAtMs - EXPIRE_BUFFER_MS;
  }

  /**
   * 用 cache 中的 refresh_token 调 OAuth /token 续期，返回新的 token；
   * 是否写回 cache 由调用方决定。
   */
  private async refreshSsoAccessToken(
    tokenCache: any,
    region: string,
    tokenCachePath: string,
  ): Promise<{
    accessToken: string;
    expiresAt: string;
    refreshToken?: string;
  }> {
    const refreshToken = this.trimToUndefined(tokenCache.refresh_token);
    const clientId = this.trimToUndefined(tokenCache.client_id);
    const clientSecret = this.trimToUndefined(tokenCache.client_secret);

    if (!refreshToken) {
      throw new Error(
        `${this.providerName}: SSO token cache '${tokenCachePath}' does not contain refresh_token; please run 've sso login' to re-authenticate.`,
      );
    }

    const clientSecretExpiresAt = Number(tokenCache.client_secret_expires_at);
    if (clientSecretExpiresAt && clientSecretExpiresAt > 0) {
      const secretExpiresAt = this.parseUnixTimestamp(clientSecretExpiresAt);
      if (
        Number.isNaN(secretExpiresAt.getTime()) ||
        Date.now() >= secretExpiresAt.getTime()
      ) {
        throw new Error(
          `${this.providerName}: refresh token in '${tokenCachePath}' has expired; please run 've sso login' to re-authenticate.`,
        );
      }
    }

    if (!clientId || !clientSecret) {
      throw new Error(
        `${this.providerName}: SSO token cache '${tokenCachePath}' does not contain client_id/client_secret; please run 've sso login' to re-authenticate.`,
      );
    }

    const tokenUrl = `https://cloudidentity-oauth.${region}.volces.com${OAUTH_TOKEN_PATH}`;
    let tokenResp: any;
    try {
      tokenResp = await this.requestJson("POST", tokenUrl, {
        grant_type: "refresh_token",
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      });
    } catch (err: any) {
      if (this.isInvalidGrantError(err)) {
        throw new Error(
          `${this.providerName}: SSO refresh token has been rejected by the authorization server; please run 've sso login' to re-authenticate. underlying error: ${err.message}`,
        );
      }
      throw err;
    }

    const accessToken = this.trimToUndefined(tokenResp.access_token);
    if (!accessToken) {
      throw new Error(
        `${this.providerName}: OAuth token response did not contain access_token; please run 've sso login' to re-authenticate.`,
      );
    }
    if (!tokenResp.expires_in || Number(tokenResp.expires_in) <= 0) {
      throw new Error(
        `${this.providerName}: OAuth token response did not contain valid expires_in; please run 've sso login' to re-authenticate.`,
      );
    }

    // refresh_token 仅当服务端返回新值时更新。
    return {
      accessToken,
      expiresAt: formatRfc3339(
        new Date(Date.now() + Number(tokenResp.expires_in) * 1000),
      ),
      refreshToken: this.trimToUndefined(tokenResp.refresh_token),
    };
  }

  private async getSsoRoleCredentials(
    accessToken: string,
    profile: any,
    region: string,
  ): Promise<CredentialValue> {
    const accountId = this.trimToUndefined(profile["account-id"]);
    const roleName = this.trimToUndefined(profile["role-name"]);
    if (!accountId) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' mode is sso but account-id is not set.`,
      );
    }
    if (!roleName) {
      throw new Error(
        `${this.providerName}: profile '${this.profileName}' mode is sso but role-name is not set.`,
      );
    }

    const endpoint = new URL(
      `https://cloudidentity-portal.${region}.volces.com${PORTAL_ROLE_CREDENTIALS_PATH}`,
    );
    endpoint.searchParams.set("account_id", accountId);
    endpoint.searchParams.set("role_name", roleName);

    const resp = await this.requestJson("GET", endpoint.toString(), undefined, {
      Accept: "application/json",
      [PORTAL_TOKEN_HEADER]: accessToken,
    });
    const credentials = resp?.Result?.RoleCredentials;

    if (!credentials?.AccessKeyId || !credentials?.SecretAccessKey) {
      throw new Error(
        `${this.providerName}: Portal response missing AccessKeyId/SecretAccessKey.`,
      );
    }

    const value: CredentialValue = {
      accessKeyId: credentials.AccessKeyId,
      secretAccessKey: credentials.SecretAccessKey,
      sessionToken: credentials.SessionToken || undefined,
      providerName: this.providerName,
    };

    // 基于 Portal 响应的 Expiration 建立 delegate 缓存；未提供时按默认 1 小时
    const rawExpiration = credentials.Expiration;
    let expiresAtMs: number;
    if (
      rawExpiration !== undefined &&
      rawExpiration !== null &&
      rawExpiration !== ""
    ) {
      const expiredTime = this.parseUnixTimestamp(Number(rawExpiration));
      if (Number.isNaN(expiredTime.getTime())) {
        throw new Error(
          `${this.providerName}: invalid Expiration in SSO Portal response`,
        );
      }
      expiresAtMs = expiredTime.getTime();
    } else {
      expiresAtMs = Date.now() + 3600 * 1000;
    }
    this.delegate = new ExpiringCredentialDelegate(
      value,
      expiresAtMs,
      this.providerName,
    );

    return value;
  }

  private requestJson(
    method: "GET" | "POST",
    url: string,
    body?: any,
    headers: Record<string, string> = {},
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const data = body === undefined ? undefined : JSON.stringify(body);
      const client = parsedUrl.protocol === "http:" ? http : https;

      const req = client.request(
        {
          method,
          protocol: parsedUrl.protocol,
          hostname: parsedUrl.hostname,
          port: parsedUrl.port,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          timeout: 10_000,
          headers: {
            ...(data ? { "Content-Type": "application/json" } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: any) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
          );
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf-8");
            if (
              !res.statusCode ||
              res.statusCode < 200 ||
              res.statusCode >= 300
            ) {
              const error = new Error(`HTTP ${res.statusCode}: ${raw}`) as any;
              error.statusCode = res.statusCode;
              error.rawBody = raw;
              reject(error);
              return;
            }
            try {
              resolve(raw ? JSON.parse(raw) : {});
            } catch (err: any) {
              reject(
                new Error(`failed to parse HTTP response: ${err.message}`),
              );
            }
          });
        },
      );

      req.on("error", reject);
      req.on("timeout", () => req.destroy(new Error("HTTP request timed out")));
      if (data) {
        req.write(data);
      }
      req.end();
    });
  }

  private requestFormUrlEncoded(
    url: string,
    body: Record<string, string>,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const data = new URLSearchParams(body).toString();
      const client = parsedUrl.protocol === "http:" ? http : https;

      const req = client.request(
        {
          method: "POST",
          protocol: parsedUrl.protocol,
          hostname: parsedUrl.hostname,
          port: parsedUrl.port,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          timeout: 30_000,
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: any) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
          );
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf-8");
            if (
              !res.statusCode ||
              res.statusCode < 200 ||
              res.statusCode >= 300
            ) {
              const error = new Error(`HTTP ${res.statusCode}: ${raw}`) as any;
              error.statusCode = res.statusCode;
              error.rawBody = raw;
              reject(error);
              return;
            }
            try {
              resolve(raw ? JSON.parse(raw) : {});
            } catch (err: any) {
              reject(
                new Error(`failed to parse HTTP response: ${err.message}`),
              );
            }
          });
        },
      );

      req.on("error", reject);
      req.on("timeout", () => req.destroy(new Error("HTTP request timed out")));
      req.write(data);
      req.end();
    });
  }

  private isInvalidGrantError(err: any): boolean {
    if (err?.statusCode !== 400 || !err?.rawBody) {
      return false;
    }
    try {
      const parsed = JSON.parse(err.rawBody);
      return parsed?.error === "invalid_grant";
    } catch {
      return false;
    }
  }

  /**
   * 解析配置文件路径。
   * 优先级：options.configPath > VOLCENGINE_CLI_CONFIG_FILE 环境变量 > 默认路径 (~/.volcengine/config.json)
   */
  private resolveConfigPath(): string {
    try {
      return resolveCliConfigFilePath(this.options.configPath);
    } catch (err: any) {
      throw new Error(`${this.providerName}: ${err.message}`);
    }
  }

  private resolveProfileName(configData: any): string {
    return (
      this.trimToUndefined(this.options.profile) ||
      process.env.VOLCENGINE_PROFILE ||
      process.env.VOLCSTACK_PROFILE ||
      configData?.current ||
      "default"
    );
  }

  private trimToUndefined(value: unknown): string | undefined {
    if (typeof value !== "string") {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed || undefined;
  }

  private parseUnixTimestamp(timestamp: number): Date {
    if (timestamp >= 1e18) {
      return new Date(timestamp / 1e6);
    }
    if (timestamp >= 1e15) {
      return new Date(timestamp / 1e3);
    }
    if (timestamp >= 1e12) {
      return new Date(timestamp);
    }
    return new Date(timestamp * 1000);
  }
}

/**
 * 与 CLIConfigCredentialProvider 相同，但 sso / console-login 模式续期时按共享
 * cache 协议把刷新后的 token 写回 CLI token cache，供 ve 及其他进程复用。
 *
 * 适合长期复用同一凭证对象的调用方：首次获取与后续到期续期都会写回，不必再单独
 * 调用 refreshCliCredentials。写回失败的原因可通过 lastPersistError() 获取，
 * 不影响返回的凭证。SDK 不写 config.json；SSO 的角色 STS 只保存在内存中。
 */
export class PersistentCLIConfigCredentialProvider extends CLIConfigCredentialProvider {
  protected persistTokenCache(): boolean {
    return true;
  }

  /**
   * 返回最近一次续期写回 token cache 失败的原因；未失败、未写回（其他进程正在
   * 写回、cache 已删除或已更新）或非 sso / console-login 模式时为 undefined。
   */
  lastPersistError(): Error | undefined {
    return refreshOutcomes.get(this)?.persistError;
  }
}

/**
 * 主动解析 CLI profile 的凭证；对 console-login 与 SSO 模式，token 过期时用
 * refresh_token 刷新，并按共享 cache 协议（见 CLITokenCacheStore）写回 token
 * cache，供 ve 及其他进程复用。其他模式不涉及 token cache，直接返回凭证
 * （refreshed 为 false）。
 *
 * options 的含义与 CLIConfigCredentialProvider 相同。默认的
 * CLIConfigCredentialProvider / DefaultCredentialProvider 只在内存中刷新，不写回 cache。
 */
export async function refreshCliCredentials(
  options: CLIConfigCredentialProviderOptions = {},
): Promise<RefreshCliCredentialsResult> {
  const provider = new PersistentCLIConfigCredentialProvider(options);
  const credentials = await provider.resolveCredentials();
  const outcome = refreshOutcomes.get(provider);
  return {
    credentials,
    refreshed: outcome?.refreshed ?? false,
    persisted: outcome?.persisted ?? false,
    persistError: outcome?.persistError,
  };
}
