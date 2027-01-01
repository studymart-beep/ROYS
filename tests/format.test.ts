import { describe, expect, it } from "vitest";
import {
  splitTelegramMessage,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "../src/telegram/format.js";

describe("splitTelegramMessage", () => {
  it("keeps a short message in one piece", () => {
    expect(splitTelegramMessage("Hello Royce")).toEqual(["Hello Royce"]);
  });

  it("keeps a message of exactly the limit in one piece", () => {
    const text = "x".repeat(TELEGRAM_MAX_MESSAGE_LENGTH);
    const pieces = splitTelegramMessage(text);

    expect(pieces).toHaveLength(1);
    expect(pieces[0]).toHaveLength(TELEGRAM_MAX_MESSAGE_LENGTH);
  });

  it("splits a message one character over the limit", () => {
    const text = `${"x".repeat(TELEGRAM_MAX_MESSAGE_LENGTH)}y`;
    const pieces = splitTelegramMessage(text);

    expect(pieces).toHaveLength(2);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    }
    expect(pieces.join("")).toBe(text);
  });

  it("prefers a paragraph break when splitting long prose", () => {
    const paragraph = "A".repeat(2000);
    const text = `${paragraph}\n\n${"B".repeat(2400)}`;

    const pieces = splitTelegramMessage(text, 2500);

    expect(pieces).toHaveLength(2);
    expect(pieces[0]).toBe(paragraph);
    expect(pieces[1]).toBe("B".repeat(2400));
  });

  it("prefers a line break when no paragraph break fits", () => {
    const line = "word ".repeat(100).trim(); // 499 chars
    const text = Array.from({ length: 10 }, () => line).join("\n");

    const pieces = splitTelegramMessage(text, 1000);

    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(1000);
    }
    expect(pieces.join("\n")).toBe(text);
  });

  it("falls back to a space when the only line break is too early", () => {
    const words = Array.from(
      { length: 400 },
      (_, index) => `word${index}`,
    ).join(" ");
    const text = `\n${words}`;

    const pieces = splitTelegramMessage(text, 1000);

    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces[0]).not.toContain("\n");
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(1000);
      expect(piece.trim().length).toBeGreaterThan(0);
    }
    expect(pieces.join(" ")).toBe(words);
  });

  it("hard-cuts when there is no break at all", () => {
    const text = "z".repeat(5000);

    const pieces = splitTelegramMessage(text, 1000);

    expect(pieces).toHaveLength(5);
    expect(pieces.every((piece) => piece.length === 1000)).toBe(true);
    expect(pieces.join("")).toBe(text);
  });

  it("falls back to a hard cut when the only break is at position 0", () => {
    const text = `\n${"y".repeat(50)}`;

    const pieces = splitTelegramMessage(text, 10);

    expect(pieces.every((piece) => piece.length <= 10)).toBe(true);
    expect(pieces.join("").trim()).toBe("y".repeat(50));
  });

  it("never emits empty or whitespace-only pieces", () => {
    const text = `${"a".repeat(5000)}\n\n\n\n${"b".repeat(5000)}`;

    const pieces = splitTelegramMessage(text, 1000);

    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.trim().length > 0)).toBe(true);
    expect(pieces.every((piece) => piece.length <= 1000)).toBe(true);
  });

  it("reproduces the original text up to whitespace at cut points", () => {
    const sentences = Array.from(
      { length: 400 },
      (_, index) => `Sentence number ${index} with some words.`,
    );
    const text = sentences.join(" ");

    const pieces = splitTelegramMessage(text, 4096);

    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.length <= 4096)).toBe(true);
    const normalise = (value: string) => value.replace(/\s+/g, " ").trim();
    expect(normalise(pieces.join(" "))).toBe(normalise(text));
  });

  it("handles a very small limit without looping forever", () => {
    const pieces = splitTelegramMessage("abcdef", 1);

    expect(pieces).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("rejects invalid limits", () => {
    expect(() => splitTelegramMessage("hello", 0)).toThrow(RangeError);
    expect(() => splitTelegramMessage("hello", -5)).toThrow(RangeError);
    expect(() => splitTelegramMessage("hello", 1.5)).toThrow(RangeError);
  });
});
