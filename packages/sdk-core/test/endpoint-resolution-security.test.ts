import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { getDefaultEndpointByServiceInfo } from "../src/utils/endpoint";
import { endpointMiddleware } from "../src/middlewares/endpoint";
import { EndpointValidationError, validateServiceAndRegion } from "../src/utils/endpoint-validation";
import * as envUtils from "../src/utils/env";
import { Field, codeOf, invalidCases, messageOf, validLabels } from "./endpoint-security-cases";

const SRC_ROOT = path.resolve(__dirname, "../src");
const REPO_ROOT = path.resolve(__dirname, "../../..");

function readSource(rel: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, rel), "utf8");
}

// 从源码中读取内置名单，避免为测试新增导出。
function builtinEndpointTable(): Array<{ key: string; service: string; isGlobal: boolean }> {
  const src = readSource("utils/endpoint.ts");
  const table = src.slice(src.indexOf("const defaultEndpoint"), src.indexOf("const bootstrapRegion"));
  const entries: Array<{ key: string; service: string; isGlobal: boolean }> = [];
  const re = /(\w+):\s*\{\s*Service:\s*"([^"]+)",\s*IsGlobal:\s*(true|false)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(table))) entries.push({ key: m[1], service: m[2], isGlobal: m[3] === "true" });
  // 正则漏匹配的条目会被静默跳过，这里要求与表中 Service 字段数量完全一致。
  expect(entries.length).toBe((table.match(/\bService:/g) || []).length);
  return entries;
}

function builtinBootstrapRegions(): string[] {
  const src = readSource("utils/endpoint.ts");
  return [...src.matchAll(/const regionCode\w+ = "([^"]+)"/g)].map((m) => m[1]);
}

function generatedServiceNames(): string[] {
  const serviceRoot = path.join(REPO_ROOT, "service");
  const names = new Set<string>();
  for (const dir of fs.readdirSync(serviceRoot)) {
    const api = path.join(serviceRoot, dir, "src", "api.ts");
    if (!fs.existsSync(api)) continue;
    for (const m of fs.readFileSync(api, "utf8").matchAll(/metaPath = '\/[^/]+\/[^/]+\/([^/]+)\//g)) {
      names.add(m[1]);
    }
  }
  return [...names];
}

function builtinDefaultRegions(): string[] {
  const regions = new Set<string>(["cn-beijing"]);
  const serviceRoot = path.join(REPO_ROOT, "service");
  for (const dir of fs.readdirSync(serviceRoot)) {
    for (const file of ["src/api.ts", "src/config.ts"]) {
      const p = path.join(serviceRoot, dir, file);
      if (!fs.existsSync(p)) continue;
      const src = fs.readFileSync(p, "utf8");
      for (const m of src.matchAll(/region: '([^']*)'/g)) regions.add(m[1]);
      for (const m of src.matchAll(/defaultRegion = "([^"]*)"/g)) regions.add(m[1]);
    }
  }
  for (const m of readSource("credentials/CLIConfigCredentialProvider.ts").matchAll(/DEFAULT_REGION = "([^"]+)"/g)) {
    regions.add(m[1]);
  }
  return [...regions];
}

const std = (s: string) => s.toLowerCase().replace(/_/g, "-");

function expectInvalid(fn: () => unknown, field: Field, quoted: string, reason: string) {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(EndpointValidationError);
  expect((err as EndpointValidationError).code).toBe(codeOf(field));
  expect((err as EndpointValidationError).message).toBe(messageOf(field, quoted, reason));
}

describe("default endpoint generation", () => {
  let loadEnv: jest.SpyInstance;
  beforeEach(() => {
    loadEnv = jest
      .spyOn(envUtils, "loadEnv")
      .mockReturnValue({ credentials: {}, enableDualstack: false, bootstrapRegionListConf: undefined });
  });
  afterEach(() => jest.restoreAllMocks());

  describe.each([
    ["non-bootstrap", "ecs", undefined, false],
    ["regional bootstrap", "ecs", { X: {} }, false],
    ["global bootstrap", "iam", { X: {} }, false],
    ["unknown service", "unknown_service", { X: {} }, false],
    ["dualstack", "ecs", { X: {} }, true],
  ] as const)("%s branch", (_, service, custom, dual) => {
    test.each(invalidCases)("rejects region %j before any branch", (region, quoted, reason) => {
      const bootstrap = custom ? { ...custom, [region]: {} } : undefined;
      expectInvalid(() => getDefaultEndpointByServiceInfo(service, region, bootstrap, dual), "region", quoted, reason);
      expect(loadEnv).not.toHaveBeenCalled();
    });

    test.each(invalidCases)("rejects service %j before any branch", (bad, quoted, reason) => {
      expectInvalid(() => getDefaultEndpointByServiceInfo(bad, "cn-beijing-autodriving", custom, dual), "service", quoted, reason);
      expect(loadEnv).not.toHaveBeenCalled();
    });
  });

  test("rejects an invalid region even if a bootstrap list file contains it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "endpoint-sec-"));
    const file = path.join(dir, "regions");
    fs.writeFileSync(file, "cn@evil.com\n");
    loadEnv.mockReturnValue({ credentials: {}, enableDualstack: false, bootstrapRegionListConf: file });
    expectInvalid(
      () => getDefaultEndpointByServiceInfo("ecs", "cn@evil.com"),
      "region",
      '"cn@evil.com"',
      "illegal character at index 2",
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test.each([
    ["ecs", "cn-beijing", undefined, false, "open.volcengineapi.com"],
    ["", "", undefined, false, "open.volcengineapi.com"],
    ["ecs", "cn-beijing-autodriving", undefined, false, "ecs.cn-beijing-autodriving.volcengineapi.com"],
    ["iam", "ap-southeast-2", undefined, false, "iam.volcengineapi.com"],
    ["rds_mysql", "ap-southeast-3", undefined, true, "rds-mysql.ap-southeast-3.volcengine-api.com"],
    ["Volc_Observe", "Rds_mysql-2", { "Rds_mysql-2": {} }, false, "volc-observe.Rds_mysql-2.volcengineapi.com"],
    ["unknown_service", "cn-beijing-autodriving", undefined, false, "open.volcengineapi.com"],
  ] as const)("keeps legal service=%j region=%j unchanged", (service, region, custom, dual, host) => {
    expect(getDefaultEndpointByServiceInfo(service, region, custom, dual)).toBe(host);
  });

  test("every built-in service and region passes and resolves to the original host", () => {
    const table = builtinEndpointTable();
    const regions = builtinBootstrapRegions();
    expect(table.length).toBeGreaterThan(100);
    expect(regions).toEqual([
      "cn-beijing-autodriving",
      "ap-southeast-2",
      "ap-southeast-3",
      "cn-shanghai-autodriving",
      "cn-beijing-selfdrive",
    ]);
    for (const { key, service, isGlobal } of table) {
      expect(key).toBe(service);
      expect(() => validateServiceAndRegion(service, "cn-beijing")).not.toThrow();
      expect(getDefaultEndpointByServiceInfo(service, "cn-beijing")).toBe("open.volcengineapi.com");
      for (const region of regions) {
        for (const dual of [false, true]) {
          const suffix = dual ? ".volcengine-api.com" : ".volcengineapi.com";
          const expected = isGlobal ? std(service) + suffix : `${std(service)}.${region}${suffix}`;
          expect(getDefaultEndpointByServiceInfo(service, region, undefined, dual)).toBe(expected);
        }
      }
    }
  });

  test("every generated service name and built-in default region passes validation", () => {
    const services = generatedServiceNames();
    expect(services.length).toBeGreaterThan(100);
    for (const service of [...services, "rds_mysql", "sts"]) {
      expect(() => validateServiceAndRegion(service, "")).not.toThrow();
    }
    for (const region of [...builtinDefaultRegions(), ...builtinBootstrapRegions()]) {
      expect(() => validateServiceAndRegion("", region)).not.toThrow();
    }
  });

  test.each(validLabels)("legal label %j never throws", (label) => {
    expect(() => getDefaultEndpointByServiceInfo(label, label)).not.toThrow();
  });
});

describe("endpointMiddleware", () => {
  beforeEach(() => {
    jest.spyOn(envUtils, "loadEnv").mockReturnValue({ credentials: {}, enableDualstack: false });
  });
  afterEach(() => jest.restoreAllMocks());

  const context = { clientName: "C", commandName: "X", clientConfig: {} } as any;

  test.each(invalidCases)("rejects region %j without calling next", async (region, quoted, reason) => {
    const next = jest.fn();
    const request: any = { region, serviceName: "ecs" };
    await expect(endpointMiddleware.middleware(next, context)({ request })).rejects.toMatchObject({
      code: "InvalidRegion",
      message: messageOf("region", quoted, reason),
    });
    expect(next).not.toHaveBeenCalled();
    expect(request.host).toBeUndefined();
  });

  test.each(invalidCases)("rejects service %j without calling next", async (service, quoted, reason) => {
    const next = jest.fn();
    const request: any = { region: "cn-beijing", serviceName: service };
    await expect(endpointMiddleware.middleware(next, context)({ request })).rejects.toMatchObject({
      code: "InvalidService",
      message: messageOf("service", quoted, reason),
    });
    expect(next).not.toHaveBeenCalled();
  });

  test("does not validate when the host is explicitly set", async () => {
    const next = jest.fn(async (args: any) => args);
    const request: any = { host: "custom.example.com:8443", region: "cn@x", serviceName: "e/cs" };
    await endpointMiddleware.middleware(next, context)({ request });
    expect(next).toHaveBeenCalledTimes(1);
    expect(request.host).toBe("custom.example.com:8443");
  });
});
