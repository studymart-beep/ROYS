import { describe, expect, it } from "vitest";
import { createInMemoryConversationStore } from "../src/ai/conversation.js";
import type { AiMessage } from "../src/ai/types.js";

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

    expect(await store.getHistory(123)).toEqual([]);
  });

  it("appends and returns messages in order", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    await store.append(1, [text("user", "first"), text("model", "second")]);
    await store.append(1, [text("user", "third")]);

    expect(await store.getHistory(1)).toEqual([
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

    await store.append(1, [text("user", "question"), mixed]);

    expect(await store.getHistory(1)).toEqual([
      text("user", "question"),
      mixed,
    ]);
  });

  it("ignores appends that contain no text messages", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    await store.append(1, [toolTurn]);

    expect(await store.getHistory(1)).toEqual([]);
  });

  it("drops the oldest messages beyond maxMessages", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 4 });

    await store.append(1, [
      text("user", "m1"),
      text("model", "m2"),
      text("user", "m3"),
      text("model", "m4"),
      text("user", "m5"),
    ]);

    expect(await store.getHistory(1)).toEqual([
      text("model", "m2"),
      text("user", "m3"),
      text("model", "m4"),
      text("user", "m5"),
    ]);
  });

  it("clears only the requested chat", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    await store.append(1, [text("user", "one")]);
    await store.append(2, [text("user", "two")]);

    await store.clear(1);

    expect(await store.getHistory(1)).toEqual([]);
    expect(await store.getHistory(2)).toEqual([text("user", "two")]);
  });

  it("returns a copy so callers cannot mutate stored history", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });
    await store.append(1, [text("user", "original")]);

    const history = await store.getHistory(1);
    history.push(text("user", "injected"));

    expect(await store.getHistory(1)).toEqual([text("user", "original")]);
  });

  it("keeps separate histories per chat", async () => {
    const store = createInMemoryConversationStore({ maxMessages: 10 });

    await store.append(1, [text("user", "chat one")]);
    await store.append(2, [text("user", "chat two")]);

    expect(await store.getHistory(1)).toEqual([text("user", "chat one")]);
    expect(await store.getHistory(2)).toEqual([text("user", "chat two")]);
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
