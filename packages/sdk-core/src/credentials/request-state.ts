import type { CredentialValue, Provider } from "./types";

// Internal only: the generated STS service client must not opt into exchange rules.
export const stsCredentialExchangeClients = new WeakSet<object>();

// Associate the credentials returned by the default chain with the provider
// that supplied them, rather than consulting the chain's most recent result.
export const defaultCredentialSources = new WeakMap<CredentialValue, Provider>();
