import { createHttpRequestMiddleware } from "../src/middlewares/http-request";
import { MockRequestHandler } from "../src/testing/mock-request-handler";
import { HttpRequestError } from "../src/types/http-request-error";
import { MiddlewareContext } from "../src/middlewares/types";
import { HttpResponse, RequestHandler } from "../src/types/request-handler";

const requestArgs = {
  request: { host: "test.com", protocol: "https", method: "GET" },
  input: {},
};

function createHandler(requestHandler: RequestHandler) {
  const next = jest.fn(async (args) => args);
  const { middleware } = createHttpRequestMiddleware(requestHandler);
  return { handler: middleware(next, {} as MiddlewareContext), next };
}

describe("Error Parsing Logic", () => {
  it("should parse ResponseMetadata.Error when status is 400", async () => {
    const mockHandler = new MockRequestHandler();
    const responseData = {
      ResponseMetadata: {
        RequestId: "req-123",
        Action: "Test",
        Version: "1",
        Service: "test",
        Region: "cn-beijing",
        Error: {
          Code: "InvalidAction",
          Message: "The action is not supported",
        },
      },
    };

    mockHandler.mock("https://test.com/", {
      status: 400,
      statusText: "Bad Request",
      data: responseData,
    });

    const { middleware } = createHttpRequestMiddleware(mockHandler);
    const next = jest.fn();
    const context: MiddlewareContext = {} as any;

    const handler = middleware(next, context);

    try {
      await handler({
        request: {
          host: "test.com",
          protocol: "https",
          path: "/",
        } as any,
        input: {},
      });
      throw new Error("Should have thrown HttpRequestError");
    } catch (error) {
      expect(error).toBeInstanceOf(HttpRequestError);
      const httpError = error as HttpRequestError;
      expect(httpError.message).toBe(
        "HTTP 400: Bad Request"
      );
      expect(httpError.code).toBe("InvalidAction");
      expect(httpError.serviceMessage).toBe("The action is not supported");
      expect(httpError.status).toBe(400);
      expect(httpError.data).toEqual(responseData);
      expect(httpError.requestId).toBe("req-123");
    }
  });

  it("should parse ResponseMetadata.Error even when status is 200", async () => {
    const mockHandler = new MockRequestHandler();
    const responseData = {
      ResponseMetadata: {
        RequestId: "req-200",
        Action: "Test",
        Version: "1",
        Service: "test",
        Region: "cn-beijing",
        Error: {
          Code: "BusinessError",
          Message: "Something went wrong logically",
        },
      },
    };

    mockHandler.mock("https://test.com/", {
      status: 200,
      data: responseData,
    });

    const { middleware } = createHttpRequestMiddleware(mockHandler);
    const next = jest.fn();
    const context: MiddlewareContext = {} as any;

    const handler = middleware(next, context);

    try {
      await handler({
        request: {
          host: "test.com",
          protocol: "https",
          path: "/",
        } as any,
        input: {},
      });
      throw new Error("Should have thrown HttpRequestError for business error");
    } catch (error) {
      expect(error).toBeInstanceOf(HttpRequestError);
      const httpError = error as HttpRequestError;
      expect(httpError.message).toBe(
        "[BusinessError] Something went wrong logically (RequestId: req-200)"
      );
      expect(httpError.status).toBe(200);
      expect(httpError.data).toEqual(responseData);
      expect(httpError.requestId).toBe("req-200");
    }
  });
});

describe("HTTP response diagnostics", () => {
  function responseHandler(response: HttpResponse, rejected: boolean) {
    return createHandler({
      request: rejected
        ? jest.fn().mockRejectedValue({ response })
        : jest.fn().mockResolvedValue(response),
    });
  }

  it.each([400, 504])(
    "[defect-probing] should reject a resolved non-TOP HTTP %i response",
    async (status) => {
      const response: HttpResponse = {
        status,
        statusText: "Error",
        headers: {},
        data: "upstream failed",
      };
      const { handler, next } = createHandler({
        request: jest.fn().mockResolvedValue(response),
      });

      await expect(handler(requestArgs)).rejects.toMatchObject({
        name: "ApiException",
        status,
        data: response.data,
        originalError: response,
      });
      expect(next).not.toHaveBeenCalled();
    }
  );

  it.each(["", false, 0, null])(
    "[defect-probing] should preserve direct error data %p",
    async (data) => {
      const { handler } = createHandler({
        request: jest.fn().mockRejectedValue({
          status: 504,
          data,
        }),
      });

      await expect(handler(requestArgs)).rejects.toMatchObject({
        status: 504,
        data,
      });
    }
  );

  describe.each([false, true])("rejected response: %p", (rejected) => {
    it.each([
      { Message: "operation failed" },
      { Code: "", Message: "operation failed" },
      { Code: " ", Message: "operation failed" },
      { Code: 123, Message: "operation failed" },
      {},
    ])(
      "[defect-probing] should reject HTTP 200 with an Error lacking a valid Code: %p",
      async (apiError) => {
        const data = {
          ResponseMetadata: { RequestId: "body-id", Error: apiError },
        };
        const response: HttpResponse = {
          status: 200,
          statusText: "OK",
          headers: { "X-Tt-Logid": "header-id" },
          data,
        };
        const { handler, next } = responseHandler(response, rejected);

        await expect(handler(requestArgs)).rejects.toMatchObject({
          name: "ApiException",
          status: 200,
          requestId: "body-id",
          data,
          originalError: response,
          message: `HTTP 200: OK (RequestId: body-id); response body: ${JSON.stringify(data)}`,
        });
        expect(next).not.toHaveBeenCalled();
      }
    );

    it.each([200, 400, 500])(
      "should expose TOP business errors with HTTP status %i",
      async (status) => {
        const response: HttpResponse = {
          status,
          statusText: "Error",
          headers: { "X-Tt-Logid": "header-id" },
          data: {
            ResponseMetadata: {
              RequestId: "body-id",
              Error: { Code: "BusinessError", Message: "action failed" },
            },
          },
        };
        const { handler, next } = responseHandler(response, rejected);

        await expect(handler(requestArgs)).rejects.toMatchObject({
          name: "ApiException",
          status,
          requestId: "body-id",
          code: "BusinessError",
          serviceMessage: "action failed",
          message: rejected
            ? (status === 200 ? "[BusinessError] action failed (HTTP 200, RequestId: body-id)" : `HTTP ${status}: Error`)
            : "[BusinessError] action failed (RequestId: body-id)",
          data: response.data,
          originalError: response,
        });
        expect(next).not.toHaveBeenCalled();
      }
    );

    it.each([
      ["<html>Gateway Timeout</html>", "<html>Gateway Timeout</html>"],
      ["upstream failed\nplease retry", "upstream failed\nplease retry"],
      ["", ""],
      [null, "null"],
      [false, "false"],
      [0, "0"],
      [{ error: "upstream failed" }, '{"error":"upstream failed"}'],
      [
        { ResponseMetadata: { Error: { Code: "" } } },
        '{"ResponseMetadata":{"Error":{"Code":""}}}',
      ],
    ])("should include non-TOP response body %p", async (data, body) => {
      const response: HttpResponse = {
        status: 504,
        statusText: "Gateway Timeout",
        headers: { "X-Tt-Logid": "header-id" },
        data,
      };
      const { handler } = responseHandler(response, rejected);

      await expect(handler(requestArgs)).rejects.toMatchObject({
        name: "ApiException",
        status: 504,
        requestId: "header-id",
        data,
        originalError: response,
        message: rejected ? "HTTP 504: Gateway Timeout"
          : `HTTP 504: Gateway Timeout (RequestId: header-id); response body: ${body}`,
      });
    });

    it.each([
      [
        { "X-TOP-REQUESTID": "first", "X-Top-Request-Id": "second", "X-Tt-Logid": "third" },
        "first",
      ],
      [{ "X-Top-Requestid": " ", "X-Top-Request-Id": "second", "X-Tt-Logid": "third" }, "second"],
      [{ "x-tt-logid": "third" }, "third"],
      [{ "X-Top-Requestid": ["", "array-id"], "X-Tt-Logid": "third" }, "array-id"],
      [{ "X-Tt-Logid": "" }, undefined],
      [{}, undefined],
    ])("should resolve RequestID from headers %p", async (headers, requestId) => {
      const response: HttpResponse = {
        status: 502,
        statusText: "Bad Gateway",
        headers: headers as HttpResponse["headers"],
        data: { ResponseMetadata: { RequestId: " " } },
      };
      const { handler } = responseHandler(response, rejected);

      await expect(handler(requestArgs)).rejects.toMatchObject({
        requestId,
        message: rejected ? "HTTP 502: Bad Gateway" : `HTTP 502: Bad Gateway${
          requestId ? ` (RequestId: ${requestId})` : ""
        }; response body: {"ResponseMetadata":{"RequestId":" "}}`,
      });
    });
  });

  it("should preserve a complete long response body", async () => {
    const data = "upstream failed\n".repeat(1000);
    const { handler } = responseHandler({
      status: 504, statusText: "Gateway Timeout", headers: {}, data,
    }, true);

    await expect(handler(requestArgs)).rejects.toMatchObject({
      data,
      message: "HTTP 504: Gateway Timeout",
    });
  });

  it("should preserve a cyclic custom response without masking the HTTP error", async () => {
    const data: any = { message: "upstream failed" };
    data.self = data;
    const { handler } = responseHandler({
      status: 500, statusText: "Error", headers: {}, data,
    }, false);

    await expect(handler(requestArgs)).rejects.toMatchObject({
      name: "ApiException", status: 500, data,
      message: "HTTP 500: Error; response body: [object Object]",
    });
  });

  it.each([
    null,
    "",
    { result: "success" },
    { ResponseMetadata: {} },
    { ResponseMetadata: { Error: null } },
    { ResponseMetadata: { Error: false } },
  ])(
    "should allow successful responses without TOP errors: %p",
    async (data) => {
      const response: HttpResponse = {
        status: 200, statusText: "OK", headers: {}, data,
      };
      const { handler, next } = responseHandler(response, false);

      await expect(handler(requestArgs)).resolves.toMatchObject({ response });
      expect(next).toHaveBeenCalledTimes(1);
    }
  );

  it("should preserve custom HttpRequestError instances", async () => {
    const error = new HttpRequestError(
      "ApiException", "custom error", 400, undefined, undefined, "custom-id"
    );
    const { handler } = createHandler({
      request: jest.fn().mockRejectedValue(error),
    });

    await expect(handler(requestArgs)).rejects.toBe(error);
  });
});
