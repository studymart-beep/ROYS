/**
 * Research subsystem types.
 *
 * Research is strictly evidence-based: every stored source records the real
 * URL that was retrieved and when. Search providers and page fetches are
 * pluggable so production requires real credentials/network while tests use
 * deterministic fakes.
 */

export class ResearchError extends Error {
  readonly code:
    | "invalid_url"
    | "blocked_url"
    | "timeout"
    | "network"
    | "dns_failed"
    | "http_status"
    | "unsupported_content_type"
    | "response_too_large"
    | "redirect_limit"
    | "not_configured"
    | "search_failed"
    | "invalid_response";

  readonly status?: number;

  constructor(
    code: ResearchError["code"],
    message: string,
    options: { status?: number; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : {});
    this.name = "ResearchError";
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
  }
}

export interface WebsiteSignals {
  https: boolean;
  mobileViewport: boolean;
  metaDescription: boolean;
  hasForms: boolean;
  socialLinks: string[];
  callToActionSignals: string[];
  adPixels: {
    metaPixel: boolean;
    googleTag: boolean;
    tiktokPixel: boolean;
    linkedinInsight: boolean;
  };
}

export interface ExtractedPage {
  title: string | null;
  description: string | null;
  text: string;
  headings: string[];
  links: string[];
  emails: string[];
  phones: string[];
  signals: WebsiteSignals;
  truncated: boolean;
}

export interface FetchedPage extends ExtractedPage {
  /** Requested URL (normalised). */
  url: string;
  /** URL after any validated redirects. */
  finalUrl: string;
  status: number;
  contentType: string;
  htmlLength: number;
  fetchedAt: string;
}

export interface WebFetcher {
  fetchPage(url: string): Promise<FetchedPage>;
}

export interface WebSearchResult {
  title: string;
  url: string;
  content: string;
}

export interface WebSearchProvider {
  readonly name: string;
  readonly configured: boolean;
  search(query: string, limit: number): Promise<WebSearchResult[]>;
}

export interface ResearchSourceRecord {
  id: string;
  ownerId: string;
  url: string;
  title: string | null;
  publisher: string | null;
  retrievedAt: string;
  httpStatus: number | null;
  contentSha256: string | null;
  excerpt: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface RecordResearchSourceInput {
  url: string;
  title?: string | null;
  publisher?: string | null;
  retrievedAt: string;
  httpStatus?: number | null;
  contentSha256?: string | null;
  excerpt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ListResearchSourcesQuery {
  query?: string;
  limit: number;
}

export interface ResearchSourceStore {
  upsertSource(
    ownerId: string,
    input: RecordResearchSourceInput,
  ): Promise<ResearchSourceRecord>;
  listSources(
    ownerId: string,
    query: ListResearchSourcesQuery,
  ): Promise<ResearchSourceRecord[]>;
}

export interface WebsiteAnalysisResult {
  page: FetchedPage;
  source: ResearchSourceRecord;
}

export interface WebSearchCitation extends WebSearchResult {
  sourceId: string;
  retrievedAt: string;
}

export interface WebSearchResponse {
  provider: string;
  query: string;
  results: WebSearchCitation[];
}

export interface ResearchStatus {
  webSearchConfigured: boolean;
  webSearchProvider: string;
}

export interface ResearchService {
  analyzeWebsite(ownerId: string, url: unknown): Promise<WebsiteAnalysisResult>;
  searchWeb(
    ownerId: string,
    query: unknown,
    limit?: unknown,
  ): Promise<WebSearchResponse>;
  listSources(
    ownerId: string,
    input?: unknown,
  ): Promise<ResearchSourceRecord[]>;
  status(): ResearchStatus;
}
