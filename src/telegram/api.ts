/**
 * Minimal Telegram Bot API client built on the platform `fetch`.
 *
 * Design rules:
 * - No extra HTTP dependency (Node 20+ ships fetch).
 * - The bot token appears only inside request URLs, never in thrown errors,
 *   log fields or returned values (`redactToken` scrubs it defensively).
 * - Failures throw `TelegramApiError` so callers can log structured context.
 */

const TELEGRAM_API_BASE = "https://api.telegram.org";
const DEFAULT_TIMEOUT_MS = 10_000;

export class TelegramApiError extends Error {
  readonly method: string;
  readonly status?: number;

  constructor(message: string, method: string, status?: number) {
    super(message);
    this.name = "TelegramApiError";
    this.method = method;
    if (status !== undefined) this.status = status;
  }
}

export interface SendMessageParams {
  chatId: number | string;
  text: string;
}

export interface SetWebhookParams {
  url: string;
  secretToken: string;
  allowedUpdates: string[];
  dropPendingUpdates?: boolean;
}

export interface TelegramApi {
  sendMessage(params: SendMessageParams): Promise<void>;
  setWebhook(params: SetWebhookParams): Promise<void>;
}

export interface TelegramApiOptions {
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Remove the bot token from any string before it can be logged or thrown. */
function redactToken(token: string, text: string): string {
  return text.split(token).join("[redacted]");
}

interface TelegramApiResponse {
  ok?: unknown;
  description?: unknown;
  error_code?: unknown;
}

async function callMethod(
  options: Required<
    Pick<TelegramApiOptions, "token" | "fetchImpl" | "timeoutMs">
  >,
  method: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const { token, fetchImpl, timeoutMs } = options;
  const url = `${TELEGRAM_API_BASE}/bot${token}/${method}`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const cause =
      error instanceof Error ? error.message : "unknown network error";
    throw new TelegramApiError(
      `Telegram API request failed (${method}): ${redactToken(token, cause)}`,
      method,
    );
  }

  let body: TelegramApiResponse | null;
  try {
    body = (await response.json()) as TelegramApiResponse;
  } catch {
    body = null;
  }

  if (!response.ok) {
    const description =
      typeof body?.description === "string"
        ? body.description
        : `HTTP ${response.status}`;
    throw new TelegramApiError(
      `Telegram API error (${method}): ${redactToken(token, description)}`,
      method,
      response.status,
    );
  }

  if (body?.ok !== true) {
    const description =
      typeof body?.description === "string"
        ? body.description
        : "unexpected response body";
    const code =
      typeof body?.error_code === "number" ? body.error_code : undefined;
    throw new TelegramApiError(
      `Telegram API rejected ${method}: ${redactToken(token, description)}`,
      method,
      code,
    );
  }
}

export function createTelegramApi(options: TelegramApiOptions): TelegramApi {
  const resolved: Required<
    Pick<TelegramApiOptions, "token" | "fetchImpl" | "timeoutMs">
  > = {
    token: options.token,
    fetchImpl: options.fetchImpl ?? fetch,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };

  return {
    async sendMessage(params: SendMessageParams): Promise<void> {
      await callMethod(resolved, "sendMessage", {
        chat_id: params.chatId,
        text: params.text,
      });
    },

    async setWebhook(params: SetWebhookParams): Promise<void> {
      await callMethod(resolved, "setWebhook", {
        url: params.url,
        secret_token: params.secretToken,
        allowed_updates: params.allowedUpdates,
        drop_pending_updates: params.dropPendingUpdates ?? false,
      });
    },
  };
}
