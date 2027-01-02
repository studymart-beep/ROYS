import { createAssistant } from "./ai/assistant.js";
import { createGeminiEngine } from "./ai/model-engine.js";
import { createCurrentTimeTool, createToolRegistry } from "./ai/tools.js";
import { loadEnv, type Env } from "./config/env.js";
import { createLogger } from "./core/logger.js";
import { createCrmService } from "./crm/service.js";
import { createCrmTools } from "./crm/tools.js";
import {
  checkDatabaseConnection,
  createSupabaseDatabase,
} from "./db/client.js";
import { createSupabaseConversationStore } from "./db/conversation-store.js";
import { createSupabaseCrmStore } from "./db/crm-store.js";
import { DatabaseError, toDatabaseError } from "./db/errors.js";
import { createSupabaseModelHealthStore } from "./db/model-health-store.js";
import { createSupabaseResearchStore } from "./db/research-store.js";
import { createSupabaseTaskStore } from "./db/task-store.js";
import { createIntegrationStatusTool } from "./integrations/status.js";
import { createMemoryContextProvider } from "./memory/context.js";
import { createMemoryService } from "./memory/service.js";
import { createSupabaseMemoryStore } from "./memory/store.js";
import { createMemoryTools } from "./memory/tools.js";
import { createSafeWebFetcher } from "./research/fetcher.js";
import { createWebSearchProvider } from "./research/search.js";
import { createResearchService } from "./research/service.js";
import { createResearchTools } from "./research/tools.js";
import { createAppServer } from "./server/app.js";
import {
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  startSelfKeepAlive,
  type SelfKeepAlive,
} from "./server/keepalive.js";
import { createTaskRunner } from "./tasks/runner.js";
import { createTaskService } from "./tasks/service.js";
import { createTaskTools } from "./tasks/tools.js";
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
const memoryContext = createMemoryContextProvider(memoryService);

const crmService = createCrmService(createSupabaseCrmStore({ db }));

const researchStore = createSupabaseResearchStore({ db });
const researchSearchProvider = createWebSearchProvider({
  ...(env.TAVILY_API_KEY !== undefined
    ? { tavilyApiKey: env.TAVILY_API_KEY }
    : {}),
});
const researchService = createResearchService({
  store: researchStore,
  fetcher: createSafeWebFetcher(),
  searchProvider: researchSearchProvider,
});

const taskStore = createSupabaseTaskStore({ db });
const taskService = createTaskService(taskStore);

const aiProvider = createGeminiEngine({
  apiKey: env.GEMINI_API_KEY,
  logger,
  ...(env.GEMINI_MODEL !== undefined
    ? { preferredModel: env.GEMINI_MODEL }
    : {}),
  healthStore: createSupabaseModelHealthStore({ db }),
});

// Explicit tool registration: nothing runs unless registered here. Task tools
// are only registered for the interactive assistant; the background runner
// receives the base registry so a task cannot recursively create tasks.
const baseToolDefinitions = [
  createCurrentTimeTool(),
  ...createMemoryTools(memoryService),
  ...createCrmTools(crmService),
  ...createResearchTools(researchService),
  createIntegrationStatusTool({
    modelHealth: () => aiProvider.getModelHealthReport(),
    webSearchConfigured: researchSearchProvider.configured,
    webSearchProvider: researchSearchProvider.name,
    crmConfigured: true,
    tasksConfigured: true,
    memoryConfigured: true,
  }),
];
const baseToolRegistry = createToolRegistry(baseToolDefinitions);
const toolRegistry = createToolRegistry([
  ...baseToolDefinitions,
  ...createTaskTools(taskService),
]);

const assistant = createAssistant({
  provider: aiProvider,
  store: conversationStore,
  registry: toolRegistry,
  logger,
  contextProvider: (context, text) => memoryContext(context.ownerId, text),
});

const taskRunner = createTaskRunner({
  store: taskStore,
  provider: aiProvider,
  registry: baseToolRegistry,
  logger,
  ownerId: env.TELEGRAM_OWNER_ID,
  notify: async (text, chatId) => {
    await telegramApi.sendMessage({ chatId, text });
  },
  memoryContext,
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
    backgroundTaskRunner: true,
    webSearchConfigured: researchSearchProvider.configured,
  });

  aiProvider.start();
  taskRunner.start();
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
  taskRunner.stop();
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
