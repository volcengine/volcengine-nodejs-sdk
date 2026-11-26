import { canonicalQueryString } from "../utils/signer";
import type { RequestHandler } from "../types/request-handler";
import { HttpRequestError } from "../types/http-request-error";
import type { Args, MiddlewareFunction, MiddlewareStackOptions } from "./types";
import { PRIORITY } from "./priority";

import { createResponseError } from "../utils/response-error";
import { errorField, errorText } from "../utils/error-details";
import { captureResponseDetails, cloneResponseDetails } from "../types/response-details";
import { decompressionFailures } from "../request-handlers/axios-handler";

export function createHttpRequestMiddleware(
  requestHandler: RequestHandler,
  isCredentialExchange: () => boolean = () => false,
): {
  middleware: MiddlewareFunction;
  options: MiddlewareStackOptions;
} {
  const middleware: MiddlewareFunction =
    (next, context) => async (args: Args) => {
      const { request } = args;
      const clientConfig = context.clientConfig || {};

      let url = `${request.protocol || "https"}://${request.host}${
        request.pathname || "/"
      }`.trim();
      const queryString = canonicalQueryString(request.params as any);
      if (queryString) url += "?" + queryString;
      const validateStsCredentials = isCredentialExchange();

      try {
        const response = await requestHandler.request({
          url,
          timeout:
            request.timeout ?? clientConfig.httpOptions?.readTimeout ?? clientConfig.httpOptions?.timeout ?? 30 * 1000,
          method: request.method,
          headers: request.headers || {},
          data: request.body,
          signal: request.signal,
        });

        const responseError = createResponseError(response, validateStsCredentials);
        if (responseError) throw responseError;

        return next({ ...args, response });
      } catch (error) {
        if (error instanceof HttpRequestError) {
          throw error;
        }
        const errorMessage = errorText(error, true);
        const response = (error as any)?.response;
        const status = response?.status ?? (error as any)?.status;
        const data =
          response?.data !== undefined
            ? response.data
            : (error as any)?.data;
        const code = errorField(error, "code");
        const details = cloneResponseDetails(errorField(error, "responseDetails")) ||
          cloneResponseDetails(response?.responseDetails) ||
          (response ? captureResponseDetails(response) : undefined);
        const canceled = code === "ERR_CANCELED" || code === "ABORT_ERR" ||
          errorField(error, "name") === "AbortError" || request.signal?.aborted;
        if (canceled) {
          throw new HttpRequestError("Exception", `HTTP request failed: ${errorMessage || "Unknown error"}`,
            status ?? details?.status_code, data, error, details?.request_id, details,
            "RequestCanceled", errorMessage);
        }
        // Axios also uses ERR_BAD_RESPONSE for complete HTTP 5xx responses.
        // Uncaptured bytes alone do not prove that a custom handler's read failed.
        const readInterrupted = decompressionFailures.has(error as object) || (code === "ERR_BAD_RESPONSE" &&
          (!response || response.request?.res?.complete === false ||
            (details?.body_captured === true && details.body_complete === false)));
        if (readInterrupted) {
          throw new HttpRequestError("Exception", `HTTP request failed: ${errorMessage || "Unknown error"}`,
            status ?? details?.status_code, data, error, details?.request_id, details,
            "ReadError", errorMessage);
        }

        if (typeof status === "number") {
          const responseError = createResponseError({
            ...response,
            status,
            data,
            statusText: response?.statusText || "Error",
            headers: response?.headers || {},
          }, validateStsCredentials, true);
          if (responseError) {
            // Preserve the original response identity for existing callers.
            responseError.originalError = response || error;
            if (response && response !== error) responseError.cause = error;
            throw responseError;
          }
        }

        // Network Errors
        if (
          [
            "ECONNREFUSED", // urllib3.exceptions.NewConnectionError
            "ETIMEDOUT", // urllib3.exceptions.ConnectTimeoutError, socket.timeout
            "ECONNRESET", // urllib3.exceptions.ProtocolError (partial)
            "ENOTFOUND", // socket.gaierror
            "EHOSTUNREACH", // urllib3.exceptions.NewConnectionError (No Route to Host)
            "EAI_AGAIN", // socket.gaierror (DNS temporary failure)
            "EPROTO", // urllib3.exceptions.ProtocolError
            "ECONNABORTED", // urllib3.exceptions.ReadTimeoutError (Axios)
            "ENETUNREACH", // urllib3.exceptions.NewConnectionError (Network Unreachable)
            "EPIPE", // urllib3.exceptions.ProtocolError (Broken Pipe)
          ].includes(code) ||
          errorMessage.toLowerCase().includes("timeout") ||
          errorMessage.toLowerCase().includes("network error")
        ) {
          throw new HttpRequestError(
            "NetworkError",
            `Network error: ${errorMessage}`,
            undefined,
            undefined,
            error, undefined, details, "RequestError", errorMessage
          );
        }

        // SSL Errors - Treat as ApiException with status 0
        if (
          [
            "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
            "CERT_HAS_EXPIRED",
            "DEPTH_ZERO_SELF_SIGNED_CERT",
            "ERR_TLS_CERT_ALTNAME_INVALID",
          ].includes(code) ||
          errorMessage.toLowerCase().includes("ssl")
        ) {
          throw new HttpRequestError(
            "ApiException",
            `SSL Error: ${errorMessage}`,
            0,
            undefined,
            error, undefined, details, typeof code === "string" ? code : "SSLError", errorMessage
          );
        }

        throw new HttpRequestError(
          "Exception",
          `HTTP request failed: ${errorMessage || "Unknown error"}`,
          status,
          data,
          error, undefined, details, "RequestError", errorMessage
        );
      }
    };

  const options: MiddlewareStackOptions = {
    step: PRIORITY.httpRequestMiddleware.step,
    name: "httpRequestMiddleware",
    priority: PRIORITY.httpRequestMiddleware.priority,
  };

  return { middleware, options };
}
