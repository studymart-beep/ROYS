import { z } from "zod";
import type { ToolContext, ToolDefinition } from "../ai/tools.js";
import { serializeResearchSource } from "./service.js";
import type { ResearchService } from "./types.js";

function requireOwner(context: ToolContext): string {
  const ownerId = context.source?.ownerId;
  if (typeof ownerId !== "string" || ownerId.length === 0) {
    throw new Error("Research tools require an authenticated owner context");
  }
  return ownerId;
}

export function createResearchTools(
  research: ResearchService,
): ToolDefinition[] {
  const websiteParameters = z.object({
    url: z.string().trim().min(1).max(2048),
  });

  const researchWebsiteTool: ToolDefinition<
    z.output<typeof websiteParameters>
  > = {
    name: "research_website",
    description:
      "Fetch a real public http(s) website and return factual extracted data: title, description, visible text, headings, links, publicly listed emails/phones and marketing-presence signals (mobile viewport, forms, social links, call-to-action text, detected ad pixels). The source URL and retrieval time are stored for provenance. Never invent data if the fetch fails; report the failure.",
    parameters: websiteParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const { page, source } = await research.analyzeWebsite(
        ownerId,
        input.url,
      );
      return JSON.stringify({
        source: serializeResearchSource(source),
        requestedUrl: page.url,
        finalUrl: page.finalUrl,
        httpStatus: page.status,
        contentType: page.contentType,
        title: page.title,
        description: page.description,
        headings: page.headings,
        text: page.text.slice(0, 12_000),
        textTruncated: page.truncated || page.text.length > 12_000,
        emails: page.emails,
        phones: page.phones,
        links: page.links.slice(0, 60),
        signals: page.signals,
        fetchedAt: page.fetchedAt,
      });
    },
  };

  const searchParameters = z.object({
    query: z.string().trim().min(1).max(400),
    limit: z.number().int().min(1).max(10).default(5),
  });

  const searchWebTool: ToolDefinition<z.output<typeof searchParameters>> = {
    name: "search_web",
    description:
      "Search the real web for businesses, websites or market information using the configured search provider. Returns real result titles, URLs and snippets and records each source. If web search is not configured the tool fails honestly - do not invent results.",
    parameters: searchParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const response = await research.searchWeb(
        ownerId,
        input.query,
        input.limit,
      );
      return JSON.stringify({
        provider: response.provider,
        query: response.query,
        count: response.results.length,
        results: response.results,
      });
    },
  };

  const listParameters = z.object({
    query: z.string().trim().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(50).default(20),
  });

  const listSourcesTool: ToolDefinition<z.output<typeof listParameters>> = {
    name: "list_research_sources",
    description:
      "List previously stored research sources with their URLs, titles, excerpts and retrieval timestamps. Optionally filter by query text.",
    parameters: listParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const sources = await research.listSources(ownerId, {
        ...(input.query !== undefined ? { query: input.query } : {}),
        limit: input.limit,
      });
      return JSON.stringify({
        count: sources.length,
        sources: sources.map(serializeResearchSource),
      });
    },
  };

  return [researchWebsiteTool, searchWebTool, listSourcesTool];
}
