import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

/*
 * 共享 token cache 协议（ve CLI 与各语言 SDK 共用）：
 *
 *   - 刷新 OAuth token 不加锁；signin / SSO 刷新不会使旧 refresh_token 和已签发
 *     的 STS 失效，并发刷新只会多调用几次接口。
 *   - 主动刷新的写回持有 <cache>.lock（O_EXCL 原子创建，释放时只删除自己的锁）。
 *     锁已存在且不超过 TOKEN_CACHE_LOCK_STALE_MS（按锁文件 mtime）则跳过写回；
 *     超过则视为残留，删除后再尝试一次。两个进程同时删除残留锁时可能同时写回，
 *     每次写回都是完整文件的原子替换且凭证都有效，因此无害。
 *   - 持锁后重读 cache：文件已不存在（已 logout）则不重建；刷新前读到的基线字段
 *     已变化（其他进程已刷新或重新 login）则放弃写回。
 *   - 写回以磁盘上最新的 JSON 文本为基底，只替换本次更新的顶层字段，其他内容
 *     （含大整数等未知字段）按原始文本保留；通过同目录临时文件 + rename 原子替换。
 *     任何失败都只跳过写回。
 *   - rename 前再次确认锁文件仍存在且内容仍是本进程写入的，并且 cache 仍存在、内容与
 *     持锁重读时逐字节一致；否则（期间发生 login / logout 或锁被他人接管）放弃写回并
 *     删除临时文件，避免复活已 logout 的 cache 或覆盖新 login 的 cache。
 *   - login / logout 优先级最高：先删除 <cache>.lock，再写入或删除 cache，不等锁。
 */

const TOKEN_CACHE_LOCK_SUFFIX = ".lock";
/** 锁文件被视为残留的年龄（写回本身是毫秒级）。 */
const TOKEN_CACHE_LOCK_STALE_MS = 10_000;
/** Windows 下目标文件被临时占用时 rename 的重试上限。 */
const TOKEN_CACHE_RENAME_RETRY_MS = 1_000;
const TOKEN_CACHE_RETRY_PERIOD_MS = 10;
const IS_WINDOWS = process.platform === "win32";

/** console-login 写回前用于判断 cache 是否已被其他进程更新的字段。 */
export const CONSOLE_LOGIN_BASELINE_KEYS = [
  "login_session",
  "client_id",
  "endpoint_url",
  "access_token",
  "refresh_token",
  "issued_at",
  "expires_in",
];

/** SSO 写回前用于判断 cache 是否已被其他进程更新的字段。 */
export const SSO_BASELINE_KEYS = [
  "start_url",
  "session_name",
  "client_id",
  "client_secret",
  "access_token",
  "refresh_token",
  "expires_at",
];

/**
 * 写回被跳过的原因：锁被占用、cache 已删除、cache 已被他人更新、rename 前发现锁或 cache
 * 已被 login / logout 改动。均不视为错误。
 */
type CommitSkipReason = "busy" | "gone" | "changed" | "superseded";

class TokenCacheSkip extends Error {
  constructor(readonly reason: CommitSkipReason) {
    super(`token cache write-back skipped: ${reason}`);
  }
}

export interface PersistOutcome {
  persisted: boolean;
  persistError?: Error;
}

/**
 * 按共享 cache 协议把刷新结果写回 cachePath。
 *
 * baselineText 是刷新前读到的 cache 原始文本；patch 的值是要写入的 JSON 文本。
 * 锁被占用、cache 已删除或已被其他进程更新时返回 persisted=false 且无错误；
 * 其他失败（目录不可写、磁盘满等）通过 persistError 返回，不抛出。
 */
export function persistRefreshedToken(
  cachePath: string,
  baselineText: string,
  baselineKeys: string[],
  patch: Record<string, string>,
): PersistOutcome {
  try {
    commitTokenCacheRefresh(cachePath, baselineText, baselineKeys, patch);
    return { persisted: true };
  } catch (err: any) {
    if (err instanceof TokenCacheSkip) {
      return { persisted: false };
    }
    return {
      persisted: false,
      persistError: new Error(
        `refreshed token could not be saved to '${cachePath}': ${
          err?.message ?? err
        }`,
      ),
    };
  }
}

function commitTokenCacheRefresh(
  cachePath: string,
  baselineText: string,
  baselineKeys: string[],
  patch: Record<string, string>,
): void {
  const lock = acquireTokenCacheLock(cachePath);
  try {
    let currentBytes: Buffer;
    try {
      currentBytes = fs.readFileSync(cachePath);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        throw new TokenCacheSkip("gone");
      }
      throw new Error(
        `failed to reload token cache '${cachePath}': ${err?.message ?? err}`,
      );
    }
    const currentText = currentBytes.toString("utf-8");
    const baseline = parseJsonObjectMembers(baselineText);
    const current = parseJsonObjectMembers(currentText);
    for (const key of baselineKeys) {
      if (
        !jsonValueEqual(
          memberValue(baselineText, baseline, key),
          memberValue(currentText, current, key),
        )
      ) {
        throw new TokenCacheSkip("changed");
      }
    }
    const patched = patchJsonObjectText(currentText, current, patch);
    // rename 前确认期间没有 login / logout：cache 仍是持锁重读时的内容，锁仍归本进程。
    // login / logout 都先删锁，因此锁放在最后检查，使检查到 rename 之间的窗口最小。
    const replaced = writeFileAtomic(
      cachePath,
      patched,
      () => cacheUnchanged(cachePath, currentBytes) && lock.isHeld(),
    );
    if (!replaced) {
      throw new TokenCacheSkip("superseded");
    }
  } finally {
    lock.release();
  }
}

interface TokenCacheLock {
  /** 锁文件仍存在且内容仍是本进程写入的。 */
  isHeld(): boolean;
  release(): void;
}

/** cache 文件仍存在且与 expected 逐字节一致。 */
function cacheUnchanged(cachePath: string, expected: Buffer): boolean {
  try {
    return fs.readFileSync(cachePath).equals(expected);
  } catch {
    return false;
  }
}

function tokenCacheLockPath(cachePath: string): string {
  return cachePath + TOKEN_CACHE_LOCK_SUFFIX;
}

/**
 * 以 O_EXCL 创建锁文件，不等待。锁已存在且未超过 TOKEN_CACHE_LOCK_STALE_MS 时
 * 跳过写回；超过则删除残留锁后再试一次。
 */
function acquireTokenCacheLock(cachePath: string): TokenCacheLock {
  const lockPath = tokenCacheLockPath(cachePath);
  const lock = createTokenCacheLock(lockPath);
  if (lock) {
    return lock;
  }
  let mtimeMs: number | undefined;
  try {
    mtimeMs = fs.statSync(lockPath).mtimeMs;
  } catch {
    mtimeMs = undefined;
  }
  if (
    mtimeMs !== undefined &&
    Date.now() - mtimeMs <= TOKEN_CACHE_LOCK_STALE_MS
  ) {
    throw new TokenCacheSkip("busy");
  }
  // 残留锁（或刚被释放）：删除后再试一次；其他进程同时删除也无害。
  removeIgnoringErrors(lockPath);
  const retried = createTokenCacheLock(lockPath);
  if (!retried) {
    throw new TokenCacheSkip("busy");
  }
  return retried;
}

/** 创建锁文件；锁已被持有时返回 undefined，其他失败抛出。 */
function createTokenCacheLock(lockPath: string): TokenCacheLock | undefined {
  const token = crypto.randomBytes(16).toString("hex");
  const content = JSON.stringify({
    token,
    pid: process.pid,
    host: os.hostname(),
    created_at: formatRfc3339(new Date()),
  });
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (err: any) {
    if (isLockBusyError(err)) {
      return undefined;
    }
    throw new Error(
      `failed to create token cache lock '${lockPath}': ${err?.message ?? err}`,
    );
  }
  try {
    try {
      fs.writeSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err: any) {
    removeIgnoringErrors(lockPath);
    throw new Error(
      `failed to write token cache lock '${lockPath}': ${err?.message ?? err}`,
    );
  }
  // content 含随机 token，锁文件内容与之完全一致即说明锁仍归本进程。
  const isHeld = (): boolean => {
    try {
      return fs.readFileSync(lockPath, { encoding: "utf-8" }) === content;
    } catch {
      return false;
    }
  };
  return {
    isHeld,
    // 仅删除自己创建的锁文件。
    release() {
      if (isHeld()) {
        removeIgnoringErrors(lockPath);
      }
    },
  };
}

/** Windows 上删除中的锁文件可能短暂返回 EPERM / EACCES，也按占用处理。 */
function isLockBusyError(err: any): boolean {
  if (err?.code === "EEXIST") {
    return true;
  }
  return IS_WINDOWS && (err?.code === "EPERM" || err?.code === "EACCES");
}

/**
 * 通过同目录临时文件 + rename 替换 filePath，权限为 0600。
 * 不会先删除目标文件，避免出现 cache 缺失窗口。
 * beforeRename 在临时文件写好、rename 之前调用；返回 false 时删除临时文件、不替换并返回
 * false。替换成功返回 true。
 */
function writeFileAtomic(
  filePath: string,
  data: string,
  beforeRename?: () => boolean,
): boolean {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${crypto.randomBytes(8).toString("hex")}`,
  );
  let fd: number | undefined = fs.openSync(tmpPath, "wx", 0o600);
  try {
    if (!IS_WINDOWS) {
      fs.fchmodSync(fd, 0o600);
    }
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (beforeRename && !beforeRename()) {
      removeIgnoringErrors(tmpPath);
      return false;
    }
    renameReplace(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    removeIgnoringErrors(tmpPath);
    throw err;
  }
  // rename 已生效；目录同步失败只影响掉电持久性，不回滚也不重刷。
  syncDir(dir);
  return true;
}

/** Windows 上对目标文件被其他进程短暂打开导致的失败做有界重试。 */
function renameReplace(from: string, to: string): void {
  const deadline = Date.now() + TOKEN_CACHE_RENAME_RETRY_MS;
  for (;;) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (!IS_WINDOWS || Date.now() >= deadline) {
        throw err;
      }
      sleepSync(TOKEN_CACHE_RETRY_PERIOD_MS);
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function syncDir(dir: string): void {
  if (IS_WINDOWS) {
    return;
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    // ignore
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function removeIgnoringErrors(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

/** 格式化为 UTC RFC 3339（秒精度），与 ve CLI / Go SDK 写入格式一致。 */
export function formatRfc3339(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * console-login 的 access_token 按 ve CLI 的存储方式写入：内容本身是 JSON 时
 * 原样作为 JSON 写入，否则写为 JSON 字符串。返回 JSON 文本。
 */
export function consoleLoginAccessTokenJson(accessToken: unknown): string {
  if (typeof accessToken === "string") {
    try {
      JSON.parse(accessToken);
      return accessToken;
    } catch {
      return JSON.stringify(accessToken);
    }
  }
  return JSON.stringify(accessToken);
}

// ---------------------------------------------------------------------------
// 保留原始文本的 JSON 顶层对象解析与 patch。
//
// JSON.parse → JSON.stringify 会把超出 2^53 的整数转换为浮点数，导致未知字段
// 精度丢失；这里只定位顶层成员值的文本区间，替换需要更新的成员，其余文本原样保留。
// ---------------------------------------------------------------------------

interface JsonMember {
  key: string;
  valueStart: number;
  valueEnd: number;
}

interface JsonObjectMembers {
  members: JsonMember[];
  /** 顶层对象右花括号的位置。 */
  closeIndex: number;
}

/** 解析 text 为 JSON 对象，返回每个顶层成员值在原文中的区间。非对象时抛错。 */
export function parseJsonObjectMembers(text: string): JsonObjectMembers {
  // 先用 JSON.parse 校验语法，下面的扫描即可假定输入合法。
  const parsed = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("token cache is not a JSON object");
  }
  let i = skipWhitespace(text, 0);
  i++; // '{'
  const members: JsonMember[] = [];
  for (;;) {
    i = skipWhitespace(text, i);
    if (text[i] === "}") {
      return { members, closeIndex: i };
    }
    if (text[i] === ",") {
      i = skipWhitespace(text, i + 1);
    }
    const keyEnd = scanString(text, i);
    const key = JSON.parse(text.slice(i, keyEnd)) as string;
    i = skipWhitespace(text, keyEnd);
    i = skipWhitespace(text, i + 1); // ':'
    const valueEnd = scanValue(text, i);
    members.push({ key, valueStart: i, valueEnd });
    i = valueEnd;
  }
}

function skipWhitespace(text: string, i: number): number {
  while (i < text.length && /[ \t\r\n﻿]/.test(text[i])) {
    i++;
  }
  return i;
}

/** text[i] 为 '"'，返回字符串结束引号之后的位置。 */
function scanString(text: string, i: number): number {
  i++;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
    } else if (ch === '"') {
      return i + 1;
    } else {
      i++;
    }
  }
  throw new Error("unterminated JSON string");
}

/** 返回从 i 开始的 JSON 值结束后的位置。 */
function scanValue(text: string, i: number): number {
  const ch = text[i];
  if (ch === '"') {
    return scanString(text, i);
  }
  if (ch === "{" || ch === "[") {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') {
        i = scanString(text, i);
        continue;
      }
      if (c === "{" || c === "[") {
        depth++;
      } else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) {
          return i + 1;
        }
      }
      i++;
    }
    throw new Error("unterminated JSON value");
  }
  // 数字 / true / false / null
  while (i < text.length && !/[\s,}\]]/.test(text[i])) {
    i++;
  }
  return i;
}

/** 返回 key 对应的最后一个成员（与 JSON.parse 语义一致）的原始值文本。 */
function memberValue(
  text: string,
  obj: JsonObjectMembers,
  key: string,
): string | undefined {
  for (let k = obj.members.length - 1; k >= 0; k--) {
    const m = obj.members[k];
    if (m.key === key) {
      return text.slice(m.valueStart, m.valueEnd);
    }
  }
  return undefined;
}

/** 按 JSON 语义比较两个原始值文本（忽略字符串外的空白）。 */
function jsonValueEqual(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return compactJson(a) === compactJson(b);
}

function compactJson(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const end = scanString(text, i);
      out += text.slice(i, end);
      i = end;
    } else {
      if (!/\s/.test(ch)) {
        out += ch;
      }
      i++;
    }
  }
  return out;
}

/**
 * 在原始文本上替换 patch 中已存在的顶层成员值，新成员追加在末尾；
 * 其余文本（格式、未知字段、大整数）保持原样。patch 的值必须是合法 JSON 文本。
 */
export function patchJsonObjectText(
  text: string,
  obj: JsonObjectMembers,
  patch: Record<string, string>,
): string {
  const replacements: Array<{ start: number; end: number; value: string }> = [];
  const appended: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const matches = obj.members.filter((m) => m.key === key);
    if (matches.length === 0) {
      appended.push(`${JSON.stringify(key)}: ${value}`);
      continue;
    }
    for (const m of matches) {
      replacements.push({ start: m.valueStart, end: m.valueEnd, value });
    }
  }
  if (appended.length > 0) {
    const last = obj.members[obj.members.length - 1];
    const insertAt = last ? last.valueEnd : obj.closeIndex;
    const insertion = last
      ? appended.map((m) => `,\n  ${m}`).join("")
      : `\n  ${appended.join(",\n  ")}\n`;
    replacements.push({ start: insertAt, end: insertAt, value: insertion });
  }
  replacements.sort((a, b) => b.start - a.start);
  let result = text;
  for (const r of replacements) {
    result = result.slice(0, r.start) + r.value + result.slice(r.end);
  }
  // 防御：写入前确认结果仍是合法 JSON 对象。
  parseJsonObjectMembers(result);
  return result;
}

// ---------------------------------------------------------------------------
// 供 CLI 使用的导出函数（login / logout 写入与删除 cache）。
// ---------------------------------------------------------------------------

/**
 * 返回 console-login 模式下 loginSession 对应的 cache 路径，
 * 与 ve CLI 的命名规则一致：<cacheDir>/sha1(loginSession).json。
 */
export function loginTokenCachePath(
  cacheDir: string,
  loginSession: string,
): string {
  return path.join(
    cacheDir,
    `${crypto.createHash("sha1").update(loginSession).digest("hex")}.json`,
  );
}

/**
 * 返回 SSO 模式下 (startUrl, sessionName) 对应的 cache 路径，
 * 与 ve CLI 的命名规则一致：<cacheDir>/sha1({"start_url","session_name"}).json。
 */
export function ssoTokenCachePath(
  cacheDir: string,
  startUrl: string,
  sessionName: string,
): string {
  const payload = JSON.stringify({
    start_url: startUrl,
    session_name: sessionName,
  });
  return path.join(
    cacheDir,
    `${crypto.createHash("sha1").update(payload).digest("hex")}.json`,
  );
}

/**
 * 写入 token cache（用于 login 等写入场景）。login 优先级最高：先删除 cache 锁，
 * 再原子替换 cache 文件，不等待其他进程。data 必须是完整的 JSON 对象文本。
 */
export function saveTokenCacheFile(cachePath: string, data: string): void {
  try {
    parseJsonObjectMembers(data);
  } catch (err: any) {
    throw new Error(
      `token cache data for '${cachePath}' is not a valid JSON object: ${
        err?.message ?? err
      }`,
    );
  }
  fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
  removeIgnoringErrors(tokenCacheLockPath(cachePath));
  writeFileAtomic(cachePath, data);
}

/**
 * 删除 token cache（用于 logout）。logout 优先级最高：先删除 cache 锁，
 * 再删除 cache 文件；文件不存在时视为成功。
 */
export function removeTokenCacheFile(cachePath: string): void {
  removeIgnoringErrors(tokenCacheLockPath(cachePath));
  try {
    fs.unlinkSync(cachePath);
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }
}
