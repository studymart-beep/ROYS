import { describe, expect, it, vi } from "vitest";
import { createTelegramApi, TelegramApiError } from "../src/telegram/api.js";

const TOKEN = "123456789:AAHdqTcvCH1vGWJxfSeOFsKhKsQj4j5k2";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function captureFetch(
  impl: (url: string, init?: RequestInit) => Promise<Response>,
) {
  const spy = vi.fn(impl);
  return { fetchImpl: spy as unknown as typeof fetch, spy };
}

describe("telegram api", () => {
  it("posts sendMessage to the bot endpoint with the expected payload", async () => {
    const { fetchImpl, spy } = captureFetch(async () =>
      jsonResponse({ ok: true }),
    );
    const api = createTelegramApi({ token: TOKEN, fetchImpl });

    await api.sendMessage({ chatId: 42, text: "hello" });

    expect(spy).toHaveBeenCalledTimes(1);
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      chat_id: 42,
      text: "hello",
    });
  });

  it("throws TelegramApiError when Telegram replies ok:false", async () => {
    const { fetchImpl } = captureFetch(async () =>
      jsonResponse({
        ok: false,
        error_code: 400,
        description: "Bad Request: chat not found",
      }),
    );
    const api = createTelegramApi({ token: TOKEN, fetchImpl });

    const error = await api
      .sendMessage({ chatId: 1, text: "x" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TelegramApiError);
    expect((error as Error).message).toContain("chat not found");
    expect((error as TelegramApiError).status).toBe(400);
    expect((error as Error).message).not.toContain(TOKEN);
  });

  it("throws TelegramApiError on a non-2xx HTTP status", async () => {
    const { fetchImpl } = captureFetch(async () =>
      jsonResponse({ ok: false, description: "Internal Server Error" }, 500),
    );
    const api = createTelegramApi({ token: TOKEN, fetchImpl });

    const error = await api
      .sendMessage({ chatId: 1, text: "x" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TelegramApiError);
    expect((error as TelegramApiError).status).toBe(500);
  });

  it("wraps network failures without leaking the token", async () => {
    const { fetchImpl } = captureFetch(async () => {
      throw new TypeError(`fetch failed for bot${TOKEN}/sendMessage`);
    });
    const api = createTelegramApi({ token: TOKEN, fetchImpl });

    const error = await api
      .sendMessage({ chatId: 1, text: "x" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TelegramApiError);
    expect((error as Error).message).toContain("sendMessage");
    expect((error as Error).message).not.toContain(TOKEN);
    expect((error as Error).message).toContain("[redacted]");
  });

  it("handles a non-JSON response body", async () => {
    const { fetchImpl } = captureFetch(
      async () => new Response("<html>bad gateway</html>", { status: 200 }),
    );
    const api = createTelegramApi({ token: TOKEN, fetchImpl });

    await expect(
      api.sendMessage({ chatId: 1, text: "x" }),
    ).rejects.toBeInstanceOf(TelegramApiError);
  });

  it("sends setWebhook configuration including the secret token", async () => {
    const { fetchImpl, spy } = captureFetch(async () =>
      jsonResponse({ ok: true }),
    );
    const api = createTelegramApi({ token: TOKEN, fetchImpl });

    await api.setWebhook({
      url: "https://example.com/webhook/telegram",
      secretToken: "a_webhook_secret_value_12345",
      allowedUpdates: ["message"],
      dropPendingUpdates: true,
    });

    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/setWebhook`);
    expect(JSON.parse(String(init?.body))).toEqual({
      url: "https://example.com/webhook/telegram",
      secret_token: "a_webhook_secret_value_12345",
      allowed_updates: ["message"],
      drop_pending_updates: true,
    });
  });
});
