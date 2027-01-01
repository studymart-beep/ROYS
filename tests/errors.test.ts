import { describe, expect, it } from "vitest";
import {
  codeForStatus,
  GeminiError,
  RETRYABLE_CODES,
  toGeminiError,
} from "../src/ai/errors.js";

function withStatus(status: number, message = "boom"): Error {
  return Object.assign(new Error(message), { status });
}

describe("GeminiError", () => {
  it("marks exactly the retryable codes as retryable", () => {
    expect(new GeminiError("x", { code: "rate_limited" }).retryable).toBe(true);
    expect(new GeminiError("x", { code: "timeout" }).retryable).toBe(true);
    expect(new GeminiError("x", { code: "network" }).retryable).toBe(true);
    expect(new GeminiError("x", { code: "server_error" }).retryable).toBe(true);
    expect(new GeminiError("x", { code: "unauthenticated" }).retryable).toBe(
      false,
    );
    expect(new GeminiError("x", { code: "invalid_request" }).retryable).toBe(
      false,
    );
    expect(new GeminiError("x", { code: "unknown" }).retryable).toBe(false);
  });

  it("exposes only the configured fields", () => {
    const error = new GeminiError("boom", {
      code: "server_error",
      status: 503,
      attempts: 2,
    });

    expect(error.code).toBe("server_error");
    expect(error.status).toBe(503);
    expect(error.attempts).toBe(2);
    expect(error.name).toBe("GeminiError");
    expect(error).toBeInstanceOf(Error);
  });

  it("omits status and attempts when not provided", () => {
    const error = new GeminiError("boom", { code: "unknown" });

    expect(error.status).toBeUndefined();
    expect(error.attempts).toBeUndefined();
  });
});

describe("codeForStatus", () => {
  it("maps the HTTP statuses ROYS cares about", () => {
    expect(codeForStatus(429)).toBe("rate_limited");
    expect(codeForStatus(401)).toBe("unauthenticated");
    expect(codeForStatus(403)).toBe("unauthenticated");
    expect(codeForStatus(408)).toBe("timeout");
    expect(codeForStatus(400)).toBe("invalid_request");
    expect(codeForStatus(404)).toBe("invalid_request");
    expect(codeForStatus(500)).toBe("server_error");
    expect(codeForStatus(503)).toBe("server_error");
    expect(codeForStatus(200)).toBe("unknown");
  });

  it("keeps every retryable status in the retry set", () => {
    for (const status of [429, 408, 500, 503]) {
      expect(RETRYABLE_CODES.has(codeForStatus(status))).toBe(true);
    }
    for (const status of [400, 401, 403, 404]) {
      expect(RETRYABLE_CODES.has(codeForStatus(status))).toBe(false);
    }
  });
});

describe("toGeminiError", () => {
  it("passes an existing GeminiError through unchanged", () => {
    const original = new GeminiError("rate limited", {
      code: "rate_limited",
      attempts: 3,
    });

    expect(toGeminiError(original)).toBe(original);
  });

  it("classifies an invalid API key reported as HTTP 400", () => {
    const error = toGeminiError(
      withStatus(400, "API key not valid. Please pass a valid API key."),
    );

    expect(error.code).toBe("unauthenticated");
    expect(error.status).toBe(400);
  });

  it("classifies an API key problem reported as HTTP 403", () => {
    const error = toGeminiError(
      withStatus(403, "requests from this API key are not permitted"),
    );

    expect(error.code).toBe("unauthenticated");
  });

  it("keeps an unrelated HTTP 400 as an invalid request", () => {
    const error = toGeminiError(withStatus(400, "Invalid JSON payload"));

    expect(error.code).toBe("invalid_request");
    expect(error.retryable).toBe(false);
  });

  it("maps timeouts from the name", () => {
    const timeout = Object.assign(new Error("aborted"), {
      name: "TimeoutError",
    });
    expect(toGeminiError(timeout).code).toBe("timeout");

    const aborted = Object.assign(new Error("stop"), { name: "AbortError" });
    expect(toGeminiError(aborted).code).toBe("timeout");
  });

  it("maps network-level failures", () => {
    expect(toGeminiError(new TypeError("fetch failed")).code).toBe("network");
  });

  it("falls back to unknown for anything else", () => {
    expect(toGeminiError(new Error("weird")).code).toBe("unknown");
    expect(toGeminiError("a string").code).toBe("unknown");
    expect(toGeminiError(undefined).code).toBe("unknown");
    expect(toGeminiError(null).code).toBe("unknown");
  });

  it("records how many attempts were made", () => {
    expect(toGeminiError(withStatus(500), 3).attempts).toBe(3);
  });

  it("keeps the original error as the cause for debugging", () => {
    const original = withStatus(503, "Service Unavailable");
    const error = toGeminiError(original);

    expect(error.cause).toBe(original);
  });

  it("never leaks an API key embedded in the original message", () => {
    const key = "AIzaSyFakeKeyForTest12345678901234567";
    const error = toGeminiError(withStatus(400, `Invalid key ${key}`));

    expect(String(error)).not.toContain(key);
    expect(JSON.stringify({ message: error.message })).not.toContain(key);
  });
});
