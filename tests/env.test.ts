import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

/**
 * Structurally valid but obviously synthetic key shapes. These are never real
 * credentials: they only exist so tests can exercise the format rules in
 * src/config/env.ts without touching a live key.
 *
 * Google issues two shapes (https://ai.google.dev/gemini-api/docs/api-key):
 * standard "AIza..." keys and authorization "AQ...." keys.
 */
const STANDARD_KEY = "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4o5p6q"; // 39 chars
const AUTH_KEY = `AQ.${"SyntheticAuthKeyBody_0123456789abcdefghijklmnop"}`;

const SUPABASE_URL = "https://test-project.supabase.co";
const SUPABASE_SECRET_KEY = "sb_secret_SyntheticSecretKey_0123456789";

function syntheticJwt(payload: Record<string, unknown>): string {
  const encode = (value: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.c3ludGhldGlj`;
}

const LEGACY_SERVICE_ROLE_KEY = syntheticJwt({
  role: "service_role",
  iss: "supabase",
  ref: "test-project",
});
const LEGACY_ANON_KEY = syntheticJwt({
  role: "anon",
  iss: "supabase",
  ref: "test-project",
});

const valid = {
  TELEGRAM_OWNER_ID: "123456789",
  TELEGRAM_BOT_TOKEN: "123456789:AAHdqTcvCH1vGWJxfSeOFsKhKsQj4j5k2",
  TELEGRAM_WEBHOOK_SECRET: "test_webhook_secret_0123456789",
  GEMINI_API_KEY: STANDARD_KEY,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: SUPABASE_SECRET_KEY,
};

describe("loadEnv", () => {
  it("parses a minimal valid environment", () => {
    const env = loadEnv({ ...valid });

    expect(env.TELEGRAM_OWNER_ID).toBe("123456789");
    expect(env.TELEGRAM_BOT_TOKEN).toBe(valid.TELEGRAM_BOT_TOKEN);
    expect(env.TELEGRAM_WEBHOOK_SECRET).toBe(valid.TELEGRAM_WEBHOOK_SECRET);
    expect(env.GEMINI_API_KEY).toBe(valid.GEMINI_API_KEY);
    expect(env.SUPABASE_URL).toBe(SUPABASE_URL);
    expect(env.SUPABASE_SERVICE_ROLE_KEY).toBe(SUPABASE_SECRET_KEY);
    expect(env.PUBLIC_BASE_URL).toBeUndefined();
    expect(env.RENDER_EXTERNAL_URL).toBeUndefined();
    expect(env.NODE_ENV).toBe("development");
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.PORT).toBe(3000);
    expect(env.GEMINI_MODEL).toBeUndefined();
    expect(env.TAVILY_API_KEY).toBeUndefined();
    expect(env.CONVERSATION_MAX_MESSAGES).toBe(40);
  });

  it("accepts an optional TAVILY_API_KEY and rejects malformed values", () => {
    expect(
      loadEnv({ ...valid, TAVILY_API_KEY: "  tvly-synthetic_key_12345  " })
        .TAVILY_API_KEY,
    ).toBe("tvly-synthetic_key_12345");
    expect(() => loadEnv({ ...valid, TAVILY_API_KEY: "short" })).toThrow(
      /TAVILY_API_KEY/,
    );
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

    it("accepts a standard 'AIza...' key of the documented 39-char length", () => {
      expect(STANDARD_KEY).toHaveLength(39);
      const env = loadEnv({ ...valid, GEMINI_API_KEY: STANDARD_KEY });
      expect(env.GEMINI_API_KEY).toBe(STANDARD_KEY);
    });

    it("accepts a standard key at the top of the allowed length range", () => {
      const key = `${STANDARD_KEY}x`; // 40 chars
      expect(key).toHaveLength(40);
      expect(loadEnv({ ...valid, GEMINI_API_KEY: key }).GEMINI_API_KEY).toBe(
        key,
      );
    });

    it("accepts an authorization 'AQ....' key (default since 2026-05-28)", () => {
      expect(AUTH_KEY.startsWith("AQ.")).toBe(true);
      const env = loadEnv({ ...valid, GEMINI_API_KEY: AUTH_KEY });
      expect(env.GEMINI_API_KEY).toBe(AUTH_KEY);
    });

    it("accepts an authorization key whose body contains dots", () => {
      const key = `AQ.${"a".repeat(20)}.${"b".repeat(20)}`;
      expect(loadEnv({ ...valid, GEMINI_API_KEY: key }).GEMINI_API_KEY).toBe(
        key,
      );
    });

    it("trims a trailing newline from a pasted key", () => {
      expect(
        loadEnv({ ...valid, GEMINI_API_KEY: `${AUTH_KEY}\n` }).GEMINI_API_KEY,
      ).toBe(AUTH_KEY);
      expect(
        loadEnv({ ...valid, GEMINI_API_KEY: `  ${STANDARD_KEY}  ` })
          .GEMINI_API_KEY,
      ).toBe(STANDARD_KEY);
    });

    it("rejects a key that is too short", () => {
      expect(() =>
        loadEnv({ ...valid, GEMINI_API_KEY: "short_key_123456789" }),
      ).toThrow(/GEMINI_API_KEY/);
    });

    it("rejects an authorization key with too short a body", () => {
      expect(() => loadEnv({ ...valid, GEMINI_API_KEY: "AQ.abcdef" })).toThrow(
        /GEMINI_API_KEY/,
      );
    });

    it("rejects a bare 'AQ.' prefix", () => {
      expect(() => loadEnv({ ...valid, GEMINI_API_KEY: "AQ." })).toThrow(
        /GEMINI_API_KEY/,
      );
    });

    it("rejects an authorization key with the wrong prefix", () => {
      expect(() =>
        loadEnv({ ...valid, GEMINI_API_KEY: `AZ.${"a".repeat(40)}` }),
      ).toThrow(/GEMINI_API_KEY/);
      expect(() =>
        loadEnv({ ...valid, GEMINI_API_KEY: `AQ_${"a".repeat(40)}` }),
      ).toThrow(/GEMINI_API_KEY/);
      expect(() =>
        loadEnv({ ...valid, GEMINI_API_KEY: `aq.${"a".repeat(40)}` }),
      ).toThrow(/GEMINI_API_KEY/);
    });

    it("rejects a standard key that is too short after the AIza prefix", () => {
      const key = `AIza${"A".repeat(32)}`; // 36 chars, body below minimum
      expect(key).toHaveLength(36);
      expect(() => loadEnv({ ...valid, GEMINI_API_KEY: key })).toThrow(
        /GEMINI_API_KEY/,
      );
    });

    it("rejects a standard key that is too long after the AIza prefix", () => {
      const key = `AIza${"A".repeat(41)}`; // 45 chars
      expect(() => loadEnv({ ...valid, GEMINI_API_KEY: key })).toThrow(
        /GEMINI_API_KEY/,
      );
    });

    it("rejects a standard key with a corrupted prefix", () => {
      expect(() =>
        loadEnv({ ...valid, GEMINI_API_KEY: `AIzb${"A".repeat(35)}` }),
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

    it("never echoes a rejected key back in the error message", () => {
      const badKey = "AQ.TO_BE_ECHOED_SECRET_VALUE";
      try {
        loadEnv({ ...valid, GEMINI_API_KEY: badKey });
        expect.unreachable("loadEnv should have thrown");
      } catch (error) {
        expect(String(error)).not.toContain(badKey);
        expect(String(error)).not.toContain("TO_BE_ECHOED_SECRET_VALUE");
      }
    });
  });

  describe("GEMINI_MODEL", () => {
    it("is optional and has no hardcoded default model", () => {
      expect(loadEnv(valid).GEMINI_MODEL).toBeUndefined();
    });

    it("accepts a preferred model hint", () => {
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

  describe("SUPABASE_URL", () => {
    it("is required", () => {
      const { SUPABASE_URL: _omitted, ...rest } = valid;
      expect(() => loadEnv(rest)).toThrow(/SUPABASE_URL/);
    });

    it("trims whitespace and a trailing slash", () => {
      expect(
        loadEnv({ ...valid, SUPABASE_URL: `  ${SUPABASE_URL}/  ` })
          .SUPABASE_URL,
      ).toBe(SUPABASE_URL);
      expect(
        loadEnv({ ...valid, SUPABASE_URL: `${SUPABASE_URL}/` }).SUPABASE_URL,
      ).toBe(SUPABASE_URL);
    });

    it("rejects non-https URLs", () => {
      expect(() =>
        loadEnv({ ...valid, SUPABASE_URL: "http://test-project.supabase.co" }),
      ).toThrow(/SUPABASE_URL/);
    });

    it("rejects URLs with a path, query, hash or credentials", () => {
      expect(() =>
        loadEnv({
          ...valid,
          SUPABASE_URL: "https://test-project.supabase.co/rest/v1",
        }),
      ).toThrow(/SUPABASE_URL/);
      expect(() =>
        loadEnv({
          ...valid,
          SUPABASE_URL: "https://test-project.supabase.co/?apikey=x",
        }),
      ).toThrow(/SUPABASE_URL/);
      expect(() =>
        loadEnv({
          ...valid,
          SUPABASE_URL: "https://test-project.supabase.co/#fragment",
        }),
      ).toThrow(/SUPABASE_URL/);
      expect(() =>
        loadEnv({
          ...valid,
          SUPABASE_URL: "https://user:pass@test-project.supabase.co",
        }),
      ).toThrow(/SUPABASE_URL/);
    });

    it("rejects a malformed URL", () => {
      expect(() => loadEnv({ ...valid, SUPABASE_URL: "not a url" })).toThrow(
        /SUPABASE_URL/,
      );
    });
  });

  describe("SUPABASE_SERVICE_ROLE_KEY", () => {
    it("is required", () => {
      const { SUPABASE_SERVICE_ROLE_KEY: _omitted, ...rest } = valid;
      expect(() => loadEnv(rest)).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    });

    it("accepts an sb_secret_ key with at least 16 suffix characters", () => {
      const minimumKey = `sb_secret_${"a".repeat(16)}`;
      expect(
        loadEnv({ ...valid, SUPABASE_SERVICE_ROLE_KEY: minimumKey })
          .SUPABASE_SERVICE_ROLE_KEY,
      ).toBe(minimumKey);
    });

    it("trims a pasted trailing newline", () => {
      expect(
        loadEnv({
          ...valid,
          SUPABASE_SERVICE_ROLE_KEY: `${SUPABASE_SECRET_KEY}\n`,
        }).SUPABASE_SERVICE_ROLE_KEY,
      ).toBe(SUPABASE_SECRET_KEY);
    });

    it("rejects a short or malformed sb_secret_ key", () => {
      expect(() =>
        loadEnv({ ...valid, SUPABASE_SERVICE_ROLE_KEY: "sb_secret_short" }),
      ).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
      expect(() =>
        loadEnv({
          ...valid,
          SUPABASE_SERVICE_ROLE_KEY: `sb_secret_${"a".repeat(10)}!`,
        }),
      ).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    });

    it("rejects a public publishable key", () => {
      expect(() =>
        loadEnv({
          ...valid,
          SUPABASE_SERVICE_ROLE_KEY: `sb_publishable_${"a".repeat(24)}`,
        }),
      ).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    });

    it("accepts a legacy service_role JWT", () => {
      expect(
        loadEnv({
          ...valid,
          SUPABASE_SERVICE_ROLE_KEY: LEGACY_SERVICE_ROLE_KEY,
        }).SUPABASE_SERVICE_ROLE_KEY,
      ).toBe(LEGACY_SERVICE_ROLE_KEY);
    });

    it("rejects a legacy anon JWT", () => {
      expect(() =>
        loadEnv({ ...valid, SUPABASE_SERVICE_ROLE_KEY: LEGACY_ANON_KEY }),
      ).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    });

    it("rejects malformed JWT-like values", () => {
      expect(() =>
        loadEnv({ ...valid, SUPABASE_SERVICE_ROLE_KEY: "eyJnot-a-jwt" }),
      ).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
      expect(() =>
        loadEnv({
          ...valid,
          SUPABASE_SERVICE_ROLE_KEY: "eyJhbGciOiJIUzI1NiJ9.!!!.sig",
        }),
      ).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
      expect(() =>
        loadEnv({
          ...valid,
          SUPABASE_SERVICE_ROLE_KEY: syntheticJwt({ role: "authenticated" }),
        }),
      ).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    });

    it("rejects arbitrary strings", () => {
      expect(() =>
        loadEnv({ ...valid, SUPABASE_SERVICE_ROLE_KEY: "just-some-key" }),
      ).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    });

    it("never echoes a rejected key in the error message", () => {
      const badKey = `sb_publishable_THIS_MUST_NOT_BE_ECHOED_${"x".repeat(16)}`;
      try {
        loadEnv({ ...valid, SUPABASE_SERVICE_ROLE_KEY: badKey });
        expect.unreachable("loadEnv should have thrown");
      } catch (error) {
        expect(String(error)).not.toContain(badKey);
        expect(String(error)).not.toContain("THIS_MUST_NOT_BE_ECHOED");
      }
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
