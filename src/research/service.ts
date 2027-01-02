import { createHash } from "node:crypto";
import { z } from "zod";
import {
  ResearchError,
  type ResearchService,
  type ResearchSourceRecord,
  type ResearchSourceStore,
  type WebFetcher,
  type WebSearchProvider,
} from "./types.js";

const ownerIdSchema = z.string().trim().min(1).max(128);
const urlSchema = z.string().trim().min(1).max(2048);
const searchQuerySchema = z.string().trim().min(1).max(400);
const searchLimitSchema = z.number().int().min(1).max(10).default(5);
const listQuerySchema = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

export interface ResearchServiceDeps {
  store: ResearchSourceStore;
  fetcher: WebFetcher;
  searchProvider: WebSearchProvider;
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "input"} ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid ${label}: ${issues}`);
  }
  return result.data;
}

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

function compactMetadata(
  value: Record<string, unknown>,
): Record<string, unknown> {
  try {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json, "utf8") <= 16_000) return value;
  } catch {
    // fall through to a minimal object
  }
  return { truncated: true };
}

export function createResearchService(
  deps: ResearchServiceDeps,
): ResearchService {
  return {
    async analyzeWebsite(ownerId, url) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const target = parseInput(urlSchema, url, "website URL");
      const page = await deps.fetcher.fetchPage(target);
      const sha256 = createHash("sha256")
        .update(page.text, "utf8")
        .digest("hex");
      const source = await deps.store.upsertSource(owner, {
        url: page.finalUrl,
        title: page.title,
        publisher: hostnameOf(page.finalUrl),
        retrievedAt: page.fetchedAt,
        httpStatus: page.status,
        contentSha256: sha256,
        excerpt: page.text.slice(0, 2000) || null,
        metadata: compactMetadata({
          kind: "website_analysis",
          requestedUrl: page.url,
          finalUrl: page.finalUrl,
          summary: page.description,
          contentSha256: sha256,
          signals: page.signals,
          emailCount: page.emails.length,
          phoneCount: page.phones.length,
          linkCount: page.links.length,
          wordCount: page.text.split(/\s+/).filter(Boolean).length,
        }),
      });
      return { page, source };
    },

    async searchWeb(ownerId, query, limit) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const parsedQuery = parseInput(searchQuerySchema, query, "search query");
      const parsedLimit = parseInput(
        searchLimitSchema,
        limit ?? 5,
        "search limit",
      );
      const results = await deps.searchProvider.search(
        parsedQuery,
        parsedLimit,
      );
      const retrievedAt = new Date().toISOString();
      const citations = [];
      for (const result of results) {
        const source = await deps.store.upsertSource(owner, {
          url: result.url,
          title: result.title || null,
          publisher: hostnameOf(result.url),
          retrievedAt,
          excerpt: result.content || null,
          metadata: compactMetadata({
            kind: "search_result",
            provider: deps.searchProvider.name,
          }),
        });
        citations.push({
          title: result.title,
          url: result.url,
          content: result.content,
          sourceId: source.id,
          retrievedAt: source.retrievedAt,
        });
      }
      return {
        provider: deps.searchProvider.name,
        query: parsedQuery,
        results: citations,
      };
    },

    async listSources(ownerId, input) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const parsed = parseInput(listQuerySchema, input ?? {}, "source query");
      return deps.store.listSources(owner, parsed);
    },

    status() {
      return {
        webSearchConfigured: deps.searchProvider.configured,
        webSearchProvider: deps.searchProvider.name,
      };
    },
  };
}

export function serializeResearchSource(
  source: ResearchSourceRecord,
): Record<string, unknown> {
  return {
    id: source.id,
    url: source.url,
    title: source.title,
    publisher: source.publisher,
    retrievedAt: source.retrievedAt,
    httpStatus: source.httpStatus,
    contentSha256: source.contentSha256,
    excerpt: source.excerpt,
    metadata: source.metadata,
  };
}

export { ResearchError };
