import { describe, expect, it } from "vitest";
import {
  createInMemoryConversationStore,
  type ConversationContext,
} from "../src/ai/conversation.js";
import type { AiMessage } from "../src/ai/types.js";

const OWNER_ID = "123456789";

function context(chatId: number, ownerId = OWNER_ID): ConversationContext {
  return { ownerId, chatId };
}

function text(role: "user" | "model", content: string): AiMessage {
  return { role, parts: [{ type: "text", text: content }] };
}

const toolTurn: AiMessage = {
  role: "model",
  parts: [{ type: "toolCall", name: "echo", args: { q: "x" } }],
};

describe("in-memory conversation store", () => {
  it("returns an empty history for an unknown chat", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    expect(await store.getHistory(context(123))).toEqual([]);
  });

  it("appends and returns messages in order", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    await store.append(context(1), [
      text("user", "first"),
      text("model", "second"),
    ]);
    await store.append(context(1), [text("user", "third")]);

    expect(await store.getHistory(context(1))).toEqual([
      text("user", "first"),
      text("model", "second"),
      text("user", "third"),
    ]);
  });

  it("stores a message that mixes text with tool parts", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });
    const mixed: AiMessage = {
      role: "model",
      parts: [
        { type: "text", text: "let me check" },
        { type: "toolCall", name: "echo", args: { q: "x" } },
      ],
    };

    await store.append(context(1), [text("user", "question"), mixed]);

    expect(await store.getHistory(context(1))).toEqual([
      text("user", "question"),
      mixed,
    ]);
  });

  it("ignores appends that contain no text messages", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    await store.append(context(1), [toolTurn]);

    expect(await store.getHistory(context(1))).toEqual([]);
  });

  it("drops the oldest messages beyond maxMessages", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 4 });

    await store.append(context(1), [
      text("user", "m1"),
      text("model", "m2"),
      text("user", "m3"),
      text("model", "m4"),
      text("user", "m5"),
    ]);

    expect(await store.getHistory(context(1))).toEqual([
      text("model", "m2"),
      text("user", "m3"),
      text("model", "m4"),
      text("user", "m5"),
    ]);
  });

  it("clears only the requested chat", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    await store.append(context(1), [text("user", "one")]);
    await store.append(context(2), [text("user", "two")]);

    await store.clear(context(1));

    expect(await store.getHistory(context(1))).toEqual([]);
    expect(await store.getHistory(context(2))).toEqual([text("user", "two")]);
  });

  it("returns a copy so callers cannot mutate stored history", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });
    await store.append(context(1), [text("user", "original")]);

    const history = await store.getHistory(context(1));
    history.push(text("user", "injected"));

    expect(await store.getHistory(context(1))).toEqual([
      text("user", "original"),
    ]);
  });

  it("keeps separate histories per chat", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    await store.append(context(1), [text("user", "chat one")]);
    await store.append(context(2), [text("user", "chat two")]);

    expect(await store.getHistory(context(1))).toEqual([
      text("user", "chat one"),
    ]);
    expect(await store.getHistory(context(2))).toEqual([
      text("user", "chat two"),
    ]);
  });

  it("isolates histories by owner even for the same chat id", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    await store.append(context(1, "owner-a"), [text("user", "a")]);
    await store.append(context(1, "owner-b"), [text("user", "b")]);

    expect(await store.getHistory(context(1, "owner-a"))).toEqual([
      text("user", "a"),
    ]);
    expect(await store.getHistory(context(1, "owner-b"))).toEqual([
      text("user", "b"),
    ]);

    await store.clear(context(1, "owner-a"));
    expect(await store.getHistory(context(1, "owner-a"))).toEqual([]);
    expect(await store.getHistory(context(1, "owner-b"))).toEqual([
      text("user", "b"),
    ]);
  });

  it("ignores duplicate appends for the same Telegram update", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    await store.append(
      context(1),
      [text("user", "hi"), text("model", "hello")],
      { updateId: 55, messageId: 10 },
    );
    await store.append(
      context(1),
      [text("user", "hi"), text("model", "different answer")],
      { updateId: 55, messageId: 10 },
    );

    expect(await store.getHistory(context(1))).toEqual([
      text("user", "hi"),
      text("model", "hello"),
    ]);
    expect(await store.findReplyForUpdate?.(context(1), 55)).toBe("hello");
  });

  it("finds a stored reply only for the matching owner, chat and update", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });
    await store.append(
      context(1),
      [text("user", "question"), text("model", "answer")],
      { updateId: 9 },
    );

    expect(await store.findReplyForUpdate?.(context(1), 9)).toBe("answer");
    expect(await store.findReplyForUpdate?.(context(1), 10)).toBeNull();
    expect(await store.findReplyForUpdate?.(context(2), 9)).toBeNull();
    expect(
      await store.findReplyForUpdate?.(context(1, "other-owner"), 9),
    ).toBeNull();
  });

  it("rejects an invalid maxMessages", () => {
    expect(() => createInMemoryConversationStore({ maxMessages: 1 })).toThrow(
      /maxMessages/,
    );
    expect(() => createInMemoryConversationStore({ maxMessages: 2.5 })).toThrow(
      /maxMessages/,
    );
  });
});
