import { createServer } from "node:http";
import type { Server } from "node:http";

/**
 * Minimal HTTP server exposing a health endpoint.
 *
 * Render polls `healthCheckPath` to decide whether the service is alive, so
 * the foundation ships one real endpoint. Feature endpoints (Telegram
 * webhooks etc.) are added in later phases.
 */
export function createHealthServer(): Server {
  return createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "not found" }));
  });
}
