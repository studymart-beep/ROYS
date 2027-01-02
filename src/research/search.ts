import {
  ResearchError,
  type WebSearchProvider,
  type WebSearchResult,
} from "./types.js";

/**
 * Real web search provider integration.
 *
 * Tavily is the first supported provider and requires TAVILY_API_KEY. When no
 * key is configured the provider stays honestly unconfigured: search attempts
 * fail with a clear message instead of returning fake results.
 */

export const TAVILY_SEARCH_ENDPOINT = "https://api.tavily.com/search";
const DEFAULT_TIMEOUT_MS = 20_000;

export interface TavilySearchProviderOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function sanitizeResultUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username !== "" || url.password !== "") return null;
    if (url.href.length > 2048) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export function createTavilySearchProvider(
  options: TavilySearchProviderOptions,
): WebSearchProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const apiKey = options.apiKey.trim();

  return {
    name: "tavily",
    configured: true,
    async search(query: string, limit: number): Promise<WebSearchResult[]> {
      const trimmed = query.trim();
      if (trimmed.length === 0) {
        throw new ResearchError("invalid_url", "Search query is empty");
      }
      const maxResults = Math.max(1, Math.min(10, Math.trunc(limit)));
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      timeout.unref?.();
      let response: Response;
      try {
        response = await fetchImpl(TAVILY_SEARCH_ENDPOINT, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: trimmed,
            max_results: maxResults,
            search_depth: "basic",
            include_answer: false,
            include_raw_content: false,
          }),
          signal: controller.signal,
        });
      } catch (error) {
        if (
          error instanceof Error &&
          (error.name === "AbortError" || error.name === "TimeoutError")
        ) {
          throw new ResearchError("timeout", "Web search request timed out", {
            cause: error,
          });
        }
        throw new ResearchError(
          "network",
          "Could not reach the web search provider",
          {
            cause: error,
          },
        );
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        throw new ResearchError(
          "search_failed",
          `Web search provider returned HTTP ${response.status}`,
          { status: response.status },
        );
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new ResearchError(
          "invalid_response",
          "Web search provider returned invalid JSON",
        );
      }
      if (
        typeof payload !== "object" ||
        payload === null ||
        !Array.isArray((payload as { results?: unknown }).results)
      ) {
        throw new ResearchError(
          "invalid_response",
          "Web search provider response is missing results",
        );
      }
      const results: WebSearchResult[] = [];
      for (const item of (payload as { results: unknown[] }).results) {
        if (results.length >= maxResults) break;
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        if (
          typeof record.url !== "string" ||
          typeof record.title !== "string"
        ) {
          continue;
        }
        const url = sanitizeResultUrl(record.url);
        if (!url) continue;
        results.push({
          title: record.title.trim().slice(0, 500),
          url,
          content:
            typeof record.content === "string"
              ? record.content.trim().slice(0, 2000)
              : "",
        });
      }
      return results;
    },
  };
}

export function createUnconfiguredSearchProvider(): WebSearchProvider {
  return {
    name: "tavily",
    configured: false,
    async search(): Promise<WebSearchResult[]> {
      throw new ResearchError(
        "not_configured",
        "Web search is not configured. Add TAVILY_API_KEY to enable real web search; no search results were invented.",
      );
    },
  };
}

export function createWebSearchProvider(options: {
  tavilyApiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): WebSearchProvider {
  const key = options.tavilyApiKey?.trim();
  if (!key) return createUnconfiguredSearchProvider();
  return createTavilySearchProvider({
    apiKey: key,
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
    ...(options.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
  });
}
