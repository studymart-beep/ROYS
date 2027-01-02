import { createAssistant } from "./ai/assistant.js";
import { createGeminiEngine } from "./ai/model-engine.js";
import { createCurrentTimeTool, createToolRegistry } from "./ai/tools.js";
import { loadEnv, type Env } from "./config/env.js";
import { createLogger } from "./core/logger.js";
import {
  checkDatabaseConnection,
  createSupabaseDatabase,
} from "./db/client.js";
import { createSupabaseConversationStore } from "./db/conversation-store.js";
import { DatabaseError, toDatabaseError } from "./db/errors.js";
import { createSupabaseModelHealthStore } from "./db/model-health-store.js";
import { createMemoryService } from "./memory/service.js";
import { createSupabaseMemoryStore } from "./memory/store.js";
import { createMemoryTools } from "./memory/tools.js";
import { createAppServer } from "./server/app.js";
import {
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  startSelfKeepAlive,
  type SelfKeepAlive,
} from "./server/keepalive.js";
import { createTelegramApi } from "./telegram/api.js";
import { createUpdateHandler } from "./telegram/handler.js";
import {
  createWebhookHandler,
  TELEGRAM_WEBHOOK_PATH,
} from "./telegram/webhook.js";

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

// Persistent backend storage: Supabase with the service-role/secret key.
// The key stays server-side and is never logged or sent anywhere else.
const db = createSupabaseDatabase({
  url: env.SUPABASE_URL,
  serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
});

const conversationStore = createSupabaseConversationStore({
  db,
  maxMessages: env.CONVERSATION_MAX_MESSAGES,
});

const memoryService = createMemoryService({
  store: createSupabaseMemoryStore({ db }),
});

// Explicit tool registration: nothing runs unless registered here. Memory
// tools write only through validated, explicitly confirmed operations.
const toolRegistry = createToolRegistry([
  createCurrentTimeTool(),
  ...createMemoryTools(memoryService),
]);

const aiProvider = createGeminiEngine({
  apiKey: env.GEMINI_API_KEY,
  logger,
  ...(env.GEMINI_MODEL !== undefined
    ? { preferredModel: env.GEMINI_MODEL }
    : {}),
  healthStore: createSupabaseModelHealthStore({ db }),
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
  modelHealth: () => aiProvider.formatModelHealthReport(),
});

const webhookHandler = createWebhookHandler({
  expectedSecret: env.TELEGRAM_WEBHOOK_SECRET,
  onUpdate: updateHandler,
  logger,
});

const server = createAppServer({ logger, webhook: webhookHandler });
let keepAlive: SelfKeepAlive | undefined;

server.listen(env.PORT, () => {
  logger.info("ROYS backend started", {
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
    webhookPath: TELEGRAM_WEBHOOK_PATH,
    ownerConfigured: env.TELEGRAM_OWNER_ID.length > 0,
    preferredGeminiModel: env.GEMINI_MODEL ?? "auto",
    modelSelection: "dynamic-free-tier",
    persistence: "supabase",
    registeredTools: toolRegistry.size(),
  });

  aiProvider.start();
  void aiProvider
    .initialize()
    .then(() => {
      const report = aiProvider.getModelHealthReport();
      logger.info("gemini model pool initialized", {
        discovered: report.summary.discovered,
        eligible: report.summary.eligible,
        inPool: report.summary.inPool,
        available: report.summary.available,
        activeModel: report.activeModel,
        preferredModel: env.GEMINI_MODEL ?? "auto",
      });
    })
    .catch((error: unknown) => {
      logger.warn("gemini model pool initialization failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
    });

  // Keep the Render Free instance warm: a self-request to /healthz every 5
  // minutes counts as inbound traffic, well inside the 15-minute idle limit.
  const keepAliveBaseUrl = env.RENDER_EXTERNAL_URL ?? env.PUBLIC_BASE_URL;
  if (keepAliveBaseUrl) {
    keepAlive = startSelfKeepAlive({ baseUrl: keepAliveBaseUrl, logger });
    logger.info("Self keep-alive enabled", {
      intervalMs: DEFAULT_KEEPALIVE_INTERVAL_MS,
    });
  } else {
    logger.info("Self keep-alive disabled (no public base URL configured)");
  }

  // Connectivity probe only: log a warning and keep serving if the database
  // is temporarily unavailable. Requests report failures honestly.
  void checkDatabaseConnection(db)
    .then(() => {
      logger.info("Supabase database connection verified");
    })
    .catch((error: unknown) => {
      const dbError =
        error instanceof DatabaseError
          ? error
          : toDatabaseError(error, "checkDatabaseConnection");
      logger.warn("Supabase database connectivity check failed", {
        code: dbError.code,
        operation: dbError.operation,
        attempts: dbError.attempts,
        ...(dbError.status !== undefined ? { status: dbError.status } : {}),
      });
    });
});

function shutdown(signal: NodeJS.Signals): void {
  logger.info("Shutdown requested", { signal });
  keepAlive?.stop();
  aiProvider.stop();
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
