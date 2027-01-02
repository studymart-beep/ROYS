import type { Logger } from "../core/logger.js";

/**
 * Render Free web services spin down after 15 minutes without inbound HTTP
 * traffic; the next Telegram webhook delivery then fails with HTTP 502 while
 * the service cold-starts. Pinging our own public /healthz endpoint every
 * 5 minutes keeps the service warm while the process is running.
 *
 * RENDER_EXTERNAL_URL is injected automatically by Render for web services;
 * PUBLIC_BASE_URL is accepted as a fallback/local override.
 */
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_KEEPALIVE_TIMEOUT_MS = 15_000;

export interface SelfKeepAliveOptions {
  baseUrl: string;
  intervalMs?: number;
  timeoutMs?: number;
  logger: Logger;
  fetchImpl?: typeof fetch;
}

export interface SelfKeepAlive {
  /** Stop future pings. In-flight pings are allowed to settle. */
  stop(): void;
}

/** Build the public health endpoint URL from the service's base URL. */
export function resolveKeepAliveUrl(baseUrl: string): string {
  return new URL("/healthz", baseUrl).toString();
}

function errorCode(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    if (typeof code === "string") return code;
    if (error.name) return error.name;
  }
  return "unknown";
}

export function startSelfKeepAlive(
  options: SelfKeepAliveOptions,
): SelfKeepAlive {
  const intervalMs = options.intervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_KEEPALIVE_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = resolveKeepAliveUrl(options.baseUrl);

  let stopped = false;
  let inFlight = false;

  const ping = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    const started = Date.now();
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      });
      // Drain the small JSON body so the socket can be reused or closed.
      await response.arrayBuffer().catch(() => {});
      const elapsedMs = Date.now() - started;
      if (!response.ok) {
        options.logger.warn("Self keep-alive ping returned non-2xx", {
          status: response.status,
          elapsedMs,
        });
        return;
      }
      options.logger.debug("Self keep-alive ping succeeded", {
        status: response.status,
        elapsedMs,
      });
    } catch (error) {
      options.logger.warn("Self keep-alive ping failed", {
        error: errorCode(error),
        elapsedMs: Date.now() - started,
      });
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void ping();
  }, intervalMs);
  timer.unref();

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
