import { describe, expect, it, vi } from "vitest";
import type {
  ConversationContext,
  ConversationStore,
} from "../src/ai/conversation.js";
import type { AiMessage } from "../src/ai/types.js";
import { createSupabaseDatabase } from "../src/db/client.js";
import { createSupabaseConversationStore } from "../src/db/conversation-store.js";
import { DatabaseError } from "../src/db/errors.js";
import {
  createFakeSupabase,
  type FakeSupabase,
} from "./helpers/fake-supabase.js";

const OWNER_ID = "9000000001";
const OTHER_OWNER_ID = "999999999";
const CHAT_ID = 9000000001;

const fastRetry = {
  sleep: async () => {},
  random: () => 0,
  baseDelayMs: 1,
  maxDelayMs: 2,
};

function context(ownerId = OWNER_ID, chatId = CHAT_ID): ConversationContext {
  return { ownerId, chatId };
}

function text(role: "user" | "model", content: string): AiMessage {
  return { role, parts: [{ type: "text", text: content }] };
}

function createStore(fake: FakeSupabase, maxMessages = 40): ConversationStore {
  return createSupabaseConversationStore({
    db: fake.db,
    maxMessages,
    retry: fastRetry,
  });
}

describe("Supabase conversation store", () => {
  it("persists user and model turns with source metadata", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake);

    await store.append(
      context(),
      [text("user", "hello"), text("model", "hi there")],
      { updateId: 10, messageId: 20 },
    );

    expect(await store.getHistory(context())).toEqual([
      text("user", "hello"),
      text("model", "hi there"),
    ]);

    expect(fake.state.conversations).toHaveLength(1);
    const conversation = fake.state.conversations[0]!;
    expect(conversation.owner_id).toBe(OWNER_ID);
    expect(conversation.channel).toBe("telegram");
    expect(conversation.external_chat_id).toBe(String(CHAT_ID));

    expect(fake.state.conversationMessages).toHaveLength(2);
    const [userMessage, modelMessage] = fake.state.conversationMessages;
    expect(userMessage).toMatchObject({
      conversation_id: conversation.id,
      owner_id: OWNER_ID,
      role: "user",
      content: "hello",
      telegram_update_id: 10,
      telegram_message_id: 20,
    });
    expect(modelMessage).toMatchObject({
      conversation_id: conversation.id,
      owner_id: OWNER_ID,
      role: "model",
      content: "hi there",
      telegram_update_id: 10,
      telegram_message_id: null,
    });
    expect(userMessage!.sequence).toBeLessThan(modelMessage!.sequence);
  });

  it("reuses the single conversation row across multiple turns", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake);

    await store.append(context(), [text("user", "one")], { updateId: 1 });
    await store.append(context(), [text("user", "two")], { updateId: 2 });
    await store.append(context(), [text("model", "three")], { updateId: 2 });

    expect(fake.state.conversations).toHaveLength(1);
    expect(await store.getHistory(context())).toEqual([
      text("user", "one"),
      text("user", "two"),
      text("model", "three"),
    ]);
  });

  it("returns only the most recent maxMessages in chronological order", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake, 4);

    await store.append(context(), [text("user", "m1"), text("model", "m2")], {
      updateId: 1,
    });
    await store.append(context(), [text("user", "m3"), text("model", "m4")], {
      updateId: 2,
    });
    await store.append(context(), [text("user", "m5"), text("model", "m6")], {
      updateId: 3,
    });

    expect(await store.getHistory(context())).toEqual([
      text("user", "m3"),
      text("model", "m4"),
      text("user", "m5"),
      text("model", "m6"),
    ]);
    // The database retains full history; only the Gemini window is bounded.
    expect(fake.state.conversationMessages).toHaveLength(6);
  });

  it("ignores duplicate messages for the same Telegram update and reuses the reply", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake);

    await store.append(
      context(),
      [text("user", "question"), text("model", "original answer")],
      { updateId: 55, messageId: 7 },
    );
    await store.append(
      context(),
      [text("user", "question"), text("model", "duplicate answer")],
      { updateId: 55, messageId: 7 },
    );

    expect(fake.state.conversationMessages).toHaveLength(2);
    expect(await store.getHistory(context())).toEqual([
      text("user", "question"),
      text("model", "original answer"),
    ]);
    expect(await store.findReplyForUpdate?.(context(), 55)).toBe(
      "original answer",
    );
    expect(await store.findReplyForUpdate?.(context(), 56)).toBeNull();
  });

  it("persists across a simulated process restart", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake);
    await store.append(
      context(),
      [text("user", "remember this chat"), text("model", "noted")],
      { updateId: 77, messageId: 3 },
    );

    // New client and store over the same database state = process restart.
    const restartedDb = createSupabaseDatabase({
      url: "https://fake-project.supabase.co",
      serviceRoleKey: "sb_secret_synthetic_restart_key",
      fetchImpl: fake.fetch,
    });
    const restartedStore = createSupabaseConversationStore({
      db: restartedDb,
      maxMessages: 40,
      retry: fastRetry,
    });

    expect(await restartedStore.getHistory(context())).toEqual([
      text("user", "remember this chat"),
      text("model", "noted"),
    ]);
    expect(await restartedStore.findReplyForUpdate?.(context(), 77)).toBe(
      "noted",
    );
  });

  it("clears messages only for the requested owner and keeps the conversation row", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake);

    await store.append(context(OWNER_ID, 100), [
      text("user", "owner-a chat-100"),
      text("model", "reply-a"),
    ]);
    await store.append(context(OTHER_OWNER_ID, 100), [
      text("user", "owner-b chat-100"),
    ]);
    await store.append(context(OWNER_ID, 200), [
      text("user", "owner-a chat-200"),
    ]);
    expect(fake.state.conversations).toHaveLength(3);

    await store.clear(context(OWNER_ID, 100));

    expect(await store.getHistory(context(OWNER_ID, 100))).toEqual([]);
    expect(await store.getHistory(context(OTHER_OWNER_ID, 100))).toEqual([
      text("user", "owner-b chat-100"),
    ]);
    expect(await store.getHistory(context(OWNER_ID, 200))).toEqual([
      text("user", "owner-a chat-200"),
    ]);
    expect(fake.state.conversations).toHaveLength(3);
    expect(fake.state.conversationMessages).toHaveLength(2);
  });

  it("isolates owners that share the same chat id", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake);

    await store.append(
      context(OWNER_ID, 555),
      [text("user", "owner a"), text("model", "reply a")],
      { updateId: 9 },
    );
    await store.append(
      context(OTHER_OWNER_ID, 555),
      [text("user", "owner b"), text("model", "reply b")],
      { updateId: 9 },
    );

    expect(fake.state.conversations).toHaveLength(2);
    expect(await store.getHistory(context(OWNER_ID, 555))).toEqual([
      text("user", "owner a"),
      text("model", "reply a"),
    ]);
    expect(await store.getHistory(context(OTHER_OWNER_ID, 555))).toEqual([
      text("user", "owner b"),
      text("model", "reply b"),
    ]);
    expect(await store.findReplyForUpdate?.(context(OWNER_ID, 555), 9)).toBe(
      "reply a",
    );
    expect(
      await store.findReplyForUpdate?.(context(OTHER_OWNER_ID, 555), 9),
    ).toBe("reply b");
  });

  it("returns empty results for an unknown chat without writing anything", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake);

    expect(await store.getHistory(context())).toEqual([]);
    expect(await store.findReplyForUpdate?.(context(), 1)).toBeNull();
    await store.clear(context());

    expect(fake.state.conversations).toEqual([]);
    expect(fake.state.conversationMessages).toEqual([]);
  });

  it("ignores appends that contain no text messages", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake);

    await store.append(context(), [
      { role: "model", parts: [{ type: "toolCall", name: "echo", args: {} }] },
    ]);

    expect(fake.state.conversations).toEqual([]);
    expect(fake.requests).toEqual([]);
  });

  it("retries transient database failures and succeeds", async () => {
    const fake = createFakeSupabase();
    fake.failNext({ times: 2, status: 503, table: "conversation_messages" });
    const sleep = vi.fn(async (_ms: number) => {});
    const store = createSupabaseConversationStore({
      db: fake.db,
      maxMessages: 40,
      retry: { ...fastRetry, sleep },
    });

    await store.append(
      context(),
      [text("user", "hello"), text("model", "hi")],
      { updateId: 1 },
    );

    const messageRequests = fake.requests.filter(
      (request) => request.table === "conversation_messages",
    );
    // Two injected failures + one success, with no hidden SDK retries.
    expect(messageRequests).toHaveLength(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(await store.getHistory(context())).toEqual([
      text("user", "hello"),
      text("model", "hi"),
    ]);
  });

  it("surfaces persistent failures as sanitised DatabaseErrors", async () => {
    const fake = createFakeSupabase();
    fake.failNext({
      times: Infinity,
      status: 503,
      table: "conversation_messages",
    });
    const store = createStore(fake);

    const error = await store
      .append(
        context(),
        [text("user", "SENSITIVE CLIENT MESSAGE"), text("model", "reply")],
        { updateId: 1 },
      )
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseError);
    const dbError = error as DatabaseError;
    expect(dbError.code).toBe("unavailable");
    expect(dbError.operation).toBe("appendMessages");
    expect(dbError.attempts).toBe(3);
    expect(dbError.status).toBe(503);
    expect(dbError.message).not.toContain("SENSITIVE");
    expect(fake.state.conversationMessages).toEqual([]);
  });

  it("does not retry permanent credential/schema errors", async () => {
    const fake = createFakeSupabase();
    fake.failNext({
      times: Infinity,
      table: "conversation_messages",
      status: 401,
      errorBody: {
        code: "42501",
        message: "permission denied for table conversation_messages",
      },
    });
    const sleep = vi.fn(async (_ms: number) => {});
    const store = createSupabaseConversationStore({
      db: fake.db,
      maxMessages: 40,
      retry: { ...fastRetry, sleep },
    });

    const error = await store
      .append(context(), [text("user", "hello")], { updateId: 1 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseError);
    const dbError = error as DatabaseError;
    expect(dbError.code).toBe("unauthorised");
    expect(dbError.attempts).toBe(1);
    expect(dbError.message).not.toContain("permission denied");
    expect(sleep).not.toHaveBeenCalled();
    const messageRequests = fake.requests.filter(
      (request) => request.table === "conversation_messages",
    );
    expect(messageRequests).toHaveLength(1);
  });

  it("retries network failures and reports connection errors", async () => {
    const fake = createFakeSupabase();
    fake.failNext({
      times: Infinity,
      table: "conversations",
      throwError: new TypeError("fetch failed"),
    });
    const store = createStore(fake);

    const error = await store.getHistory(context()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseError);
    const dbError = error as DatabaseError;
    expect(dbError.code).toBe("connection");
    expect(dbError.operation).toBe("getHistory");
    expect(dbError.attempts).toBe(3);
    expect(dbError.message).not.toContain("fetch failed");
    expect(fake.requests).toHaveLength(3);
  });

  it("classifies aborted requests as timeout errors and retries them", async () => {
    const fake = createFakeSupabase();
    const abort = Object.assign(new Error("This operation was aborted"), {
      name: "AbortError",
    });
    fake.failNext({
      times: Infinity,
      table: "conversations",
      throwError: abort,
    });
    const store = createStore(fake);

    const error = await store.getHistory(context()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseError);
    const dbError = error as DatabaseError;
    expect(dbError.code).toBe("timeout");
    expect(dbError.attempts).toBe(3);
    expect(fake.requests).toHaveLength(3);
  });

  it("treats malformed database responses as schema errors without retrying", async () => {
    const fake = createFakeSupabase();
    fake.failNext({
      times: 1,
      table: "conversations",
      status: 200,
      successBody: { unexpected: true },
    });
    const store = createStore(fake);

    const error = await store.getHistory(context()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseError);
    const dbError = error as DatabaseError;
    expect(dbError.code).toBe("schema");
    expect(dbError.attempts).toBe(1);
    expect(fake.requests).toHaveLength(1);
  });

  it("rejects invalid context or metadata before touching the database", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake);

    await expect(
      store.getHistory({ ownerId: "   ", chatId: 1 }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      store.getHistory({ ownerId: OWNER_ID, chatId: Number.NaN }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      store.append(context(), [text("user", "hi")], { updateId: -1 }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(fake.requests).toEqual([]);
  });

  it("rejects an invalid maxMessages", () => {
    const fake = createFakeSupabase();
    expect(() =>
      createSupabaseConversationStore({ db: fake.db, maxMessages: 1 }),
    ).toThrow(/maxMessages/);
  });
});
