// 凭证类型
export type { CredentialValue, Provider } from "./types";

// 凭证 Provider
export { StaticCredentialProvider } from "./StaticCredentialProvider";

export { EnvironmentVariableCredentialProvider } from "./EnvironmentVariableCredentialProvider";

export { StsAssumeRoleProvider } from "./StsAssumeRoleProvider";

export { SamlCredentialProvider } from "./SamlCredentialProvider";

export { OidcCredentialProvider } from "./OidcCredentialProvider";

export {
  CLIConfigCredentialProvider,
  PersistentCLIConfigCredentialProvider,
  refreshCliCredentials,
} from "./CLIConfigCredentialProvider";
export type {
  CLIConfigCredentialProviderOptions,
  RefreshCliCredentialsResult,
} from "./CLIConfigCredentialProvider";
export {
  loginTokenCachePath,
  ssoTokenCachePath,
  saveTokenCacheFile,
  removeTokenCacheFile,
} from "./CLITokenCacheStore";

export { EcsRoleCredentialProvider } from "./EcsRoleCredentialProvider";
export type { EcsRoleCredentialProviderOptions } from "./EcsRoleCredentialProvider";

export { DefaultCredentialProvider } from "./DefaultCredentialProvider";
export { CLIOrDefaultCredentialProvider } from "./CLIOrDefaultCredentialProvider";
export type {
  CLIOrDefaultCredentialProviderOptions,
  CLIProfileSource,
} from "./CLIOrDefaultCredentialProvider";
export type { DefaultCredentialProviderOptions } from "./DefaultCredentialProvider";
