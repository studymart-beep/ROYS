import { describe, expect, it, vi } from "vitest";
import { DatabaseError } from "../src/db/errors.js";
import { withDatabaseRetry } from "../src/db/retry.js";

function transientError(
  message = "temporary",
  operation = "op",
): DatabaseError {
  return new DatabaseError("unavailable", {
    operation,
    status: 503,
    cause: new Error(message),
  });
}

describe("withDatabaseRetry", () => {
  it("returns immediately on success without sleeping", async () => {
    const sleep = vi.fn(async () => {});
    const operation = vi.fn(async () => "ok");

    const result = await withDatabaseRetry(operation, {
      operation: "test",
      sleep,
    });

    expect(result).toBe("ok");
    expect(operation).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("retries transient errors with exponential backoff and jitter", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(transientError())
      .mockRejectedValueOnce(transientError())
      .mockResolvedValueOnce("recovered");

    const result = await withDatabaseRetry(operation, {
      operation: "test",
      sleep,
      random: () => 0.5,
    });

    expect(result).toBe("recovered");
    expect(operation).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([225, 450]);
  });

  it("uses full base delay when jitter is disabled", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(transientError())
      .mockResolvedValueOnce("ok");

    await withDatabaseRetry(operation, {
      operation: "test",
      sleep,
      jitter: 0,
    });

    expect(sleep).toHaveBeenCalledWith(250);
  });

  it("caps the backoff delay at maxDelayMs", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const operation = vi.fn(async () => {
      throw transientError();
    });

    const error = await withDatabaseRetry(operation, {
      operation: "test",
      attempts: 5,
      baseDelayMs: 1000,
      maxDelayMs: 1500,
      jitter: 0,
      sleep,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).attempts).toBe(5);
    expect(operation).toHaveBeenCalledTimes(5);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([
      1000, 1500, 1500, 1500,
    ]);
  });

  it("stops after the default three attempts", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const operation = vi.fn(async () => {
      throw transientError("temporary", "getHistory");
    });

    const error = await withDatabaseRetry(operation, {
      operation: "getHistory",
      sleep,
      jitter: 0,
    }).catch((e: unknown) => e);

    expect(operation).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).code).toBe("unavailable");
    expect((error as DatabaseError).operation).toBe("getHistory");
    expect((error as DatabaseError).attempts).toBe(3);
    expect((error as DatabaseError).status).toBe(503);
  });

  it("does not retry non-transient errors", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const operation = vi.fn(async () => {
      throw new DatabaseError("invalid_input", {
        operation: "appendMessages",
        status: 400,
      });
    });

    const error = await withDatabaseRetry(operation, {
      operation: "test",
      sleep,
    }).catch((e: unknown) => e);

    expect(operation).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).code).toBe("invalid_input");
    expect((error as DatabaseError).operation).toBe("appendMessages");
    expect((error as DatabaseError).attempts).toBe(1);
  });

  it("converts non-Database errors into sanitised DatabaseErrors", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const operation = vi.fn(async () => {
      throw new TypeError("fetch failed with secret body");
    });

    const error = await withDatabaseRetry(operation, {
      operation: "test",
      sleep,
    }).catch((e: unknown) => e);

    expect(operation).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).code).toBe("connection");
    expect((error as DatabaseError).operation).toBe("test");
    expect((error as DatabaseError).attempts).toBe(3);
    expect((error as DatabaseError).message).not.toContain("secret body");
  });

  it("respects attempts: 1", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const operation = vi.fn(async () => {
      throw transientError();
    });

    const error = await withDatabaseRetry(operation, {
      operation: "test",
      attempts: 1,
      sleep,
    }).catch((e: unknown) => e);

    expect(operation).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect((error as DatabaseError).attempts).toBe(1);
  });

  it("rejects invalid retry configuration", async () => {
    const operation = async () => "ok";
    await expect(
      withDatabaseRetry(operation, { operation: "test", attempts: 0 }),
    ).rejects.toThrow(/attempts/);
    await expect(
      withDatabaseRetry(operation, { operation: "test", attempts: 1.5 }),
    ).rejects.toThrow(/attempts/);
    await expect(
      withDatabaseRetry(operation, { operation: "test", baseDelayMs: -1 }),
    ).rejects.toThrow(/baseDelayMs/);
    await expect(
      withDatabaseRetry(operation, { operation: "test", jitter: 2 }),
    ).rejects.toThrow(/jitter/);
  });
});
