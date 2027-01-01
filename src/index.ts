import { createAssistant } from "./ai/assistant.js";
import { createInMemoryConversationStore } from "./ai/conversation.js";
import { createGeminiProvider } from "./ai/gemini.js";
import { createCurrentTimeTool, createToolRegistry } from "./ai/tools.js";
import { loadEnv, type Env } from "./config/env.js";
import { createLogger } from "./core/logger.js";
import { createTelegramApi } from "./telegram/api.js";
import { createUpdateHandler } from "./telegram/handler.js";
import {
  createWebhookHandler,
  TELEGRAM_WEBHOOK_PATH,
} from "./telegram/webhook.js";
import { createAppServer } from "./server/app.js";

/** Read the environment or exit with a clear message (no stack trace). */
function readEnv(): Env {
  try {
    return loadEnv();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Configuration error: ${message}\n`);
    process.exit(1);
  }
}

const env = readEnv();
const logger = createLogger({ level: env.LOG_LEVEL });

const telegramApi = createTelegramApi({ token: env.TELEGRAM_BOT_TOKEN });

// AI layer: explicit tool registration (nothing runs unless registered
// here), provider with retries, and a bounded in-memory conversation store
// that a Supabase implementation can replace later.
const toolRegistry = createToolRegistry([createCurrentTimeTool()]);

const aiProvider = createGeminiProvider({
  apiKey: env.GEMINI_API_KEY,
  model: env.GEMINI_MODEL,
  logger,
});

const conversationStore = createInMemoryConversationStore({
  maxMessages: env.CONVERSATION_MAX_MESSAGES,
});

const assistant = createAssistant({
  provider: aiProvider,
  store: conversationStore,
  registry: toolRegistry,
  logger,
});

const updateHandler = createUpdateHandler({
  env,
  api: telegramApi,
  logger,
  assistant,
});

const webhookHandler = createWebhookHandler({
  expectedSecret: env.TELEGRAM_WEBHOOK_SECRET,
  onUpdate: updateHandler,
  logger,
});

const server = createAppServer({ logger, webhook: webhookHandler });

server.listen(env.PORT, () => {
  logger.info("ROYS backend started", {
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
    webhookPath: TELEGRAM_WEBHOOK_PATH,
    ownerConfigured: env.TELEGRAM_OWNER_ID.length > 0,
    geminiModel: env.GEMINI_MODEL,
    registeredTools: toolRegistry.size(),
  });
});

function shutdown(signal: NodeJS.Signals): void {
  logger.info("Shutdown requested", { signal });
  server.close(() => {
    logger.info("Shutdown complete", { signal });
    process.exit(0);
  });
  // Drop idle keep-alive connections so close() can finish promptly.
  server.closeIdleConnections();
  // Do not hang forever on lingering connections.
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
