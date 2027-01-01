import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { createAppServer, MAX_WEBHOOK_BODY_BYTES } from "../src/server/app.js";
import { createLogger } from "../src/core/logger.js";
import {
  createWebhookHandler,
  TELEGRAM_WEBHOOK_PATH,
} from "../src/telegram/webhook.js";
import type { TelegramUpdate } from "../src/telegram/update.js";

const SECRET = "unit_test_webhook_secret_0123456789";
const SECRET_HEADER = "x-telegram-bot-api-secret-token";
const silentLogger = createLogger({ level: "error", write: () => {} });

const textUpdate = (text: string): Record<string, unknown> => ({
  update_id: 1001,
  message: {
    message_id: 5,
    text,
    from: { id: 123456789, is_bot: false, first_name: "Royce" },
    chat: { id: 123456789, type: "private" },
  },
});

describe("webhook handler (direct)", () => {
  it("accepts a valid update sent with the correct secret", async () => {
    const onUpdate = vi.fn(async (_update: unknown) => {});
    const handler = createWebhookHandler({
      expectedSecret: SECRET,
      onUpdate,
      logger: silentLogger,
    });

    const result = await handler(JSON.stringify(textUpdate("/start")), SECRET);

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ok: true });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const update = onUpdate.mock.calls[0]?.[0] as TelegramUpdate;
    expect(update.updateId).toBe(1001);
    expect(update.message?.text).toBe("/start");
  });

  it("rejects a wrong secret", async () => {
    const onUpdate = vi.fn(async (_update: unknown) => {});
    const handler = createWebhookHandler({
      expectedSecret: SECRET,
      onUpdate,
      logger: silentLogger,
    });

    const result = await handler(
      JSON.stringify(textUpdate("hi")),
      "wrong_secret_but_same_length_00000",
    );

    expect(result.status).toBe(401);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("rejects a missing secret", async () => {
    const handler = createWebhookHandler({
      expectedSecret: SECRET,
      onUpdate: async () => {},
      logger: silentLogger,
    });

    const result = await handler(JSON.stringify(textUpdate("hi")), undefined);

    expect(result.status).toBe(401);
  });

  it("rejects a secret of different length without throwing", async () => {
    const handler = createWebhookHandler({
      expectedSecret: SECRET,
      onUpdate: async () => {},
      logger: silentLogger,
    });

    expect((await handler("{}", "short")).status).toBe(401);
  });

  it("rejects a body that is not valid JSON", async () => {
    const handler = createWebhookHandler({
      expectedSecret: SECRET,
      onUpdate: async () => {},
      logger: silentLogger,
    });

    const result = await handler("not-json{{", SECRET);

    expect(result.status).toBe(400);
  });

  it("acknowledges valid JSON that is not a Telegram update", async () => {
    const onUpdate = vi.fn(async (_update: unknown) => {});
    const handler = createWebhookHandler({
      expectedSecret: SECRET,
      onUpdate,
      logger: silentLogger,
    });

    const result = await handler(JSON.stringify({ hello: "world" }), SECRET);

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ok: true, accepted: false });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("answers 500 when the consumer throws so Telegram retries", async () => {
    const handler = createWebhookHandler({
      expectedSecret: SECRET,
      onUpdate: async () => {
        throw new Error("boom");
      },
      logger: silentLogger,
    });

    const result = await handler(JSON.stringify(textUpdate("hi")), SECRET);

    expect(result.status).toBe(500);
    expect(result.body).toEqual({ ok: false, error: "processing failed" });
  });
});

describe("webhook endpoint (HTTP)", () => {
  let server: Server;
  let baseUrl: string;
  let onUpdate: Mock<(update: unknown) => Promise<void>>;

  async function startServer(
    consumer: (update: unknown) => Promise<void> = async () => {},
  ): Promise<void> {
    onUpdate = vi.fn(consumer);
    server = createAppServer({
      logger: silentLogger,
      webhook: createWebhookHandler({
        expectedSecret: SECRET,
        onUpdate,
        logger: silentLogger,
      }),
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  }

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  function post(body: string, headers: Record<string, string> = {}) {
    return fetch(`${baseUrl}${TELEGRAM_WEBHOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  }

  it("returns 200 for a correctly authenticated update", async () => {
    await startServer();

    const response = await post(JSON.stringify(textUpdate("/start")), {
      [SECRET_HEADER]: SECRET,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("returns 401 when the secret header is wrong", async () => {
    await startServer();

    const response = await post(JSON.stringify(textUpdate("hi")), {
      [SECRET_HEADER]: "not_the_secret_not_the_secret_1",
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: "unauthorised" });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("returns 401 when the secret header is absent", async () => {
    await startServer();

    const response = await post(JSON.stringify(textUpdate("hi")));

    expect(response.status).toBe(401);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("returns 400 for a malformed body", async () => {
    await startServer();

    const response = await post("{definitely not json", {
      [SECRET_HEADER]: SECRET,
    });

    expect(response.status).toBe(400);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("returns 413 for a payload over the size limit", async () => {
    await startServer();

    const oversized = JSON.stringify({
      ...textUpdate("big"),
      padding: "x".repeat(MAX_WEBHOOK_BODY_BYTES),
    });
    expect(oversized.length).toBeGreaterThan(MAX_WEBHOOK_BODY_BYTES);

    const response = await post(oversized, { [SECRET_HEADER]: SECRET });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      ok: false,
      error: "payload too large",
    });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("returns 500 when the consumer fails", async () => {
    await startServer(async () => {
      throw new Error("consumer exploded");
    });

    const response = await post(JSON.stringify(textUpdate("hi")), {
      [SECRET_HEADER]: SECRET,
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: "processing failed",
    });
  });

  it("returns 404 for GET requests to the webhook path", async () => {
    await startServer();

    const response = await fetch(`${baseUrl}${TELEGRAM_WEBHOOK_PATH}`);

    expect(response.status).toBe(404);
  });

  it("does not leak the secret or token in error responses", async () => {
    await startServer();

    const response = await post("not json", { [SECRET_HEADER]: SECRET });
    const text = JSON.stringify(await response.json());

    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("AAHdqTcvCH1vGWJxfSeOFsKhKsQj4j5k2");
  });
});
