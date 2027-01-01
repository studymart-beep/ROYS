import { describe, expect, it, vi } from "vitest";
import {
  checkDatabaseConnection,
  createSupabaseDatabase,
} from "../src/db/client.js";
import { DatabaseError } from "../src/db/errors.js";
import { createFakeSupabase } from "./helpers/fake-supabase.js";

const fastRetry = {
  sleep: async () => {},
  random: () => 0,
  baseDelayMs: 1,
  maxDelayMs: 2,
};

describe("createSupabaseDatabase", () => {
  it("rejects an invalid timeout", () => {
    expect(() =>
      createSupabaseDatabase({
        url: "https://test-project.supabase.co",
        serviceRoleKey: "sb_secret_synthetic_0123456789",
        timeoutMs: 0,
      }),
    ).toThrow(/timeoutMs/);
  });

  it("creates a client without touching the network", () => {
    const fake = createFakeSupabase();
    expect(Object.keys(fake.state)).toContain("conversations");
    expect(fake.requests).toEqual([]);
    expect(fake.db).toBeDefined();
  });
});

describe("checkDatabaseConnection", () => {
  it("succeeds against a reachable database", async () => {
    const fake = createFakeSupabase();

    await expect(
      checkDatabaseConnection(fake.db, fastRetry),
    ).resolves.toBeUndefined();

    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.table).toBe("conversations");
  });

  it("retries transient failures and succeeds", async () => {
    const fake = createFakeSupabase();
    fake.failNext({ times: 2, status: 503, table: "conversations" });
    const sleep = vi.fn(async (_ms: number) => {});

    await expect(
      checkDatabaseConnection(fake.db, { ...fastRetry, sleep }),
    ).resolves.toBeUndefined();

    expect(fake.requests).toHaveLength(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("surfaces a sanitised error after retries are exhausted", async () => {
    const fake = createFakeSupabase();
    fake.failNext({ times: Infinity, status: 503, table: "conversations" });
    const sleep = vi.fn(async (_ms: number) => {});

    const error = await checkDatabaseConnection(fake.db, {
      ...fastRetry,
      sleep,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseError);
    const dbError = error as DatabaseError;
    expect(dbError.code).toBe("unavailable");
    expect(dbError.operation).toBe("checkDatabaseConnection");
    expect(dbError.attempts).toBe(3);
    expect(fake.requests).toHaveLength(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry a missing-schema failure", async () => {
    const fake = createFakeSupabase();
    fake.failNext({
      table: "conversations",
      status: 404,
      errorBody: { code: "PGRST205", message: "table not found" },
    });
    const sleep = vi.fn(async (_ms: number) => {});

    const error = await checkDatabaseConnection(fake.db, {
      ...fastRetry,
      sleep,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).code).toBe("schema");
    expect(fake.requests).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
