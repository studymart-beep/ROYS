import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAppServer } from "../src/server/app.js";
import { createLogger } from "../src/core/logger.js";
import type { WebhookResponse } from "../src/telegram/webhook.js";

const silentLogger = createLogger({ level: "error", write: () => {} });

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createAppServer({
    logger: silentLogger,
    webhook: async (): Promise<WebhookResponse> => ({
      status: 200,
      body: { ok: true },
    }),
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe("health server", () => {
  it("returns 200 on GET /healthz", async () => {
    const response = await fetch(`${baseUrl}/healthz`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("returns 404 for unknown paths", async () => {
    const response = await fetch(`${baseUrl}/nope`);
    expect(response.status).toBe(404);
  });

  it("returns 404 for non-GET requests to /healthz", async () => {
    const response = await fetch(`${baseUrl}/healthz`, { method: "POST" });
    expect(response.status).toBe(404);
  });

  it("returns 404 for GET on the webhook path (Telegram only POSTs)", async () => {
    const response = await fetch(`${baseUrl}/webhook/telegram`);
    expect(response.status).toBe(404);
  });
});
