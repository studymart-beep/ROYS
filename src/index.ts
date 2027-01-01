import { loadEnv, type Env } from "./config/env.js";
import { createLogger } from "./core/logger.js";
import { createHealthServer } from "./server/health.js";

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

const server = createHealthServer();

server.listen(env.PORT, () => {
  logger.info("ROYS backend started", {
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
    ownerConfigured: env.TELEGRAM_OWNER_ID.length > 0,
  });
});

function shutdown(signal: NodeJS.Signals): void {
  logger.info("Shutdown requested", { signal });
  server.close(() => {
    process.exit(0);
  });
  // Do not hang forever on lingering connections.
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
