import { timingSafeEqual } from "node:crypto";
import type { Logger } from "../core/logger.js";
import { parseUpdate, type TelegramUpdate } from "./update.js";

/** The only route Telegram may POST updates to. */
export const TELEGRAM_WEBHOOK_PATH = "/webhook/telegram";

export interface WebhookResponse {
  status: number;
  body: Record<string, unknown>;
}

export type UpdateConsumer = (update: TelegramUpdate) => Promise<void>;

export interface WebhookDeps {
  /** Value Telegram must send in X-Telegram-Bot-Api-Secret-Token. */
  expectedSecret: string;
  onUpdate: UpdateConsumer;
  logger: Logger;
}

/**
 * Constant-time comparison of the presented secret against the configured
 * one. Length differences short-circuit (length is not secret here) but
 * equal-length guesses take the same time regardless of content.
 */
function secretMatches(expected: string, presented: string): boolean {
  const expectedBuffer = Buffer.from(expected, "utf8");
  const presentedBuffer = Buffer.from(presented, "utf8");

  if (expectedBuffer.length !== presentedBuffer.length) {
    return false;
  }
  return timingSafeEqual(expectedBuffer, presentedBuffer);
}

/**
 * Verify and decode a webhook request body.
 *
 * Returns the HTTP status and JSON body the server should send:
 * - 401 missing/wrong secret token
 * - 400 body is not valid JSON
 * - 200 update accepted (or safely ignored)
 * - 500 the consumer threw (Telegram will retry)
 *
 * Only Telegram's own secret header is accepted; there is no path to the
 * handler without it.
 */
export function createWebhookHandler(
  deps: WebhookDeps,
): (
  rawBody: string,
  presentedSecret: string | undefined,
) => Promise<WebhookResponse> {
  return async (rawBody, presentedSecret) => {
    if (
      presentedSecret === undefined ||
      !secretMatches(deps.expectedSecret, presentedSecret)
    ) {
      deps.logger.warn("webhook rejected: bad secret token", {
        hasSecret: presentedSecret !== undefined,
      });
      return { status: 401, body: { ok: false, error: "unauthorised" } };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      deps.logger.warn("webhook rejected: body is not valid JSON");
      return { status: 400, body: { ok: false, error: "invalid JSON" } };
    }

    const update = parseUpdate(payload);
    if (update === null) {
      deps.logger.warn("webhook: payload is not a Telegram update", {
        payloadType: Array.isArray(payload) ? "array" : typeof payload,
      });
      return { status: 200, body: { ok: true, accepted: false } };
    }

    try {
      await deps.onUpdate(update);
      return { status: 200, body: { ok: true } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logger.error("webhook: update processing failed", {
        updateId: update.updateId,
        error: message,
      });
      return { status: 500, body: { ok: false, error: "processing failed" } };
    }
  };
}
