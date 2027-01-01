import { loadEnv } from "../config/env.js";
import { createLogger } from "../core/logger.js";
import { createTelegramApi } from "./api.js";
import { TELEGRAM_WEBHOOK_PATH } from "./webhook.js";

/**
 * One-time production setup: register the webhook with Telegram.
 *
 *   npm run telegram:set-webhook
 *
 * Requires TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and PUBLIC_BASE_URL.
 * Never prints the token or the secret; only the public webhook URL is
 * logged. Safe to re-run - Telegram replaces the existing webhook.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger({ level: env.LOG_LEVEL });

  if (!env.PUBLIC_BASE_URL) {
    process.stderr.write(
      "PUBLIC_BASE_URL is required to register the webhook " +
        "(e.g. https://roys-backend.onrender.com)\n",
    );
    process.exit(1);
  }

  const baseUrl = env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const webhookUrl = `${baseUrl}${TELEGRAM_WEBHOOK_PATH}`;

  const api = createTelegramApi({ token: env.TELEGRAM_BOT_TOKEN });
  await api.setWebhook({
    url: webhookUrl,
    secretToken: env.TELEGRAM_WEBHOOK_SECRET,
    allowedUpdates: ["message"],
    dropPendingUpdates: true,
  });

  logger.info("Telegram webhook registered", {
    webhookUrl,
    allowedUpdates: ["message"],
    dropPendingUpdates: true,
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Failed to register webhook: ${message}\n`);
  process.exit(1);
});
