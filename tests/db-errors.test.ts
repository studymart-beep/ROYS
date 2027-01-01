import { describe, expect, it } from "vitest";
import {
  DatabaseError,
  RETRYABLE_DATABASE_CODES,
  throwIfDatabaseError,
  toDatabaseError,
  type DatabaseErrorCode,
} from "../src/db/errors.js";

describe("database error classification", () => {
  it.each([
    [408, "timeout"],
    [504, "timeout"],
    [429, "rate_limited"],
    [500, "unavailable"],
    [502, "unavailable"],
    [503, "unavailable"],
    [401, "unauthorised"],
    [403, "unauthorised"],
    [404, "not_found"],
    [409, "conflict"],
    [400, "invalid_input"],
    [422, "invalid_input"],
  ] as const)("maps HTTP %i to %s", (status, expected) => {
    const error = toDatabaseError({ message: "raw detail" }, "op", 1, status);
    expect(error.code).toBe(expected);
    expect(error.status).toBe(status);
    expect(error.operation).toBe("op");
    expect(error.retryable).toBe(RETRYABLE_DATABASE_CODES.has(expected));
  });

  it.each([
    ["08006", "connection"],
    ["57014", "timeout"],
    ["40001", "unavailable"],
    ["40P01", "unavailable"],
    ["57P01", "unavailable"],
    ["23505", "conflict"],
    ["23502", "invalid_input"],
    ["23503", "invalid_input"],
    ["23514", "invalid_input"],
    ["22P02", "invalid_input"],
    ["42501", "unauthorised"],
    ["42P01", "schema"],
    ["42703", "schema"],
    ["42883", "schema"],
    ["PGRST205", "schema"],
    ["PGRST204", "schema"],
    ["PGRST202", "schema"],
    ["PGRST116", "not_found"],
    ["PGRST301", "unauthorised"],
    ["PGRST302", "unauthorised"],
  ] as const)("maps SQLSTATE/PostgREST code %s to %s", (code, expected) => {
    const error = toDatabaseError({ code, message: "raw detail" }, "op");
    expect(error.code).toBe(expected);
  });

  it("prefers an explicit SQL code over an HTTP status", () => {
    const error = toDatabaseError(
      { code: "23505", message: "duplicate key value" },
      "op",
      1,
      500,
    );
    expect(error.code).toBe("conflict");
  });

  it("classifies aborts and timeouts as timeout", () => {
    const abort = Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
    });
    expect(toDatabaseError(abort, "op").code).toBe("timeout");

    const postgrestAbort = {
      message: "AbortError: This operation was aborted",
      hint: "Request was aborted (timeout or manual cancellation)",
      code: "",
    };
    const error = toDatabaseError(postgrestAbort, "op", 1, 0);
    expect(error.code).toBe("timeout");
  });

  it("classifies network failures as connection errors", () => {
    expect(
      toDatabaseError(new TypeError("fetch failed"), "op", 1, 0).code,
    ).toBe("connection");
    expect(
      toDatabaseError(
        {
          message: "TypeError: fetch failed",
          details: "Caused by: Error: connect ECONNREFUSED",
          hint: "",
          code: "",
        },
        "op",
        1,
        0,
      ).code,
    ).toBe("connection");
    expect(toDatabaseError({ message: "x" }, "op", 1, 0).code).toBe(
      "connection",
    );

    const withCause = new Error("wrapper", {
      cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    });
    expect(toDatabaseError(withCause, "op").code).toBe("connection");
  });

  it("classifies timeout causes as timeout", () => {
    const withCause = new Error("wrapper", {
      cause: Object.assign(new Error("connect"), { code: "ETIMEDOUT" }),
    });
    expect(toDatabaseError(withCause, "op").code).toBe("timeout");
  });

  it("falls back to unknown for unrecognised errors", () => {
    expect(toDatabaseError({ message: "mystery" }, "op").code).toBe("unknown");
    expect(toDatabaseError("boom", "op").code).toBe("unknown");
    expect(toDatabaseError(null, "op").code).toBe("unknown");
  });

  it("never includes raw database text in the error message", () => {
    const raw = "private message body from the database";
    const error = toDatabaseError(
      {
        code: "23505",
        message: `duplicate key value: ${raw}`,
        details: raw,
        hint: raw,
      },
      "rememberMemory",
      2,
      409,
    );
    expect(error).toBeInstanceOf(DatabaseError);
    expect(error.message).toBe(
      "Database operation failed (rememberMemory): conflict",
    );
    expect(error.message).not.toContain(raw);
    expect(error.attempts).toBe(2);
    expect(error.cause).toBeDefined();
  });

  it("marks only transient codes as retryable", () => {
    const retryable: DatabaseErrorCode[] = [
      "connection",
      "timeout",
      "unavailable",
      "rate_limited",
    ];
    const notRetryable: DatabaseErrorCode[] = [
      "conflict",
      "invalid_input",
      "unauthorised",
      "not_found",
      "schema",
      "unknown",
    ];
    for (const code of retryable) {
      expect(new DatabaseError(code, { operation: "op" }).retryable).toBe(true);
    }
    for (const code of notRetryable) {
      expect(new DatabaseError(code, { operation: "op" }).retryable).toBe(
        false,
      );
    }
  });

  it("re-wraps an existing DatabaseError with new attempt count", () => {
    const original = new DatabaseError("timeout", {
      operation: "getHistory",
      status: 504,
      attempts: 1,
    });
    const wrapped = toDatabaseError(original, "outer", 3);
    expect(wrapped.code).toBe("timeout");
    expect(wrapped.operation).toBe("getHistory");
    expect(wrapped.attempts).toBe(3);
    expect(wrapped.status).toBe(504);
  });
});

describe("throwIfDatabaseError", () => {
  it("does nothing when there is no error", () => {
    expect(() =>
      throwIfDatabaseError({ error: null, status: 200 }, "op"),
    ).not.toThrow();
  });

  it("throws a sanitised DatabaseError using the response status", () => {
    let caught: unknown;
    try {
      throwIfDatabaseError(
        {
          error: {
            code: "42501",
            message: "permission denied for table user_memories",
          },
          status: 403,
        },
        "recallMemories",
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DatabaseError);
    const dbError = caught as DatabaseError;
    expect(dbError.code).toBe("unauthorised");
    expect(dbError.operation).toBe("recallMemories");
    expect(dbError.status).toBe(403);
    expect(dbError.message).not.toContain("permission denied");
    expect(dbError.message).not.toContain("user_memories");
  });

  it("classifies a failed GET with HTTP status 0 as a connection error", () => {
    expect(() =>
      throwIfDatabaseError(
        {
          error: { code: "", message: "TypeError: fetch failed" },
          status: 0,
        },
        "getHistory",
      ),
    ).toThrow(expect.objectContaining({ code: "connection" }));
  });
});
