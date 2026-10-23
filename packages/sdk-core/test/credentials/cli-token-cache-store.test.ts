import { EventEmitter } from "events";
import fs from "fs";
import http from "http";
import https from "https";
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
import {
  CLIConfigCredentialProvider,
  PersistentCLIConfigCredentialProvider,
  refreshCliCredentials,
} from "../../src/credentials/CLIConfigCredentialProvider";
import {
  loginTokenCachePath,
  parseJsonObjectMembers,
  patchJsonObjectText,
  removeTokenCacheFile,
  saveTokenCacheFile,
  ssoTokenCachePath,
} from "../../src/credentials/CLITokenCacheStore";

const LOGIN_SESSION = "trn:iam::1:user/test";
const SSO_SESSION = "my-sso";
const SSO_START_URL = "https://example.volcengine.com/start";
const BIG_INT = "12345678901234567890";

const sts = (ak: string) =>
  JSON.stringify({
    access_key_id: ak,
    secret_access_key: "SK",
    session_token: "ST",
  });

const canWriteProtect =
  process.platform !== "win32" &&
  !(typeof process.getuid === "function" && process.getuid() === 0);

describe("CLI shared token cache protocol", () => {
  const originalEnv = process.env;
  let dir: string;
  let configPath: string;
  let loginCacheDir: string;
  let loginCachePath: string;
  let ssoCachePath: string;
  let refreshSpy: jest.SpiedFunction<any>;
  let requestJsonSpy: jest.SpiedFunction<any>;
  let oauthResponses: Array<() => any>;

  const expiredLoginCache = (extra = "") => `{
  "login_session": ${JSON.stringify(LOGIN_SESSION)},
  "access_token": ${JSON.stringify(sts("AK0"))},
  "refresh_token": "RT0",
  "id_token": "IDT",
  "scope": "s",
  "client_id": "c",
  "endpoint_url": "https://signin.example.com",
  "issued_at": "${new Date(Date.now() - 3600_000).toISOString()}",
  "expires_in": 900,
  "token_type": "Bearer",
  "x_unknown": {"n": ${BIG_INT}, "list": [1, 2.50, ${BIG_INT}]}${extra}
}`;

  const listDir = (d: string) => fs.readdirSync(d).sort();

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.VOLCENGINE_LOGIN_CACHE_DIRECTORY;
    delete process.env.VOLCENGINE_PROFILE;
    delete process.env.VOLCSTACK_PROFILE;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-cache-test-"));
    configPath = path.join(dir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        current: "login",
        profiles: {
          login: { mode: "console-login", "login-session": LOGIN_SESSION },
          sso: {
            mode: "sso",
            "sso-session-name": SSO_SESSION,
            "account-id": "2100000000",
            "role-name": "Admin",
          },
          ak: { mode: "ak", "access-key": "static-ak", "secret-key": "sk" },
        },
        "sso-session": {
          [SSO_SESSION]: { "start-url": SSO_START_URL, region: "cn-beijing" },
        },
      }),
    );
    loginCacheDir = path.join(dir, "login", "cache");
    fs.mkdirSync(loginCacheDir, { recursive: true });
    loginCachePath = loginTokenCachePath(loginCacheDir, LOGIN_SESSION);
    fs.writeFileSync(loginCachePath, expiredLoginCache(), { mode: 0o600 });
    ssoCachePath = ssoTokenCachePath(
      path.join(dir, "sso", "cache"),
      SSO_START_URL,
      SSO_SESSION,
    );

    let n = 0;
    oauthResponses = [];
    refreshSpy = jest
      .spyOn(
        CLIConfigCredentialProvider.prototype as any,
        "requestFormUrlEncoded",
      )
      .mockImplementation(async () => {
        n++;
        const hook = oauthResponses.shift();
        const override = hook ? hook() : undefined;
        return {
          access_token: sts(`AK${n}`),
          expires_in: 900,
          token_type: "Bearer",
          ...override,
        };
      });
    requestJsonSpy = jest.spyOn(
      CLIConfigCredentialProvider.prototype as any,
      "requestJson",
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = originalEnv;
    try {
      fs.chmodSync(loginCacheDir, 0o700);
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("default provider refreshes in memory only: no write, no lock", async () => {
    const before = fs.readFileSync(loginCachePath, "utf-8");
    for (let i = 0; i < 3; i++) {
      const creds = await new CLIConfigCredentialProvider({
        configPath,
      }).resolveCredentials();
      expect(creds.accessKeyId).toBe(`AK${i + 1}`);
    }
    expect(refreshSpy).toHaveBeenCalledTimes(3);
    expect(fs.readFileSync(loginCachePath, "utf-8")).toBe(before);
    expect(listDir(loginCacheDir)).toEqual([path.basename(loginCachePath)]);
  });

  it("refreshCliCredentials writes back and new providers reuse it", async () => {
    const result = await refreshCliCredentials({
      configPath,
      profile: "login",
    });
    expect(result.credentials.accessKeyId).toBe("AK1");
    expect(result).toMatchObject({ refreshed: true, persisted: true });
    expect(result.persistError).toBeUndefined();

    const text = fs.readFileSync(loginCachePath, "utf-8");
    // 未知字段与大整数按原文保留，没有经过浮点转换。
    expect(text).toContain(
      `"x_unknown": {"n": ${BIG_INT}, "list": [1, 2.50, ${BIG_INT}]}`,
    );
    const saved = JSON.parse(text);
    expect(saved.id_token).toBe("IDT");
    expect(saved.refresh_token).toBe("RT0"); // 服务端未返回新 RT 时保留
    expect(saved.access_token).toEqual(JSON.parse(sts("AK1"))); // JSON 原样写入
    expect(saved.expires_in).toBe(900);
    expect(saved.issued_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(listDir(loginCacheDir)).toEqual([path.basename(loginCachePath)]);
    if (process.platform !== "win32") {
      expect(fs.statSync(loginCachePath).mode & 0o777).toBe(0o600);
    }

    const again = await refreshCliCredentials({ configPath });
    expect(again).toMatchObject({ refreshed: false, persisted: false });
    const creds = await new CLIConfigCredentialProvider({
      configPath,
    }).resolveCredentials();
    expect(creds.accessKeyId).toBe("AK1");
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it("updates refresh_token and optional fields only when returned", async () => {
    oauthResponses.push(() => ({
      refresh_token: "RT1",
      id_token: "",
      scope: "s2",
    }));
    await refreshCliCredentials({ configPath });
    const saved = JSON.parse(fs.readFileSync(loginCachePath, "utf-8"));
    expect(saved.refresh_token).toBe("RT1");
    expect(saved.id_token).toBe("IDT");
    expect(saved.scope).toBe("s2");
  });

  it("does not resurrect a cache removed during refresh, and later renewals fail", async () => {
    oauthResponses.push(() => {
      removeTokenCacheFile(loginCachePath);
      return {};
    });
    const result = await refreshCliCredentials({ configPath });
    expect(result.credentials.accessKeyId).toBe("AK1");
    expect(result).toMatchObject({ refreshed: true, persisted: false });
    expect(result.persistError).toBeUndefined();
    expect(fs.existsSync(loginCachePath)).toBe(false);
    expect(listDir(loginCacheDir)).toEqual([]);

    await expect(refreshCliCredentials({ configPath })).rejects.toThrow(
      /please run 've login'/,
    );
    await expect(
      new CLIConfigCredentialProvider({ configPath }).resolveCredentials(),
    ).rejects.toThrow(/does not exist; please run 've login'/);
  });

  it("does not overwrite a cache updated by another process", async () => {
    const other = expiredLoginCache().replace('"RT0"', '"RT-other"');
    oauthResponses.push(() => {
      fs.writeFileSync(loginCachePath, other);
      return {};
    });
    const result = await refreshCliCredentials({ configPath });
    expect(result).toMatchObject({ refreshed: true, persisted: false });
    expect(result.persistError).toBeUndefined();
    expect(fs.readFileSync(loginCachePath, "utf-8")).toBe(other);
  });

  it("compares baseline fields by JSON value, ignoring formatting", async () => {
    oauthResponses.push(() => {
      const obj = JSON.parse(fs.readFileSync(loginCachePath, "utf-8"));
      delete obj.x_unknown;
      fs.writeFileSync(loginCachePath, JSON.stringify(obj));
      return {};
    });
    const result = await refreshCliCredentials({ configPath });
    expect(result.persisted).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(loginCachePath, "utf-8")).access_token,
    ).toEqual(JSON.parse(sts("AK1")));
  });

  it("skips write-back when a fresh lock is held and keeps the other lock", async () => {
    const lockPath = `${loginCachePath}.lock`;
    const lockContent = JSON.stringify({ token: "other", pid: 1 });
    fs.writeFileSync(lockPath, lockContent);
    const before = fs.readFileSync(loginCachePath, "utf-8");

    const result = await refreshCliCredentials({ configPath });
    expect(result.credentials.accessKeyId).toBe("AK1");
    expect(result).toMatchObject({ refreshed: true, persisted: false });
    expect(result.persistError).toBeUndefined();
    expect(fs.readFileSync(lockPath, "utf-8")).toBe(lockContent);
    expect(fs.readFileSync(loginCachePath, "utf-8")).toBe(before);
  });

  it("removes a stale lock (mtime > 10s) and writes back", async () => {
    const lockPath = `${loginCachePath}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ token: "stale" }));
    const old = new Date(Date.now() - 20_000);
    fs.utimesSync(lockPath, old, old);

    const result = await refreshCliCredentials({ configPath });
    expect(result).toMatchObject({ refreshed: true, persisted: true });
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  (canWriteProtect ? it : it.skip)(
    "reports persistError when the cache directory is read-only; credentials stay usable",
    async () => {
      const before = fs.readFileSync(loginCachePath, "utf-8");
      fs.chmodSync(loginCacheDir, 0o500);

      const result = await refreshCliCredentials({ configPath });
      expect(result.credentials.accessKeyId).toBe("AK1");
      expect(result).toMatchObject({ refreshed: true, persisted: false });
      expect(result.persistError).toBeInstanceOf(Error);
      expect(result.persistError?.message).toContain(loginCachePath);

      const provider = new PersistentCLIConfigCredentialProvider({
        configPath,
      });
      const creds = await provider.resolveCredentials();
      expect(creds.accessKeyId).toBe("AK2");
      expect(provider.lastPersistError()).toBeInstanceOf(Error);

      fs.chmodSync(loginCacheDir, 0o700);
      expect(fs.readFileSync(loginCachePath, "utf-8")).toBe(before);
      expect(listDir(loginCacheDir)).toEqual([path.basename(loginCachePath)]);
    },
  );

  describe("login / logout between re-read and rename", () => {
    // 在写回的临时文件 fsync 之后、rename 之前模拟另一个进程（ve）执行 login / logout。
    const beforeRename = (action: () => void) => {
      const realFsync = fs.fsyncSync;
      let fired = false;
      jest.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
        realFsync(fd);
        if (!fired) {
          fired = true;
          action();
        }
      });
    };

    it("does not resurrect a cache removed by logout", async () => {
      beforeRename(() => removeTokenCacheFile(loginCachePath));
      const result = await refreshCliCredentials({ configPath, profile: "login" });
      expect(result).toMatchObject({ refreshed: true, persisted: false });
      expect(result.persistError).toBeUndefined();
      expect(result.credentials.accessKeyId).toBe("AK1");
      expect(listDir(loginCacheDir)).toEqual([]);
    });

    it("does not overwrite a cache written by login", async () => {
      const loginText = '{"login_session": "new-login", "x": 1}';
      beforeRename(() => saveTokenCacheFile(loginCachePath, loginText));
      const result = await refreshCliCredentials({ configPath, profile: "login" });
      expect(result).toMatchObject({ refreshed: true, persisted: false });
      expect(result.persistError).toBeUndefined();
      expect(fs.readFileSync(loginCachePath, "utf-8")).toBe(loginText);
      expect(listDir(loginCacheDir)).toEqual([path.basename(loginCachePath)]);
    });

    it("does not write back when the lock was taken over", async () => {
      const otherLock = '{"token":"other"}';
      const before = fs.readFileSync(loginCachePath, "utf-8");
      beforeRename(() => fs.writeFileSync(`${loginCachePath}.lock`, otherLock));
      const result = await refreshCliCredentials({ configPath, profile: "login" });
      expect(result).toMatchObject({ refreshed: true, persisted: false });
      expect(result.persistError).toBeUndefined();
      expect(fs.readFileSync(loginCachePath, "utf-8")).toBe(before);
      expect(fs.readFileSync(`${loginCachePath}.lock`, "utf-8")).toBe(otherLock);
    });
  });

  it("shares one resolve/refresh across concurrent calls on the same provider", async () => {
    for (const Provider of [
      CLIConfigCredentialProvider,
      PersistentCLIConfigCredentialProvider,
    ]) {
      fs.writeFileSync(loginCachePath, expiredLoginCache());
      refreshSpy.mockClear();
      const provider = new Provider({ configPath, profile: "login" });
      const results = await Promise.all(
        Array.from({ length: 10 }, () => provider.resolveCredentials()),
      );
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(new Set(results.map((c) => c.accessKeyId)).size).toBe(1);
    }
    expect(fs.existsSync(`${loginCachePath}.lock`)).toBe(false);
  });

  it("does not cache a failed shared resolve", async () => {
    oauthResponses.push(() => {
      throw new Error("HTTP 500: boom");
    });
    const provider = new CLIConfigCredentialProvider({
      configPath,
      profile: "login",
    });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => provider.resolveCredentials()),
    );
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect((await provider.resolveCredentials()).accessKeyId).toBe("AK2");
    expect(refreshSpy).toHaveBeenCalledTimes(2);
  });

  it("asks to run 've login' when the signin service rejects the refresh_token", async () => {
    refreshSpy.mockRestore();
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "invalid_grant" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as any;
      const text = expiredLoginCache().replace(
        "https://signin.example.com",
        `http://127.0.0.1:${port}`,
      );
      fs.writeFileSync(loginCachePath, text);
      await expect(
        refreshCliCredentials({ configPath, profile: "login" }),
      ).rejects.toThrow("please run 've login'");
      expect(fs.readFileSync(loginCachePath, "utf-8")).toBe(text);
      expect(listDir(loginCacheDir)).toEqual([path.basename(loginCachePath)]);
    } finally {
      server.close();
    }
  });

  it("persistent provider writes back on later renewals too", async () => {
    const provider = new PersistentCLIConfigCredentialProvider({ configPath });
    expect((await provider.resolveCredentials()).accessKeyId).toBe("AK1");
    expect(provider.lastPersistError()).toBeUndefined();

    // 让写回的 token 过期并让内存 STS 失效，模拟下一次续期。
    const expired = fs
      .readFileSync(loginCachePath, "utf-8")
      .replace(/"issued_at": "[^"]+"/, `"issued_at": "2000-01-01T00:00:00Z"`);
    fs.writeFileSync(loginCachePath, expired);
    (provider as any).delegate = undefined;

    expect((await provider.resolveCredentials()).accessKeyId).toBe("AK2");
    const saved = JSON.parse(fs.readFileSync(loginCachePath, "utf-8"));
    expect(saved.access_token.access_key_id).toBe("AK2");
    expect(refreshSpy).toHaveBeenCalledTimes(2);
  });

  it("returns non-token-cache modes directly", async () => {
    const result = await refreshCliCredentials({ configPath, profile: "ak" });
    expect(result.credentials.accessKeyId).toBe("static-ak");
    expect(result).toMatchObject({ refreshed: false, persisted: false });
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("saveTokenCacheFile / removeTokenCacheFile remove the lock first", () => {
    const target = path.join(dir, "new", "cache", "a.json");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(`${target}.lock`, JSON.stringify({ token: "x" }));
    saveTokenCacheFile(target, `{"n": ${BIG_INT}}`);
    expect(fs.readFileSync(target, "utf-8")).toBe(`{"n": ${BIG_INT}}`);
    expect(fs.existsSync(`${target}.lock`)).toBe(false);
    if (process.platform !== "win32") {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
    expect(() => saveTokenCacheFile(target, "[1]")).toThrow(/JSON object/);

    fs.writeFileSync(`${target}.lock`, JSON.stringify({ token: "y" }));
    removeTokenCacheFile(target);
    expect(fs.readdirSync(path.dirname(target))).toEqual([]);
    expect(() => removeTokenCacheFile(target)).not.toThrow();

    const fresh = path.join(dir, "created", "b.json");
    saveTokenCacheFile(fresh, "{}");
    expect(fs.readFileSync(fresh, "utf-8")).toBe("{}");
  });

  describe("text-level JSON patch", () => {
    const patch = (text: string, p: Record<string, string>) =>
      patchJsonObjectText(text, parseJsonObjectMembers(text), p);

    it("replaces existing values and keeps everything else byte-for-byte", () => {
      const text = `{"s":"a}\\"{[","n":${BIG_INT},"o":{"k":[1,{"x":"]"}]},"t":1}`;
      expect(patch(text, { t: "2", s: '"b"' })).toBe(
        `{"s":"b","n":${BIG_INT},"o":{"k":[1,{"x":"]"}]},"t":2}`,
      );
    });

    it("appends new keys to empty and non-empty objects", () => {
      expect(JSON.parse(patch("{}", { a: "1", b: '"x"' }))).toEqual({
        a: 1,
        b: "x",
      });
      expect(patch(`{ "n": ${BIG_INT} }`, { a: "true" })).toBe(
        `{ "n": ${BIG_INT},\n  "a": true }`,
      );
    });

    it("rejects non-object JSON", () => {
      expect(() => parseJsonObjectMembers("[1]")).toThrow();
      expect(() => parseJsonObjectMembers("{")).toThrow();
    });
  });

  describe("sso", () => {
    const writeSsoCache = (expiresAt: string) => {
      fs.mkdirSync(path.dirname(ssoCachePath), { recursive: true });
      fs.writeFileSync(
        ssoCachePath,
        `{
  "start_url": ${JSON.stringify(SSO_START_URL)},
  "session_name": ${JSON.stringify(SSO_SESSION)},
  "access_token": "OLD-AT",
  "expires_at": ${JSON.stringify(expiresAt)},
  "refresh_token": "SSO-RT0",
  "client_id": "cid",
  "client_secret": "csecret",
  "x_big": ${BIG_INT}
}`,
      );
    };

    let oauthCalls: number;
    let tokensSeenByPortal: Array<{ header: string; onDisk: string }>;

    beforeEach(() => {
      oauthCalls = 0;
      tokensSeenByPortal = [];
      requestJsonSpy.mockImplementation(async (...args: any[]) => {
        const [method, url, , headers] = args;
        if (method === "POST") {
          oauthCalls++;
          expect(url).toBe(
            "https://cloudidentity-oauth.cn-beijing.volces.com/token",
          );
          return { access_token: `SSO-AT${oauthCalls}`, expires_in: 900 };
        }
        tokensSeenByPortal.push({
          header: headers["x-bd-cloudidentity-bearer-token"],
          onDisk: JSON.parse(fs.readFileSync(ssoCachePath, "utf-8"))
            .access_token,
        });
        return {
          Result: {
            RoleCredentials: {
              AccessKeyId: "ROLE-AK",
              SecretAccessKey: "ROLE-SK",
              SessionToken: "ROLE-ST",
              Expiration: Math.floor(Date.now() / 1000) + 3600,
            },
          },
        };
      });
    });

    it("writes the OAuth token back before calling Portal and new providers reuse it", async () => {
      writeSsoCache(new Date(Date.now() - 1000).toISOString());
      const result = await refreshCliCredentials({
        configPath,
        profile: "sso",
      });
      expect(result.credentials.accessKeyId).toBe("ROLE-AK");
      expect(result).toMatchObject({ refreshed: true, persisted: true });
      expect(tokensSeenByPortal).toEqual([
        { header: "SSO-AT1", onDisk: "SSO-AT1" },
      ]);

      const text = fs.readFileSync(ssoCachePath, "utf-8");
      expect(text).toContain(`"x_big": ${BIG_INT}`);
      const saved = JSON.parse(text);
      expect(saved.refresh_token).toBe("SSO-RT0");
      expect(Date.parse(saved.expires_at)).toBeGreaterThan(Date.now());
      expect(text).not.toContain("ROLE-AK"); // 角色 STS 不落盘
      expect(fs.readFileSync(configPath, "utf-8")).not.toContain("ROLE-AK");

      const creds = await new CLIConfigCredentialProvider({
        configPath,
        profile: "sso",
      }).resolveCredentials();
      expect(creds.accessKeyId).toBe("ROLE-AK");
      expect(oauthCalls).toBe(1);
      expect(tokensSeenByPortal[1].header).toBe("SSO-AT1");
    });

    it("asks to run 've sso login' when the SSO refresh_token is rejected", async () => {
      // 在 HTTPS 发送边界模拟授权服务返回 400 invalid_grant。
      requestJsonSpy.mockRestore();
      const httpsSpy = jest
        .spyOn(https, "request")
        .mockImplementation(((_opts: any, cb: any) => {
          const req: any = new EventEmitter();
          req.write = () => undefined;
          req.destroy = () => undefined;
          req.end = () => {
            const res: any = new EventEmitter();
            res.statusCode = 400;
            cb(res);
            res.emit("data", Buffer.from('{"error":"invalid_grant"}'));
            res.emit("end");
          };
          return req;
        }) as any);
      writeSsoCache(new Date(Date.now() - 1000).toISOString());
      const before = fs.readFileSync(ssoCachePath, "utf-8");
      await expect(
        refreshCliCredentials({ configPath, profile: "sso" }),
      ).rejects.toThrow("please run 've sso login'");
      expect(httpsSpy).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(ssoCachePath, "utf-8")).toBe(before);
    });

    it("default provider refreshes within the 60s window without writing", async () => {
      writeSsoCache(new Date(Date.now() + 30_000).toISOString());
      const before = fs.readFileSync(ssoCachePath, "utf-8");
      await new CLIConfigCredentialProvider({
        configPath,
        profile: "sso",
      }).resolveCredentials();
      expect(oauthCalls).toBe(1);
      expect(fs.readFileSync(ssoCachePath, "utf-8")).toBe(before);
      expect(fs.readdirSync(path.dirname(ssoCachePath))).toHaveLength(1);
    });
  });
});
