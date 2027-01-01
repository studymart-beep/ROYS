import { describe, expect, it } from "vitest";
import { parseUpdate } from "../src/telegram/update.js";

describe("parseUpdate", () => {
  it("parses a valid private text message", () => {
    const update = parseUpdate({
      update_id: 42,
      message: {
        message_id: 7,
        text: "/start",
        from: { id: 1, is_bot: false, first_name: "Royce" },
        chat: { id: 1, type: "private" },
      },
    });

    expect(update).toEqual({
      updateId: 42,
      message: {
        messageId: 7,
        text: "/start",
        from: { id: 1, isBot: false, firstName: "Royce" },
        chat: { id: 1, type: "private" },
      },
    });
  });

  it("keeps a username when present", () => {
    const update = parseUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        text: "hi",
        from: { id: 5, is_bot: false, username: "royce" },
        chat: { id: 5, type: "private" },
      },
    });

    expect(update?.message?.from?.username).toBe("royce");
  });

  it("returns null for non-objects", () => {
    expect(parseUpdate(null)).toBeNull();
    expect(parseUpdate("string")).toBeNull();
    expect(parseUpdate(123)).toBeNull();
    expect(parseUpdate([1, 2, 3])).toBeNull();
  });

  it("returns null when update_id is missing or not a number", () => {
    expect(parseUpdate({ message: {} })).toBeNull();
    expect(parseUpdate({ update_id: "42" })).toBeNull();
  });

  it("parses an update without a usable message", () => {
    const update = parseUpdate({ update_id: 9, edited_message: {} });

    expect(update).toEqual({ updateId: 9 });
    expect(update?.message).toBeUndefined();
  });

  it("drops a message without a chat", () => {
    const update = parseUpdate({
      update_id: 10,
      message: { message_id: 1, text: "hi" },
    });

    expect(update).toEqual({ updateId: 10 });
  });

  it("drops a message without a message_id", () => {
    const update = parseUpdate({
      update_id: 11,
      message: { text: "hi", chat: { id: 1, type: "private" } },
    });

    expect(update?.message).toBeUndefined();
  });

  it("keeps a message without a sender", () => {
    const update = parseUpdate({
      update_id: 12,
      message: { message_id: 2, chat: { id: 3, type: "private" } },
    });

    expect(update?.message?.from).toBeUndefined();
    expect(update?.message?.text).toBeUndefined();
  });

  it("ignores non-string text (photos, stickers, captions)", () => {
    const update = parseUpdate({
      update_id: 13,
      message: {
        message_id: 3,
        photo: [{ file_id: "abc" }],
        chat: { id: 4, type: "private" },
      },
    });

    expect(update?.message).toBeDefined();
    expect(update?.message?.text).toBeUndefined();
  });

  it("survives deeply wrong nested shapes", () => {
    const update = parseUpdate({
      update_id: 14,
      message: { message_id: "not-a-number", chat: "nope", from: [] },
    });

    expect(update).toEqual({ updateId: 14 });
  });
});
