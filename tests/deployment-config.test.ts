import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const KEEPALIVE_WORKFLOW = readFileSync(
  new URL("../.github/workflows/keepalive.yml", import.meta.url),
  "utf8",
);
const RENDER_BLUEPRINT = readFileSync(
  new URL("../render.yaml", import.meta.url),
  "utf8",
);
const HEALTH_URL = "https://roys-backend-qzcg.onrender.com/healthz";

describe("Render keep-alive workflow", () => {
  it("pings the production health endpoint inside Render's idle window", () => {
    expect(KEEPALIVE_WORKFLOW).toMatch(
      /cron:\s*["']2,7,12,17,22,27,32,37,42,47,52,57 \* \* \* \*["']/,
    );
    expect(KEEPALIVE_WORKFLOW).toContain(HEALTH_URL);
    expect(KEEPALIVE_WORKFLOW).toMatch(/^\s*workflow_dispatch:\s*$/m);
  });

  it("fails on non-200 responses and bounds the wake-up request", () => {
    expect(KEEPALIVE_WORKFLOW).toMatch(/--fail\b/);
    expect(KEEPALIVE_WORKFLOW).toMatch(/--max-time\s+90\b/);
    expect(KEEPALIVE_WORKFLOW).toContain(
      `test "$response" = '{"status":"ok"}'`,
    );
  });

  it("uses no repository secrets", () => {
    expect(KEEPALIVE_WORKFLOW).not.toMatch(/\$\{\{\s*secrets\./);
  });

  it("targets the same path Render health-checks", () => {
    const healthCheckPath = RENDER_BLUEPRINT.match(
      /^\s*healthCheckPath:\s*(\S+)\s*$/m,
    )?.[1];
    expect(healthCheckPath).toBe("/healthz");
    expect(new URL(HEALTH_URL).pathname).toBe(healthCheckPath);
  });

  it("does not pin a single hardcoded Gemini model in the Render blueprint", () => {
    expect(RENDER_BLUEPRINT).not.toMatch(/^\s*- key: GEMINI_MODEL\s*$/m);
    expect(RENDER_BLUEPRINT).not.toContain("gemini-helium");
    expect(RENDER_BLUEPRINT).toContain("GEMINI_API_KEY");
  });
});
