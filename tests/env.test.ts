import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

const valid = {
  TELEGRAM_OWNER_ID: "123456789",
  TELEGRAM_BOT_TOKEN: "123456789:AAHdqTcvCH1vGWJxfSeOFsKhKsQj4j5k2",
  TELEGRAM_WEBHOOK_SECRET: "test_webhook_secret_0123456789",
};

describe("loadEnv", () => {
  it("parses a minimal valid environment", () => {
    const env = loadEnv({ ...valid });

    expect(env.TELEGRAM_OWNER_ID).toBe("123456789");
    expect(env.TELEGRAM_BOT_TOKEN).toBe(valid.TELEGRAM_BOT_TOKEN);
    expect(env.TELEGRAM_WEBHOOK_SECRET).toBe(valid.TELEGRAM_WEBHOOK_SECRET);
    expect(env.PUBLIC_BASE_URL).toBeUndefined();
    expect(env.NODE_ENV).toBe("development");
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.PORT).toBe(3000);
  });

  it("fails when TELEGRAM_OWNER_ID is missing", () => {
    expect(() => loadEnv({})).toThrow(/TELEGRAM_OWNER_ID/);
  });

  it("rejects a non-numeric owner id", () => {
    expect(() =>
      loadEnv({ ...valid, TELEGRAM_OWNER_ID: "not-a-number" }),
    ).toThrow(/TELEGRAM_OWNER_ID/);
  });

  it("rejects an empty owner id", () => {
    expect(() => loadEnv({ ...valid, TELEGRAM_OWNER_ID: "   " })).toThrow(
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

  describe("TELEGRAM_BOT_TOKEN", () => {
    it("is required", () => {
      const { TELEGRAM_BOT_TOKEN: _omitted, ...rest } = valid;
      expect(() => loadEnv(rest)).toThrow(/TELEGRAM_BOT_TOKEN/);
    });

    it("rejects a token without the numeric id prefix", () => {
      expect(() =>
        loadEnv({ ...valid, TELEGRAM_BOT_TOKEN: "abc:defghijklmn" }),
      ).toThrow(/TELEGRAM_BOT_TOKEN/);
    });

    it("rejects a token with illegal characters", () => {
      expect(() =>
        loadEnv({ ...valid, TELEGRAM_BOT_TOKEN: "12345:bad token here!" }),
      ).toThrow(/TELEGRAM_BOT_TOKEN/);
    });
  });

  describe("TELEGRAM_WEBHOOK_SECRET", () => {
    it("is required", () => {
      const { TELEGRAM_WEBHOOK_SECRET: _omitted, ...rest } = valid;
      expect(() => loadEnv(rest)).toThrow(/TELEGRAM_WEBHOOK_SECRET/);
    });

    it("rejects secrets shorter than 16 characters", () => {
      expect(() =>
        loadEnv({ ...valid, TELEGRAM_WEBHOOK_SECRET: "short_secret12" }),
      ).toThrow(/TELEGRAM_WEBHOOK_SECRET/);
    });

    it("rejects characters outside Telegram's secret charset", () => {
      expect(() =>
        loadEnv({ ...valid, TELEGRAM_WEBHOOK_SECRET: "x".repeat(16) + "!" }),
      ).toThrow(/TELEGRAM_WEBHOOK_SECRET/);
    });
  });

  describe("PUBLIC_BASE_URL", () => {
    it("is optional", () => {
      expect(loadEnv(valid).PUBLIC_BASE_URL).toBeUndefined();
    });

    it("accepts an https URL", () => {
      const env = loadEnv({
        ...valid,
        PUBLIC_BASE_URL: "https://roys-backend.onrender.com",
      });
      expect(env.PUBLIC_BASE_URL).toBe("https://roys-backend.onrender.com");
    });

    it("rejects a plain http URL (Telegram requires https)", () => {
      expect(() =>
        loadEnv({ ...valid, PUBLIC_BASE_URL: "http://example.com" }),
      ).toThrow(/PUBLIC_BASE_URL/);
    });
  });

  it("never includes the offending value in the error message", () => {
    try {
      loadEnv({ TELEGRAM_OWNER_ID: "secret-owner-value" });
      expect.unreachable("loadEnv should have thrown");
    } catch (error) {
      expect(String(error)).not.toContain("secret-owner-value");
    }
  });

  it("never echoes a rejected token back in the error message", () => {
    const badToken = "12345:THIS_IS_A_SECRET_VALUE_DO_NOT_ECHO";
    try {
      loadEnv({ ...valid, TELEGRAM_BOT_TOKEN: badToken });
      expect.unreachable("loadEnv should have thrown");
    } catch (error) {
      expect(String(error)).not.toContain(badToken);
    }
  });
});
