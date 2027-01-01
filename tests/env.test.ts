import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

const valid = { TELEGRAM_OWNER_ID: "123456789" };

describe("loadEnv", () => {
  it("parses a minimal valid environment", () => {
    const env = loadEnv({ ...valid });

    expect(env.TELEGRAM_OWNER_ID).toBe("123456789");
    expect(env.NODE_ENV).toBe("development");
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.PORT).toBe(3000);
  });

  it("fails when TELEGRAM_OWNER_ID is missing", () => {
    expect(() => loadEnv({})).toThrow(/TELEGRAM_OWNER_ID/);
  });

  it("rejects a non-numeric owner id", () => {
    expect(() => loadEnv({ TELEGRAM_OWNER_ID: "not-a-number" })).toThrow(
      /TELEGRAM_OWNER_ID/,
    );
  });

  it("rejects an empty owner id", () => {
    expect(() => loadEnv({ TELEGRAM_OWNER_ID: "   " })).toThrow(
      /TELEGRAM_OWNER_ID/,
    );
  });

  it("coerces PORT from a string", () => {
    const env = loadEnv({ ...valid, PORT: "8080" });
    expect(env.PORT).toBe(8080);
  });

  it("rejects an out-of-range PORT", () => {
    expect(() => loadEnv({ ...valid, PORT: "0" })).toThrow(/PORT/);
    expect(() => loadEnv({ ...valid, PORT: "70000" })).toThrow(/PORT/);
  });

  it("rejects an unknown NODE_ENV", () => {
    expect(() => loadEnv({ ...valid, NODE_ENV: "staging" })).toThrow(
      /NODE_ENV/,
    );
  });

  it("never includes the offending value in the error message", () => {
    try {
      loadEnv({ TELEGRAM_OWNER_ID: "secret-owner-value" });
      expect.unreachable("loadEnv should have thrown");
    } catch (error) {
      expect(String(error)).not.toContain("secret-owner-value");
    }
  });
});
