import { z } from "zod";
import type { ToolDefinition } from "../ai/tools.js";
import type { ModelHealthReport } from "../ai/model-health.js";

/**
 * Honest integration status.
 *
 * Reports only capabilities that are actually wired and configured in this
 * process. External ad platforms and messaging providers are not connected,
 * and this tool tells the model that explicitly so it never pretends to send,
 * publish or modify external accounts.
 */

export interface IntegrationStatusInputs {
  modelHealth: () => ModelHealthReport;
  webSearchConfigured: boolean;
  webSearchProvider: string;
  crmConfigured: boolean;
  tasksConfigured: boolean;
  memoryConfigured: boolean;
}

export interface IntegrationStatusReport {
  capabilities: Record<string, string>;
  unavailableActions: string[];
  notes: string[];
}

export function buildIntegrationStatus(
  inputs: IntegrationStatusInputs,
): IntegrationStatusReport {
  const pool = inputs.modelHealth();
  return {
    capabilities: {
      telegram_owner_chat: "configured",
      gemini_free_tier_pool: `configured (${pool.summary.available}/${pool.summary.inPool} models currently available, active: ${pool.activeModel ?? "none"})`,
      conversation_persistence: "configured (Supabase)",
      long_term_memory: inputs.memoryConfigured
        ? "configured (owner-scoped, explicit writes)"
        : "not configured",
      crm: inputs.crmConfigured
        ? "configured (companies, contacts, leads, notes, activity history)"
        : "not configured",
      website_research: "configured (public URL fetch + factual extraction)",
      web_search: inputs.webSearchConfigured
        ? `configured (${inputs.webSearchProvider})`
        : `not configured (no search API key; provider ${inputs.webSearchProvider} unavailable)`,
      background_tasks: inputs.tasksConfigured
        ? "configured (persistent Supabase queue with verification)"
        : "not configured",
      scheduled_jobs: inputs.tasksConfigured ? "configured" : "not configured",
    },
    unavailableActions: [
      "Sending emails, SMS, WhatsApp or Telegram messages to third parties",
      "Purchasing, billing or any financial commitment",
      "Creating or modifying Meta Ads campaigns/accounts",
      "Creating or modifying TikTok Ads campaigns/accounts",
      "Publishing social media posts or submitting web forms",
      "Destructive operations on external services",
    ],
    notes: [
      "Only the registered tools can touch real data. No external send, ad-account or payment tool exists in this backend.",
      "Owner approval is required before any financial commitment, destructive operation or sensitive external communication; ROYS can only prepare drafts/plans for the owner to send manually until an authorised integration is connected.",
    ],
  };
}

export function createIntegrationStatusTool(
  inputs: IntegrationStatusInputs,
): ToolDefinition {
  return {
    name: "get_integration_status",
    description:
      "Report which real capabilities and integrations are currently configured (model pool, persistence, CRM, research, web search, tasks) and which external actions are NOT available. Use this whenever the owner asks what you can do, whether an integration is connected, or asks you to send messages, run ads or make purchases; report the real status honestly.",
    parameters: z.object({}),
    execute: async () => JSON.stringify(buildIntegrationStatus(inputs)),
  };
}
