import { describe, expect, it } from "vitest";
import {
  isAuthorisedOwner,
  normaliseTelegramUserId,
} from "../src/core/owner.js";

const env = { TELEGRAM_OWNER_ID: "123456789" };

describe("isAuthorisedOwner", () => {
  it("accepts the configured owner id as a string", () => {
    expect(isAuthorisedOwner(env, "123456789")).toBe(true);
  });

  it("accepts the configured owner id as a number", () => {
    expect(isAuthorisedOwner(env, 123456789)).toBe(true);
  });

  it("accepts an id with surrounding whitespace", () => {
    expect(isAuthorisedOwner(env, " 123456789 ")).toBe(true);
  });

  it("rejects any other id", () => {
    expect(isAuthorisedOwner(env, "987654321")).toBe(false);
    expect(isAuthorisedOwner(env, 1)).toBe(false);
  });

  it("rejects non-numeric input", () => {
    expect(isAuthorisedOwner(env, "")).toBe(false);
    expect(isAuthorisedOwner(env, "abc")).toBe(false);
    expect(isAuthorisedOwner(env, "12.5")).toBe(false);
    expect(isAuthorisedOwner(env, "-123456789")).toBe(false);
    expect(isAuthorisedOwner(env, "12 34")).toBe(false);
  });

  it("keeps large ids exact when passed as strings", () => {
    const large = { TELEGRAM_OWNER_ID: "1000000000000000001" };
    expect(isAuthorisedOwner(large, "1000000000000000001")).toBe(true);
    expect(isAuthorisedOwner(large, "1000000000000000002")).toBe(false);
  });

  it("rejects a large id passed as a JS number (precision loss)", () => {
    const large = { TELEGRAM_OWNER_ID: "1000000000000000001" };
    // Number("1000000000000000001") rounds to ...000 at runtime.
    expect(isAuthorisedOwner(large, Number("1000000000000000001"))).toBe(false);
  });
});

describe("normaliseTelegramUserId", () => {
  it("stringifies and trims", () => {
    expect(normaliseTelegramUserId(42)).toBe("42");
    expect(normaliseTelegramUserId(" 42 ")).toBe("42");
  });
});
