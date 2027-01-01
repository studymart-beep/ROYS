import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

const valid = {
  TELEGRAM_OWNER_ID: "123456789",
  TELEGRAM_BOT_TOKEN: "123456789:AAHdqTcvCH1vGWJxfSeOFsKhKsQj4j5k2",
  TELEGRAM_WEBHOOK_SECRET: "test_webhook_secret_0123456789",
  GEMINI_API_KEY: "test_gemini_api_key_0123456789abcdef",
};

describe("loadEnv", () => {
  it("parses a minimal valid environment", () => {
    const env = loadEnv({ ...valid });

    expect(env.TELEGRAM_OWNER_ID).toBe("123456789");
    expect(env.TELEGRAM_BOT_TOKEN).toBe(valid.TELEGRAM_BOT_TOKEN);
    expect(env.TELEGRAM_WEBHOOK_SECRET).toBe(valid.TELEGRAM_WEBHOOK_SECRET);
    expect(env.GEMINI_API_KEY).toBe(valid.GEMINI_API_KEY);
    expect(env.PUBLIC_BASE_URL).toBeUndefined();
    expect(env.NODE_ENV).toBe("development");
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.PORT).toBe(3000);
    expect(env.GEMINI_MODEL).toBe("gemini-helium");
    expect(env.CONVERSATION_MAX_MESSAGES).toBe(40);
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

  describe("GEMINI_API_KEY", () => {
    it("is required", () => {
      const { GEMINI_API_KEY: _omitted, ...rest } = valid;
      expect(() => loadEnv(rest)).toThrow(/GEMINI_API_KEY/);
    });

    it("rejects a key that is too short", () => {
      expect(() =>
        loadEnv({ ...valid, GEMINI_API_KEY: "short_key_123456789" }),
      ).toThrow(/GEMINI_API_KEY/);
    });

    it("rejects a key with illegal characters", () => {
      expect(() =>
        loadEnv({
          ...valid,
          GEMINI_API_KEY: "AIzaSy-invalid key with spaces!",
        }),
      ).toThrow(/GEMINI_API_KEY/);
    });

    it("accepts a realistic Google API key shape", () => {
      const env = loadEnv({
        ...valid,
        GEMINI_API_KEY: "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4o5p6q",
      });
      expect(env.GEMINI_API_KEY.startsWith("AIza")).toBe(true);
    });
  });

  describe("GEMINI_MODEL", () => {
    it("defaults to gemini-helium", () => {
      expect(loadEnv(valid).GEMINI_MODEL).toBe("gemini-helium");
    });

    it("accepts a custom model id", () => {
      expect(
        loadEnv({ ...valid, GEMINI_MODEL: "gemini-3.8-flash" }).GEMINI_MODEL,
      ).toBe("gemini-3.8-flash");
    });

    it("rejects a model id with spaces or uppercase", () => {
      expect(() =>
        loadEnv({ ...valid, GEMINI_MODEL: "Gemini Helium" }),
      ).toThrow(/GEMINI_MODEL/);
      expect(() =>
        loadEnv({ ...valid, GEMINI_MODEL: "models/gemini-helium" }),
      ).toThrow(/GEMINI_MODEL/);
    });
  });

  describe("CONVERSATION_MAX_MESSAGES", () => {
    it("defaults to 40", () => {
      expect(loadEnv(valid).CONVERSATION_MAX_MESSAGES).toBe(40);
    });

    it("coerces a string value", () => {
      expect(
        loadEnv({ ...valid, CONVERSATION_MAX_MESSAGES: "12" })
          .CONVERSATION_MAX_MESSAGES,
      ).toBe(12);
    });

    it("rejects values outside the allowed range", () => {
      expect(() =>
        loadEnv({ ...valid, CONVERSATION_MAX_MESSAGES: "1" }),
      ).toThrow(/CONVERSATION_MAX_MESSAGES/);
      expect(() =>
        loadEnv({ ...valid, CONVERSATION_MAX_MESSAGES: "5000" }),
      ).toThrow(/CONVERSATION_MAX_MESSAGES/);
      expect(() =>
        loadEnv({ ...valid, CONVERSATION_MAX_MESSAGES: "lots" }),
      ).toThrow(/CONVERSATION_MAX_MESSAGES/);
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
