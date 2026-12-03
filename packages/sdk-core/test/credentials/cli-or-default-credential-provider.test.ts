import fs from "fs";
import os from "os";
import path from "path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { CLIOrDefaultCredentialProvider } from "../../src/credentials/CLIOrDefaultCredentialProvider";
import { CLIConfigCredentialProvider } from "../../src/credentials/CLIConfigCredentialProvider";
import { DefaultCredentialProvider } from "../../src/credentials/DefaultCredentialProvider";
import * as sdk from "../../src";

describe("CLIOrDefaultCredentialProvider", () => {
  const originalEnv = process.env;
  let home: string;
  let configPath: string;

  const writeConfig = (current?: string, file = configPath) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...(current === undefined ? {} : { current }),
        profiles: {
          default: { mode: "ak", "access-key": "default-ak", "secret-key": "s" },
          dev: { mode: "ak", "access-key": "dev-ak", "secret-key": "s" },
          prod: { mode: "ak", "access-key": "prod-ak", "secret-key": "s" },
          broken: null,
        },
      }),
    );
  };

  const delegateOf = (p: CLIOrDefaultCredentialProvider) => (p as any).delegate;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-or-default-"));
    configPath = path.join(home, ".volcengine", "config.json");
    // 只保留最小环境，避免宿主机的凭证 / profile 环境变量干扰。
    process.env = {
      HOME: home,
      PATH: originalEnv.PATH,
      VOLCENGINE_ECS_METADATA_DISABLED: "true",
    };
  });

  afterEach(() => {
    process.env = originalEnv;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("is exported from the package entry", () => {
    expect(sdk.CLIOrDefaultCredentialProvider).toBe(
      CLIOrDefaultCredentialProvider,
    );
  });

  describe("explicit profile", () => {
    it("uses an existing profile (trimmed) and reports source 'explicit'", async () => {
      writeConfig("dev");
      process.env.VOLCENGINE_PROFILE = "prod";
      const p = new CLIOrDefaultCredentialProvider({ profile: "  prod  " });
      expect(p.profileName).toBe("prod");
      expect(p.source).toBe("explicit");
      expect(p.usesDefaultChain).toBe(false);
      expect(p.providerName).toBe("CLIOrDefaultCredentialProvider");
      expect(delegateOf(p)).toBeInstanceOf(CLIConfigCredentialProvider);
      expect((await p.resolveCredentials()).accessKeyId).toBe("prod-ak");
    });

    it("throws eagerly when the profile does not exist", () => {
      writeConfig("dev");
      expect(
        () => new CLIOrDefaultCredentialProvider({ profile: "missing" }),
      ).toThrow("profile 'missing' not found in config file.");
    });

    it("treats a null profile entry or inherited key as not found", () => {
      writeConfig("dev");
      expect(
        () => new CLIOrDefaultCredentialProvider({ profile: "broken" }),
      ).toThrow("profile 'broken' not found in config file.");
      expect(
        () => new CLIOrDefaultCredentialProvider({ profile: "constructor" }),
      ).toThrow("profile 'constructor' not found in config file.");
    });

    it("throws when there is no config file", () => {
      expect(
        () => new CLIOrDefaultCredentialProvider({ profile: "dev" }),
      ).toThrow("profile 'dev' not found in config file.");
    });

    it("ignores a blank profile option", () => {
      writeConfig("dev");
      const p = new CLIOrDefaultCredentialProvider({ profile: "   " });
      expect(p.profileName).toBe("dev");
      expect(p.source).toBe("current");
    });
  });

  describe("implicit profile", () => {
    it("prefers config current over VOLCENGINE_PROFILE / VOLCSTACK_PROFILE", async () => {
      writeConfig("dev");
      process.env.VOLCENGINE_PROFILE = "prod";
      process.env.VOLCSTACK_PROFILE = "default";
      const p = new CLIOrDefaultCredentialProvider();
      expect(p.profileName).toBe("dev");
      expect(p.source).toBe("current");
      // CLIConfigCredentialProvider 单独使用时环境变量优先（会得到 prod），这里必须是 dev。
      expect((await p.resolveCredentials()).accessKeyId).toBe("dev-ak");
    });

    it("uses VOLCENGINE_PROFILE before VOLCSTACK_PROFILE when current is empty", async () => {
      writeConfig("");
      process.env.VOLCENGINE_PROFILE = "prod";
      process.env.VOLCSTACK_PROFILE = "dev";
      const p = new CLIOrDefaultCredentialProvider();
      expect(p.profileName).toBe("prod");
      expect(p.source).toBe("env:VOLCENGINE_PROFILE");
      expect((await p.resolveCredentials()).accessKeyId).toBe("prod-ak");
    });

    it("uses VOLCSTACK_PROFILE when it is the only source", async () => {
      writeConfig();
      process.env.VOLCSTACK_PROFILE = "dev";
      const p = new CLIOrDefaultCredentialProvider();
      expect(p.profileName).toBe("dev");
      expect(p.source).toBe("env:VOLCSTACK_PROFILE");
      expect((await p.resolveCredentials()).accessKeyId).toBe("dev-ak");
    });

    it("falls back to the default chain when current names a missing profile (no env fallback)", async () => {
      writeConfig("gone");
      process.env.VOLCENGINE_PROFILE = "prod";
      process.env.VOLCENGINE_ACCESS_KEY = "env-ak";
      process.env.VOLCENGINE_SECRET_KEY = "env-sk";
      const p = new CLIOrDefaultCredentialProvider();
      expect(p.profileName).toBeNull();
      expect(p.source).toBe("default-chain");
      expect(p.usesDefaultChain).toBe(true);
      expect(delegateOf(p)).toBeInstanceOf(DefaultCredentialProvider);
      expect((await p.resolveCredentials()).accessKeyId).toBe("env-ak");
    });

    it("falls back to the default chain when an env profile is missing", () => {
      writeConfig();
      process.env.VOLCENGINE_PROFILE = "gone";
      const p = new CLIOrDefaultCredentialProvider();
      expect(p.usesDefaultChain).toBe(true);
      expect(p.source).toBe("default-chain");
    });
  });

  it("selected profile wins over environment AK/SK", async () => {
    writeConfig("dev");
    process.env.VOLCENGINE_ACCESS_KEY = "env-ak";
    process.env.VOLCENGINE_SECRET_KEY = "env-sk";
    const p = new CLIOrDefaultCredentialProvider();
    expect((await p.resolveCredentials()).accessKeyId).toBe("dev-ak");
  });

  describe("default chain", () => {
    it("is used when there is no config file", async () => {
      process.env.VOLCENGINE_ACCESS_KEY = "env-ak";
      process.env.VOLCENGINE_SECRET_KEY = "env-sk";
      const p = new CLIOrDefaultCredentialProvider();
      expect(p.profileName).toBeNull();
      expect(p.usesDefaultChain).toBe(true);
      expect((await p.resolveCredentials()).accessKeyId).toBe("env-ak");
    });

    it("treats a malformed config file as no config", () => {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, "{not json");
      process.env.VOLCENGINE_PROFILE = "dev";
      expect(new CLIOrDefaultCredentialProvider().usesDefaultChain).toBe(true);
      expect(
        () => new CLIOrDefaultCredentialProvider({ profile: "dev" }),
      ).toThrow("profile 'dev' not found in config file.");
    });

    it("throws when VOLCENGINE_DISABLE_DEFAULT_CREDENTIALS=true and no profile is selected", () => {
      process.env.VOLCENGINE_DISABLE_DEFAULT_CREDENTIALS = "true";
      expect(() => new CLIOrDefaultCredentialProvider()).toThrow(
        "no profile configured and default credential chain is disabled",
      );
      writeConfig("gone");
      expect(() => new CLIOrDefaultCredentialProvider()).toThrow(
        "default credential chain is disabled",
      );
    });

    it("only disables the chain for the exact value 'true'", () => {
      process.env.VOLCENGINE_DISABLE_DEFAULT_CREDENTIALS = "TRUE";
      expect(new CLIOrDefaultCredentialProvider().usesDefaultChain).toBe(true);
    });

    it("does not block a selected profile when the chain is disabled", async () => {
      writeConfig("dev");
      process.env.VOLCENGINE_DISABLE_DEFAULT_CREDENTIALS = "true";
      const p = new CLIOrDefaultCredentialProvider();
      expect((await p.resolveCredentials()).accessKeyId).toBe("dev-ak");
    });
  });

  describe("config path", () => {
    it("uses the configPath option and passes it to the profile provider", async () => {
      writeConfig("dev"); // 默认路径中的配置不应被读取
      const other = path.join(home, "other", "config.json");
      writeConfig("prod", other);
      const p = new CLIOrDefaultCredentialProvider({ configPath: other });
      expect(p.profileName).toBe("prod");
      fs.rmSync(configPath);
      expect((await p.resolveCredentials()).accessKeyId).toBe("prod-ak");
    });

    it("honors VOLCENGINE_CLI_CONFIG_FILE like CLIConfigCredentialProvider", async () => {
      const other = path.join(home, "env-config.json");
      writeConfig("prod", other);
      process.env.VOLCENGINE_CLI_CONFIG_FILE = other;
      const p = new CLIOrDefaultCredentialProvider();
      expect(p.profileName).toBe("prod");
      expect((await p.resolveCredentials()).accessKeyId).toBe("prod-ak");
    });
  });

  describe("invalidateCredentials", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it("forwards to the selected CLI profile provider", async () => {
      writeConfig("dev");
      const p = new CLIOrDefaultCredentialProvider();
      expect(delegateOf(p)).toBeInstanceOf(CLIConfigCredentialProvider);
      const spy = jest.spyOn(delegateOf(p), "invalidateCredentials");

      await p.invalidateCredentials();

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("forwards to the default credential chain when no profile is selected", async () => {
      const p = new CLIOrDefaultCredentialProvider();
      expect(p.usesDefaultChain).toBe(true);
      expect(delegateOf(p)).toBeInstanceOf(DefaultCredentialProvider);
      const spy = jest.spyOn(delegateOf(p), "invalidateCredentials");

      await p.invalidateCredentials();

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("does nothing when the selected provider does not implement it", async () => {
      writeConfig("dev");
      const p = new CLIOrDefaultCredentialProvider();
      const resolveCredentials = jest.fn(async () => ({
        accessKeyId: "plain-ak",
        secretAccessKey: "plain-sk",
        providerName: "PlainProvider",
      }));
      (p as any).delegate = {
        providerName: "PlainProvider",
        resolveCredentials,
      };

      await expect(p.invalidateCredentials()).resolves.toBeUndefined();
      expect(resolveCredentials).not.toHaveBeenCalled();
    });
  });

  it("selects eagerly: later env changes do not affect the chosen profile", async () => {
    writeConfig("");
    process.env.VOLCENGINE_PROFILE = "dev";
    const p = new CLIOrDefaultCredentialProvider();
    process.env.VOLCENGINE_PROFILE = "prod";
    expect((await p.resolveCredentials()).accessKeyId).toBe("dev-ak");
  });

  it("does not write any file", async () => {
    writeConfig("dev");
    const before = fs.readFileSync(configPath, "utf-8");
    await new CLIOrDefaultCredentialProvider().resolveCredentials();
    expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
    expect(fs.readdirSync(path.dirname(configPath))).toEqual(["config.json"]);
  });
});
