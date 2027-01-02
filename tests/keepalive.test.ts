import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/core/logger.js";
import {
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  resolveKeepAliveUrl,
  startSelfKeepAlive,
} from "../src/server/keepalive.js";

function jsonResponse(status = 200): Response {
  return new Response(JSON.stringify({ status: "ok" }), {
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

function captureLogger(level: "debug" | "warn" = "debug") {
  const lines: string[] = [];
  const logger = createLogger({ level, write: (line) => lines.push(line) });
  return { logger, lines };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("resolveKeepAliveUrl", () => {
  it("targets /healthz on the service origin", () => {
    expect(resolveKeepAliveUrl("https://roys.example.onrender.com")).toBe(
      "https://roys.example.onrender.com/healthz",
    );
  });

  it("strips trailing slashes and any base path", () => {
    expect(resolveKeepAliveUrl("https://roys.example.onrender.com/base/")).toBe(
      "https://roys.example.onrender.com/healthz",
    );
  });
});

describe("startSelfKeepAlive", () => {
  it("pings /healthz on the default 5-minute interval", async () => {
    vi.useFakeTimers();
    const { fetchImpl, spy } = captureFetch(async () => jsonResponse());
    const { logger, lines } = captureLogger();

    const keepAlive = startSelfKeepAlive({
      baseUrl: "https://roys.example.onrender.com",
      logger,
      fetchImpl,
    });

    await vi.advanceTimersByTimeAsync(DEFAULT_KEEPALIVE_INTERVAL_MS - 1);
    expect(spy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(spy).toHaveBeenCalledTimes(1);

    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe("https://roys.example.onrender.com/healthz");
    expect(init?.method).toBe("GET");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(
      lines.some((line) => line.includes("Self keep-alive ping succeeded")),
    ).toBe(true);

    keepAlive.stop();
    await vi.advanceTimersByTimeAsync(DEFAULT_KEEPALIVE_INTERVAL_MS * 3);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("logs a warning on non-2xx responses and keeps trying", async () => {
    vi.useFakeTimers();
    const { fetchImpl, spy } = captureFetch(async () => jsonResponse(503));
    const { logger, lines } = captureLogger();

    const keepAlive = startSelfKeepAlive({
      baseUrl: "https://roys.example.onrender.com",
      intervalMs: 1000,
      logger,
      fetchImpl,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(
      lines.some((line) =>
        line.includes("Self keep-alive ping returned non-2xx"),
      ),
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    expect(spy).toHaveBeenCalledTimes(2);

    keepAlive.stop();
  });

  it("logs a redacted warning on network failures and keeps trying", async () => {
    vi.useFakeTimers();
    const { fetchImpl, spy } = captureFetch(async () => {
      throw new TypeError("fetch failed");
    });
    const { logger, lines } = captureLogger();

    const keepAlive = startSelfKeepAlive({
      baseUrl: "https://roys.example.onrender.com",
      intervalMs: 1000,
      logger,
      fetchImpl,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(
      lines.some((line) => line.includes("Self keep-alive ping failed")),
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    expect(spy).toHaveBeenCalledTimes(2);

    keepAlive.stop();
  });

  it("does not overlap pings while an earlier request is still pending", async () => {
    vi.useFakeTimers();
    let resolveRequest: ((response: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => {
      resolveRequest = resolve;
    });
    const { fetchImpl, spy } = captureFetch(async () => pending);
    const { logger } = captureLogger();

    const keepAlive = startSelfKeepAlive({
      baseUrl: "https://roys.example.onrender.com",
      intervalMs: 1000,
      logger,
      fetchImpl,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(spy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(spy).toHaveBeenCalledTimes(1);

    resolveRequest?.(jsonResponse());
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(spy).toHaveBeenCalledTimes(2);

    keepAlive.stop();
  });
});
