import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Logger } from "../core/logger.js";
import {
  TELEGRAM_WEBHOOK_PATH,
  type WebhookResponse,
} from "../telegram/webhook.js";

/** Telegram refuses updates larger than 1 MB; anything bigger is rejected. */
export const MAX_WEBHOOK_BODY_BYTES = 1_048_576;

/**
 * Hard multiplier on the body limit: after the limit is exceeded we keep
 * draining so the client receives a clean 413, but senders pushing more than
 * this multiple are cut off instead of being read indefinitely.
 */
const HARD_LIMIT_FACTOR = 10;

export type WebhookRequestHandler = (
  rawBody: string,
  presentedSecret: string | undefined,
) => Promise<WebhookResponse>;

export interface AppDeps {
  logger: Logger;
  webhook: WebhookRequestHandler;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "content-type": "application/json",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

/**
 * The single header Telegram uses to authenticate webhook requests.
 * Duplicate headers are treated as absent: Telegram never sends them, and an
 * ambiguous value must not be able to pass verification.
 */
function presentedSecret(req: IncomingMessage): string | undefined {
  const value = req.headers["x-telegram-bot-api-secret-token"];
  if (Array.isArray(value)) return undefined;
  return value;
}

function handleWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AppDeps,
): void {
  const chunks: Buffer[] = [];
  let total = 0;
  let overflow = false;
  let settled = false;

  const respondTooLarge = (): void => {
    if (settled) return;
    settled = true;
    sendJson(
      res,
      413,
      { ok: false, error: "payload too large" },
      { connection: "close" },
    );
    res.on("finish", () => {
      req.destroy();
    });
  };

  req.on("data", (chunk: Buffer) => {
    if (settled) return;
    total += chunk.length;

    if (overflow) {
      // Body already rejected: keep draining so the client sees a clean 413,
      // but never buffer it. Kill pathological senders at the hard cap.
      if (total > MAX_WEBHOOK_BODY_BYTES * HARD_LIMIT_FACTOR) {
        respondTooLarge();
      }
      return;
    }

    if (total > MAX_WEBHOOK_BODY_BYTES) {
      overflow = true;
      chunks.length = 0;
      return;
    }
    chunks.push(chunk);
  });

  req.on("error", () => {
    if (settled) return;
    settled = true;
    res.destroy();
  });

  req.on("end", () => {
    if (settled) return;

    if (overflow) {
      respondTooLarge();
      return;
    }
    settled = true;

    const rawBody = Buffer.concat(chunks).toString("utf8");

    void deps
      .webhook(rawBody, presentedSecret(req))
      .then((result) => {
        sendJson(res, result.status, result.body);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        deps.logger.error("webhook request failed", { error: message });
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: "internal error" });
        } else {
          res.destroy();
        }
      });
  });
}

/**
 * The application HTTP server.
 *
 * Routes:
 * - GET  /healthz            -> liveness probe for Render
 * - POST /webhook/telegram   -> Telegram updates (secret-token protected)
 * - anything else            -> 404
 */
export function createAppServer(deps: AppDeps): Server {
  return createServer((req, res) => {
    const path = req.url?.split("?")[0] ?? "";

    if (req.method === "GET" && path === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    if (req.method === "POST" && path === TELEGRAM_WEBHOOK_PATH) {
      handleWebhook(req, res, deps);
      return;
    }

    sendJson(res, 404, { status: "not found" });
  });
}
