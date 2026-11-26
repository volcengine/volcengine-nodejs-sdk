import { cloneResponseDetails, type ResponseDetails } from "./response-details";

export type HttpRequestErrorName =
  | "Exception"
  | "ApiException"
  | "NetworkError";

/**
 * HttpRequestError
 * Standardized error class for HTTP request failures
 */
export class HttpRequestError extends Error {
  public status?: number;
  public data?: any;
  public originalError?: any;
  /** Original failure graph when originalError must retain response identity. */
  public cause?: unknown;
  /** Request ID from response metadata or gateway response headers. */
  public requestId?: string;
  public override name: HttpRequestErrorName;
  public code?: string;
  /** Diagnostic message, independent of the original Error.message. */
  public serviceMessage?: string;
  private readonly responseSnapshot?: ResponseDetails;

  constructor(
    name: HttpRequestErrorName = "Exception",
    message: string,
    status?: number,
    data?: any,
    originalError?: any,
    requestId?: string,
    responseDetails?: ResponseDetails,
    code?: string,
    serviceMessage?: string
  ) {
    super(message);
    this.name = name;
    this.status = status;
    this.data = data;
    this.originalError = originalError;
    this.requestId = requestId;
    this.responseSnapshot = cloneResponseDetails(responseDetails);
    this.code = code;
    this.serviceMessage = serviceMessage;

    // Maintain proper stack trace
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, HttpRequestError);
    }
  }

  getResponseDetails(): ResponseDetails | undefined {
    return cloneResponseDetails(this.responseSnapshot);
  }
}
