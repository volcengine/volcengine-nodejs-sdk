import type { HttpResponse } from "../types/request-handler";
import { HttpRequestError } from "../types/http-request-error";
import { captureResponseDetails, cloneResponseDetails, resolveRequestId } from "../types/response-details";

function bodyText(data: any): string {
  if (typeof data === "string") return data;
  if (data === undefined) return "";
  try { return JSON.stringify(data) ?? String(data); } catch { return String(data); }
}

/** One parser for API responses, with strict validation for internal STS exchanges. */
export function createResponseError(
  response: HttpResponse,
  validateStsCredentials = false,
  handlerRejected = false,
): HttpRequestError | undefined {
  const { status, statusText } = response;
  const successful = status >= 200 && status <= 299;
  let data = response.data;
  let diagnostic: string | undefined;
  let reason: string | undefined;
  const raw = response.dataDecoded ? response.responseDetails?.body : data;
  if (typeof raw === "string" || Buffer.isBuffer(raw)) {
    const text = (Buffer.isBuffer(raw) ? raw.toString("utf8") : raw).replace(/^\uFEFF/, "");
    try {
      const parsed = JSON.parse(text);
      if (!response.dataDecoded) data = parsed;
    } catch {
      const contentType = Object.entries(response.headers || {}).find(([key]) =>
        key.toLowerCase() === "content-type")?.[1];
      const json = String(contentType || "").toLowerCase().includes("json");
      if (validateStsCredentials || (text.trim() && status !== 204 && status !== 205 &&
        (json || (!contentType && /^[\s]*[{[]/.test(text))))) {
        diagnostic = "SerializationError";
        reason = "failed to decode response";
      }
    }
  }
  const metadata = data?.ResponseMetadata;
  const apiError = metadata?.Error;
  const standard = typeof apiError?.Code === "string" && apiError.Code.trim() !== "";
  const simple = !standard && typeof data?.errorcode === "string" && data.errorcode.trim() !== "";
  if (metadata != null && (typeof metadata !== "object" || Array.isArray(metadata))) {
    diagnostic = "SerializationError";
    reason = "invalid ResponseMetadata";
  } else if (apiError && (typeof apiError !== "object" || Array.isArray(apiError))) {
    diagnostic = "SerializationError";
    reason = "invalid ResponseMetadata.Error";
  }
  if (!standard && !simple && !apiError && !diagnostic && successful && validateStsCredentials) {
    const credentials = data?.Result?.Credentials;
    if (!credentials || !["AccessKeyId", "SecretAccessKey", "SessionToken"].every(
      key => typeof credentials[key] === "string" && credentials[key].trim())) {
      diagnostic = "UnknownError";
      reason = "STS response returned empty credentials";
    } else if (credentials.ExpiredTime != null && !Number.isFinite(Date.parse(credentials.ExpiredTime))) {
      diagnostic = "SerializationError";
      reason = "failed to decode STS expiration";
    }
  }
  if (!apiError && !simple && !diagnostic && successful) return undefined;

  const parsed = { ...response, data };
  const requestId = resolveRequestId(parsed);
  const requestIdMessage = requestId ? `, RequestId: ${requestId}` : "";
  const code = standard ? apiError.Code : simple ? data.errorcode : diagnostic || "UnknownError";
  const serviceMessage = standard ? apiError.Message ?? "" : simple ? data.message ?? "" : reason || "non-standard error response";
  const originalMetadata = response.data?.ResponseMetadata;
  const httpMessage = `HTTP ${status}: ${statusText || "Error"}`;
  let message: string;
  if (handlerRejected && !successful) {
    message = httpMessage;
  } else if (!handlerRejected && standard && originalMetadata?.Error === apiError) {
    message = `[${code}] ${apiError.Message} (RequestId: ${originalMetadata.RequestId})`;
  } else if ((standard || simple) && successful) {
    message = `[${code}] ${serviceMessage} (HTTP ${status}${requestIdMessage})`;
  } else {
    message = `${httpMessage}${requestId ? ` (RequestId: ${requestId})` : ""}; response body: ${bodyText(response.data)}`;
  }
  const details = cloneResponseDetails(response.responseDetails) ||
    captureResponseDetails(parsed);
  if (details) details.request_id = requestId || details.request_id;
  return new HttpRequestError("ApiException", message, status, response.data, response, requestId, details, code, serviceMessage);
}
