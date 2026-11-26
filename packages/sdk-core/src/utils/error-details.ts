import type { Writable } from "stream";
import { captureResponseDetails, cloneResponseDetails, type ResponseDetails } from "../types/response-details";

export interface ErrorDetails {
  type: string;
  error: string;
  code?: string;
  message?: string;
  response: ResponseDetails | null;
  causes?: ErrorDetails[];
}

/** Reading optional customer fields must not replace the original failure. */
export function errorField(value: any, key: string): any {
  try { return value?.[key]; } catch { return undefined; }
}

export function errorText(value: any, preserveFormat = false): string {
  try {
    if (preserveFormat && !(value instanceof Error)) return String(value);
    const message = errorField(value, "message");
    return typeof message === "string" ? message : String(value);
  } catch { return "Unknown error"; }
}

export function errorChildren(value: any): any[] {
  const children = [errorField(value, "cause"), errorField(value, "originalError")];
  const errors = errorField(value, "errors");
  if (Array.isArray(errors)) children.push(...errors.slice(0, 256));
  return children.filter(child => child != null && child !== value);
}

/** Bounded cause traversal, including cause, originalError and AggregateError. */
export function getErrorDetails(error: unknown): ErrorDetails | null {
  let nodes = 0;
  const path = new Set<any>();
  const build = (value: any, depth: number): ErrorDetails | null => {
    if (value == null || depth >= 64 || nodes >= 256 || path.has(value)) return null;
    nodes++;
    path.add(value);
    try {
      let response: ResponseDetails | undefined;
      try { response = cloneResponseDetails(errorField(value, "responseDetails")); } catch {}
      const getter = errorField(value, "getResponseDetails");
      if (typeof getter === "function") {
        try { response = cloneResponseDetails(getter.call(value)); } catch {}
      }
      const raw = errorField(value, "response");
      const status = errorField(value, "status");
      if (!response && raw && typeof errorField(raw, "status") === "number") {
        try {
          response = cloneResponseDetails(raw.responseDetails) ||
            captureResponseDetails(raw);
        } catch {}
      }
      if (!response && typeof status === "number" && status > 0) {
        response = captureResponseDetails({
          status, statusText: "", headers: {}, data: undefined,
        });
        if (response) response.request_id = errorField(value, "requestId") || "";
      }
      const result: ErrorDetails = {
        type: typeof errorField(value, "name") === "string" ? errorField(value, "name") : typeof value,
        error: errorText(value), response: response || null,
      };
      const code = errorField(value, "code");
      const message = errorField(value, "serviceMessage");
      if (typeof code === "string" && code) result.code = code;
      if (typeof message === "string") result.message = message;
      const seen = new Set<any>();
      for (const child of errorChildren(value)) {
        if (nodes >= 256) break;
        if (typeof errorField(child, "status") === "number" &&
          errorField(child, "message") === undefined && errorField(child, "code") === undefined &&
          errorChildren(child).length === 0 &&
          (errorField(child, "headers") !== undefined || errorField(child, "data") !== undefined)) continue;
        if (seen.has(child)) continue;
        seen.add(child);
        const detail = build(child, depth + 1);
        if (!detail) continue;
        (result.causes ??= []).push(detail);
        if (!result.code && detail.code) {
          result.code = detail.code;
          result.message = detail.message;
        }
        if (!result.response && detail.response) result.response = cloneResponseDetails(detail.response)!;
      }
      return result;
    } finally { path.delete(value); }
  };
  return build(error, 0);
}

/** Writes one JSON record. Await completion to observe writable failures. */
export async function printError(writer: Writable, error: unknown): Promise<void> {
  if (error == null) return;
  const text = JSON.stringify(getErrorDetails(error), null, 2) + "\n";
  await new Promise<void>((resolve, reject) => {
    let cleaned = false;
    let destroyCheck: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      cleaned = true;
      if (destroyCheck) clearInterval(destroyCheck);
      writer.removeListener("error", onError);
      writer.removeListener("close", cleanup);
    };
    const onError = (failure: Error) => { cleanup(); reject(failure); };
    writer.once("error", onError);
    writer.once("close", cleanup);
    try {
      writer.write(text, failure => {
        if (failure) {
          // A failing write can precede an asynchronous _destroy error event.
          // emitClose:false can also finish destruction without any event.
          setImmediate(() => {
            if (cleaned) return;
            if (writer.closed || !writer.destroyed) cleanup();
            else {
              destroyCheck = setInterval(() => {
                if (writer.closed) cleanup();
              }, 10);
              destroyCheck.unref();
            }
          });
          reject(failure);
          return;
        }
        cleanup();
        resolve();
      });
    } catch (failure) {
      cleanup();
      reject(failure);
    }
  });
}
