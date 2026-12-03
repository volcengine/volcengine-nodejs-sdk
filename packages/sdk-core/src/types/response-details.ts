import type { HttpResponse } from "./request-handler";

/** Copied diagnostics. Body is the bytes delivered by the HTTP adapter. */
export interface ResponseDetails {
  status_code: number;
  status?: string;
  proto?: string;
  request_id: string;
  headers: Record<string, string | string[]>;
  trailers?: Record<string, string | string[]>;
  body: string | null;
  body_encoding?: "utf-8" | "base64";
  body_captured: boolean;
  body_complete: boolean;
}

function copyHeaders(headers: any): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers || {})) {
    Object.defineProperty(result, name, {
      value: Array.isArray(value) ? value.map(String) : String(value),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return result;
}

export function cloneResponseDetails(details?: ResponseDetails): ResponseDetails | undefined {
  if (!details) return undefined;
  return {
    ...details,
    headers: copyHeaders(details.headers),
    ...(details.trailers ? { trailers: copyHeaders(details.trailers) } : {}),
  };
}

export function resolveRequestId(response: HttpResponse): string | undefined {
  const id = response.data?.ResponseMetadata?.RequestId;
  if (typeof id === "string" && id.trim()) return id.trim();
  const headers = Object.entries(response.headers || {});
  for (const wanted of ["x-top-requestid", "x-top-request-id", "x-tt-logid"]) {
    for (const [name, value] of headers) {
      if (name.toLowerCase() !== wanted) continue;
      for (const candidate of Array.isArray(value) ? value : [value]) {
        if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
      }
    }
  }
  return undefined;
}

export function captureResponseDetails(
  response: HttpResponse,
  body?: string | Buffer,
  complete = true,
  proto?: string,
  trailers?: Record<string, string | string[]>,
): ResponseDetails | undefined {
  if (!response || !Number.isFinite(response.status) || response.status <= 0) return undefined;
  const captured = typeof body === "string" || Buffer.isBuffer(body);
  const bytes = captured ? Buffer.from(body!) : undefined;
  const text = bytes?.toString("utf8");
  const utf8 = bytes && Buffer.from(text!, "utf8").equals(bytes);
  return {
    status_code: response.status,
    status: response.statusText,
    proto,
    request_id: resolveRequestId(response) || "",
    headers: copyHeaders(response.headers),
    ...(trailers ? { trailers: copyHeaders(trailers) } : {}),
    body: bytes ? (utf8 ? text! : bytes.toString("base64")) : null,
    ...(captured ? { body_encoding: utf8 ? "utf-8" as const : "base64" as const } : {}),
    body_captured: captured,
    body_complete: captured && complete,
  };
}
