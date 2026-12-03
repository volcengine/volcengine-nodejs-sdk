import fs from "fs";
import type { CredentialValue, Provider } from "./types";
import {
  CLIConfigCredentialProvider,
  resolveCliConfigFilePath,
} from "./CLIConfigCredentialProvider";
import { DefaultCredentialProvider } from "./DefaultCredentialProvider";

const PROFILE_ENV_VARS = ["VOLCENGINE_PROFILE", "VOLCSTACK_PROFILE"] as const;
const DISABLE_DEFAULT_CREDENTIALS_ENV = "VOLCENGINE_DISABLE_DEFAULT_CREDENTIALS";

/** CLIOrDefaultCredentialProvider 构造参数。 */
export interface CLIOrDefaultCredentialProviderOptions {
  /**
   * 显式指定的 profile（等价于 ve 的 `--profile`）。去除首尾空白后非空时生效，
   * 且必须存在于配置文件中，否则构造时抛错。
   */
  profile?: string;
  /**
   * CLI 配置文件路径；未设置时按 VOLCENGINE_CLI_CONFIG_FILE 环境变量 >
   * ~/.volcengine/config.json 解析（与 CLIConfigCredentialProvider 相同）。
   */
  configPath?: string;
}

/** 选中 profile 的来源；未选中 profile 时为 "default-chain"。 */
export type CLIProfileSource =
  | "explicit"
  | "current"
  | "env:VOLCENGINE_PROFILE"
  | "env:VOLCSTACK_PROFILE"
  | "default-chain";

/**
 * 按 ve CLI 的规则选择凭证来源：选中 CLI profile 时使用该 profile，否则使用默认凭证链。
 *
 * 选择规则（构造时一次性完成）：
 *   1. 读取配置文件（options.configPath > VOLCENGINE_CLI_CONFIG_FILE > ~/.volcengine/config.json）。
 *      文件不存在、无法读取、不是合法 JSON 对象时视为没有配置（与 ve 一致）。
 *   2. options.profile 去除首尾空白后非空：该 profile 必须存在，否则抛错；来源为 "explicit"。
 *   3. 否则依次取配置文件的 current、VOLCENGINE_PROFILE、VOLCSTACK_PROFILE 中第一个非空值
 *      （current 优先于环境变量）。该 profile 存在则使用，不存在则使用默认凭证链。
 *   4. 选中 profile 时委托给 CLIConfigCredentialProvider，并显式传入 profile 与配置文件路径，
 *      环境变量中的 AK/SK 与 profile 环境变量都不会覆盖选中的 profile。
 *   5. 未选中 profile：VOLCENGINE_DISABLE_DEFAULT_CREDENTIALS=true 时抛错，否则使用
 *      DefaultCredentialProvider。
 *
 * 与默认 Provider 一样只在内存中刷新，不写任何文件；需要写回 CLI token cache 时使用
 * refreshCliCredentials。
 */
export class CLIOrDefaultCredentialProvider implements Provider {
  readonly providerName = "CLIOrDefaultCredentialProvider";
  /** 选中的 profile 名称；使用默认凭证链时为 null。 */
  readonly profileName: string | null;
  /** profile 的选择来源。 */
  readonly source: CLIProfileSource;
  /** 是否使用默认凭证链。 */
  readonly usesDefaultChain: boolean;
  private readonly delegate: Provider;

  constructor(options: CLIOrDefaultCredentialProviderOptions = {}) {
    const { configPath, config } = loadCliConfig(options.configPath);
    const exists = (name: string | undefined): name is string =>
      Boolean(name) && hasProfile(config, name as string);

    const explicit =
      typeof options.profile === "string" ? options.profile.trim() : "";
    let name: string | undefined;
    let source: CLIProfileSource;
    if (explicit) {
      if (!exists(explicit)) {
        throw new Error(
          `${this.providerName}: profile '${explicit}' not found in config file.`,
        );
      }
      name = explicit;
      source = "explicit";
    } else {
      [name, source] = defaultProfileNameWithSource(config);
      if (!exists(name)) {
        name = undefined;
        source = "default-chain";
      }
    }

    if (name !== undefined) {
      this.profileName = name;
      this.source = source;
      this.usesDefaultChain = false;
      this.delegate = new CLIConfigCredentialProvider({
        profile: name,
        configPath,
      });
      return;
    }

    if (process.env[DISABLE_DEFAULT_CREDENTIALS_ENV] === "true") {
      throw new Error(
        `${this.providerName}: no profile configured and default credential chain is disabled (${DISABLE_DEFAULT_CREDENTIALS_ENV}=true)`,
      );
    }
    this.profileName = null;
    this.source = "default-chain";
    this.usesDefaultChain = true;
    this.delegate = new DefaultCredentialProvider();
  }

  resolveCredentials(): Promise<CredentialValue> {
    return this.delegate.resolveCredentials();
  }

  /**
   * 转发给内部选中的 provider（CLI profile 或默认凭证链），让 Client 在凭证错误后
   * 发起的强制刷新能穿过本包装层；内部 provider 未实现该方法时不做任何事。
   */
  async invalidateCredentials(): Promise<void> {
    const delegate = this.delegate as Provider & {
      invalidateCredentials?(): Promise<void> | void;
    };
    await delegate.invalidateCredentials?.();
  }
}

/** 与 ve 的 defaultProfileNameWithSource 一致：current > VOLCENGINE_PROFILE > VOLCSTACK_PROFILE。 */
function defaultProfileNameWithSource(
  config: any,
): [string | undefined, CLIProfileSource] {
  if (typeof config?.current === "string" && config.current !== "") {
    return [config.current, "current"];
  }
  for (const envName of PROFILE_ENV_VARS) {
    const value = process.env[envName];
    if (value) {
      return [value, `env:${envName}`];
    }
  }
  return [undefined, "default-chain"];
}

function hasProfile(config: any, name: string): boolean {
  const profiles = config?.profiles;
  if (typeof profiles !== "object" || profiles === null) {
    return false;
  }
  if (!Object.prototype.hasOwnProperty.call(profiles, name)) {
    return false;
  }
  const profile = profiles[name];
  return typeof profile === "object" && profile !== null;
}

/**
 * 读取 CLI 配置文件。无法定位、不存在、无法读取或不是 JSON 对象时返回 config: undefined。
 * configPath 为解析后的绝对路径（无法定位时为 undefined）。
 */
function loadCliConfig(configPathOption?: string): {
  configPath?: string;
  config?: any;
} {
  let configPath: string;
  try {
    configPath = resolveCliConfigFilePath(configPathOption);
  } catch {
    return {};
  }
  let config: any;
  try {
    config = JSON.parse(fs.readFileSync(configPath, { encoding: "utf-8" }));
  } catch {
    return { configPath };
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    return { configPath };
  }
  return { configPath, config };
}
