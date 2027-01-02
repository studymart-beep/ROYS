import { describe, expect, it } from "vitest";
import {
  createToolRegistry,
  executeTool,
  type ToolContext,
} from "../src/ai/tools.js";
import type { ModelHealthReport } from "../src/ai/model-health.js";
import { createLogger } from "../src/core/logger.js";
import {
  buildIntegrationStatus,
  createIntegrationStatusTool,
  type IntegrationStatusInputs,
} from "../src/integrations/status.js";

function healthReport(
  overrides: Partial<ModelHealthReport> = {},
): ModelHealthReport {
  return {
    generatedAt: "2027-01-02T12:00:00.000Z",
    activeModel: "gemini-2.5-flash",
    lastModelUsed: "gemini-2.5-flash",
    summary: {
      discovered: 6,
      eligible: 5,
      inPool: 4,
      available: 3,
      coolingDown: 1,
      quotaExhausted: 0,
      unverified: 0,
      ineligible: 1,
    },
    models: [],
    ...overrides,
  };
}

function inputs(overrides: Partial<IntegrationStatusInputs> = {}) {
  return {
    modelHealth: () => healthReport(),
    webSearchConfigured: true,
    webSearchProvider: "tavily",
    crmConfigured: true,
    tasksConfigured: true,
    memoryConfigured: true,
    ...overrides,
  } satisfies IntegrationStatusInputs;
}

describe("integration status report", () => {
  it("reports configured capabilities accurately", () => {
    const report = buildIntegrationStatus(inputs());

    expect(report.capabilities).toEqual({
      telegram_owner_chat: "configured",
      gemini_free_tier_pool:
        "configured (3/4 models currently available, active: gemini-2.5-flash)",
      conversation_persistence: "configured (Supabase)",
      long_term_memory: "configured (owner-scoped, explicit writes)",
      crm: "configured (companies, contacts, leads, notes, activity history)",
      website_research: "configured (public URL fetch + factual extraction)",
      web_search: "configured (tavily)",
      background_tasks:
        "configured (persistent Supabase queue with verification)",
      scheduled_jobs: "configured",
    });
    expect(report.unavailableActions).toHaveLength(6);
    expect(report.unavailableActions).toEqual(
      expect.arrayContaining([
        expect.stringContaining("third parties"),
        expect.stringContaining("financial commitment"),
        expect.stringContaining("Meta Ads"),
        expect.stringContaining("TikTok Ads"),
        expect.stringContaining("Publishing"),
        expect.stringContaining("Destructive operations"),
      ]),
    );
    expect(report.notes.join(" ")).toContain(
      "Owner approval is required before any financial commitment",
    );
    expect(report.notes.join(" ")).toContain("No external send");
  });

  it("reports unconfigured capabilities and missing integrations honestly", () => {
    const report = buildIntegrationStatus(
      inputs({
        modelHealth: () =>
          healthReport({
            activeModel: null,
            summary: {
              discovered: 0,
              eligible: 0,
              inPool: 0,
              available: 0,
              coolingDown: 0,
              quotaExhausted: 0,
              unverified: 0,
              ineligible: 0,
            },
          }),
        webSearchConfigured: false,
        webSearchProvider: "tavily",
        crmConfigured: false,
        tasksConfigured: false,
        memoryConfigured: false,
      }),
    );

    expect(report.capabilities).toMatchObject({
      gemini_free_tier_pool:
        "configured (0/0 models currently available, active: none)",
      long_term_memory: "not configured",
      crm: "not configured",
      web_search:
        "not configured (no search API key; provider tavily unavailable)",
      background_tasks: "not configured",
      scheduled_jobs: "not configured",
    });
    expect(report.capabilities.website_research).toContain("configured");
    expect(report.capabilities.telegram_owner_chat).toBe("configured");
  });
});

describe("get_integration_status tool", () => {
  it("returns the structured report through the tool registry", async () => {
    const toolInputs = inputs();
    const registry = createToolRegistry([
      createIntegrationStatusTool(toolInputs),
    ]);
    const declarations = registry.declarations();
    expect(declarations).toHaveLength(1);
    expect(declarations[0]!.name).toBe("get_integration_status");
    expect(declarations[0]!.description).toContain("NOT available");

    const context: ToolContext = {
      logger: createLogger({ level: "error", write: () => {} }),
      source: { ownerId: "9000000001", chatId: 777 },
    };
    const result = await executeTool(
      registry,
      { name: "get_integration_status", args: {} },
      context,
    );

    expect(result.ok).toBe(true);
    expect(JSON.parse(result.output ?? "{}")).toEqual(
      buildIntegrationStatus(toolInputs),
    );
  });

  it("rejects non-object arguments", async () => {
    const registry = createToolRegistry([
      createIntegrationStatusTool(inputs()),
    ]);
    const context: ToolContext = {
      logger: createLogger({ level: "error", write: () => {} }),
    };

    const result = await executeTool(
      registry,
      {
        name: "get_integration_status",
        args: [] as unknown as Record<string, unknown>,
      },
      context,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Invalid arguments/);
  });
});
