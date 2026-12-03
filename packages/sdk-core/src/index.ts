export { Client } from "./client/Client";
export { getErrorDetails, printError } from "./utils/error-details";
export type { ErrorDetails } from "./utils/error-details";
export type { ResponseDetails } from "./types/response-details";
export { isErrorRetryable, isErrorThrottle, isErrorExpiredCreds } from "./utils/retry";
export { HttpRequestError, LogLevel, StrategyName } from "./types/types";
export type {
  ClientConfig,
  CommandOutput,
  DebugLogger,
  DebugOptions,
} from "./types/types";
export { Command } from "./command/Command";
export { buildRequestConfigFromMetaPath } from "./utils/meta";

// Credential providers
export type { CredentialValue, Provider } from "./credentials/types";
export { StaticCredentialProvider } from "./credentials/StaticCredentialProvider";
export { EnvironmentVariableCredentialProvider } from "./credentials/EnvironmentVariableCredentialProvider";
export { StsAssumeRoleProvider } from "./credentials/StsAssumeRoleProvider";
export { SamlCredentialProvider } from "./credentials/SamlCredentialProvider";
export { OidcCredentialProvider } from "./credentials/OidcCredentialProvider";
export {
  CLIConfigCredentialProvider,
  PersistentCLIConfigCredentialProvider,
  refreshCliCredentials,
} from "./credentials/CLIConfigCredentialProvider";
export type {
  CLIConfigCredentialProviderOptions,
  RefreshCliCredentialsResult,
} from "./credentials/CLIConfigCredentialProvider";
export {
  loginTokenCachePath,
  ssoTokenCachePath,
  saveTokenCacheFile,
  removeTokenCacheFile,
} from "./credentials/CLITokenCacheStore";
export { EcsRoleCredentialProvider } from "./credentials/EcsRoleCredentialProvider";
export { DefaultCredentialProvider } from "./credentials/DefaultCredentialProvider";
export { CLIOrDefaultCredentialProvider } from "./credentials/CLIOrDefaultCredentialProvider";
export type {
  CLIOrDefaultCredentialProviderOptions,
  CLIProfileSource,
} from "./credentials/CLIOrDefaultCredentialProvider";
export { presignUrl } from "./utils/signer";
export {
  EndpointValidationError,
  ErrCodeInvalidRegion,
  ErrCodeInvalidService,
  validateRegion,
  validateService,
  validateServiceAndRegion,
} from "./utils/endpoint-validation";
export { buildAuthToken } from "./feature/rds/connect";
