import { describe, expect, it, vi } from "vitest";
import {
  createToolRegistry,
  executeTool,
  type ToolContext,
} from "../src/ai/tools.js";
import { createLogger } from "../src/core/logger.js";
import { createSupabaseDatabase } from "../src/db/client.js";
import { createSupabaseResearchStore } from "../src/db/research-store.js";
import { extractHtml } from "../src/research/extract.js";
import {
  createSafeWebFetcher,
  isBlockedAddress,
  validatePublicUrl,
} from "../src/research/fetcher.js";
import {
  createTavilySearchProvider,
  createWebSearchProvider,
  TAVILY_SEARCH_ENDPOINT,
} from "../src/research/search.js";
import { createResearchService } from "../src/research/service.js";
import { createResearchTools } from "../src/research/tools.js";
import {
  ResearchError,
  type FetchedPage,
  type WebFetcher,
  type WebSearchProvider,
} from "../src/research/types.js";
import { createFakeSupabase } from "./helpers/fake-supabase.js";

const OWNER_A = "9000000001";
const OWNER_B = "999999999";
const CHAT_ID = 777;
const PUBLIC_ADDRESS = "93.184.216.34";

const fastRetry = {
  sleep: async () => {},
  random: () => 0,
  baseDelayMs: 1,
  maxDelayMs: 2,
};

function publicLookup(): Promise<Array<{ address: string; family: number }>> {
  return Promise.resolve([{ address: PUBLIC_ADDRESS, family: 4 }]);
}

function htmlResponse(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
  });
}

describe("HTML extraction", () => {
  it("extracts factual page fields, public contacts and marketing signals", () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Acme Roofing &amp; Repair</title>
          <meta name="description" content="Trusted local roofers in Leeds." />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <script>window.secret = "do not extract"; fbq('init', '1');</script>
          <style>.hidden { color: red }</style>
        </head>
        <body>
          <h1>Roof repairs you can trust</h1>
          <h2>Book a free survey</h2>
          <p>Call us on 0113 496 0000 or email <a href="mailto:Hello@AcmeRoofing.example">Hello@AcmeRoofing.example</a>.</p>
          <a href="/contact">Book an appointment</a>
          <a href="https://www.facebook.com/acmeroofing">Facebook</a>
          <a href="https://www.linkedin.com/company/acme-roofing">LinkedIn</a>
          <form action="/quote"><input name="email" /></form>
          <img src="https://www.facebook.com/tr?id=1" />
          <script src="https://www.googletagmanager.com/gtm.js?id=GTM-123"></script>
          <script src="https://analytics.tiktok.com/i18n/pixel/events.js"></script>
          <script>_linkedin_partner_id = "123";</script>
          <p>Hidden text must not appear.</p>
          <script>const hidden = "script text must not appear";</script>
        </body>
      </html>`;
    const page = extractHtml(html, "https://www.acmeroofing.example/");

    expect(page.title).toBe("Acme Roofing & Repair");
    expect(page.description).toBe("Trusted local roofers in Leeds.");
    expect(page.headings).toEqual([
      "Roof repairs you can trust",
      "Book a free survey",
    ]);
    expect(page.emails).toContain("hello@acmeroofing.example");
    expect(page.phones).toContain("0113 496 0000");
    expect(page.links).toContain("https://www.acmeroofing.example/contact");
    expect(page.links).toContain("https://www.facebook.com/acmeroofing");
    expect(page.text).toContain("Roof repairs you can trust");
    expect(page.text).not.toContain("script text must not appear");
    expect(page.text).not.toContain("do not extract");
    expect(page.text).not.toContain("color: red");
    expect(page.signals).toMatchObject({
      https: true,
      mobileViewport: true,
      metaDescription: true,
      hasForms: true,
      adPixels: {
        metaPixel: true,
        googleTag: true,
        tiktokPixel: true,
        linkedinInsight: true,
      },
    });
    expect(page.signals.socialLinks).toEqual(
      expect.arrayContaining([
        "https://www.facebook.com/acmeroofing",
        "https://www.linkedin.com/company/acme-roofing",
      ]),
    );
    expect(page.signals.callToActionSignals).toEqual(
      expect.arrayContaining(["Book an appointment"]),
    );
    expect(page.truncated).toBe(false);
  });

  it("keeps missing fields empty and truncates long text honestly", () => {
    const page = extractHtml(
      `<p>${"word ".repeat(50)}</p>`,
      "http://example.com",
      { maxChars: 40 },
    );
    expect(page.title).toBeNull();
    expect(page.description).toBeNull();
    expect(page.headings).toEqual([]);
    expect(page.text).toHaveLength(40);
    expect(page.truncated).toBe(true);
    expect(page.signals.https).toBe(false);
    expect(page.signals.adPixels).toEqual({
      metaPixel: false,
      googleTag: false,
      tiktokPixel: false,
      linkedinInsight: false,
    });
  });
});

describe("safe public URL validation and fetching", () => {
  it("blocks private, loopback, reserved, credentialed and non-standard URLs", () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fe80::1",
      "fc00::1",
      "::ffff:127.0.0.1",
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    expect(isBlockedAddress(PUBLIC_ADDRESS)).toBe(false);
    expect(isBlockedAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);

    for (const raw of [
      "file:///etc/passwd",
      "ftp://example.com/file",
      "https://user:pass@example.com/",
      "http://127.0.0.1/",
      "http://localhost/",
      "http://foo.localhost/",
      "http://service.internal/",
      "http://metadata.google.internal/",
      "http://intranet/",
      "http://[::1]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://example.com:8080/",
      "not a url",
    ]) {
      expect(() => validatePublicUrl(raw), raw).toThrow(ResearchError);
    }
    expect(validatePublicUrl("https://example.com/path").hostname).toBe(
      "example.com",
    );
  });

  it("fetches public HTML with bounded response handling and provenance", async () => {
    const fetchImpl = vi.fn(async () =>
      htmlResponse(
        "<html><head><title>Example</title></head><body>Hello</body></html>",
      ),
    );
    const fetcher = createSafeWebFetcher({
      fetchImpl,
      lookup: publicLookup,
      now: () => new Date("2027-01-02T10:00:00.000Z"),
    });

    const page = await fetcher.fetchPage("https://example.com/");
    expect(page).toMatchObject({
      url: "https://example.com/",
      finalUrl: "https://example.com/",
      status: 200,
      contentType: "text/html",
      title: "Example",
      fetchedAt: "2027-01-02T10:00:00.000Z",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://example.com/",
      expect.objectContaining({ method: "GET", redirect: "manual" }),
    );
  });

  it("supports plain text responses without HTML extraction", async () => {
    const fetcher = createSafeWebFetcher({
      fetchImpl: async () =>
        new Response("Plain body", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      lookup: publicLookup,
      maxChars: 5,
      now: () => new Date("2027-01-02T10:00:00.000Z"),
    });
    const page = await fetcher.fetchPage("https://example.com/plain");
    expect(page.text).toBe("Plain");
    expect(page.truncated).toBe(true);
    expect(page.title).toBeNull();
    expect(page.headings).toEqual([]);
    expect(page.signals.mobileViewport).toBe(false);
  });

  it("rejects hostnames that resolve to private addresses before fetching", async () => {
    const fetchImpl = vi.fn();
    const fetcher = createSafeWebFetcher({
      fetchImpl,
      lookup: async () => [{ address: "10.0.0.5", family: 4 }],
    });
    await expect(
      fetcher.fetchPage("https://internal.example.com/"),
    ).rejects.toMatchObject({ code: "blocked_url" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports DNS failures honestly", async () => {
    const fetcher = createSafeWebFetcher({
      fetchImpl: vi.fn(),
      lookup: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    await expect(
      fetcher.fetchPage("https://missing.example.com/"),
    ).rejects.toMatchObject({ code: "dns_failed" });
  });

  it("validates every redirect hop and enforces the redirect limit", async () => {
    const redirected = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://start.example.com/") {
        return new Response(null, {
          status: 301,
          headers: { location: "https://final.example.com/page" },
        });
      }
      return htmlResponse("<title>Final</title>");
    });
    const fetcher = createSafeWebFetcher({
      fetchImpl: redirected,
      lookup: publicLookup,
    });
    const page = await fetcher.fetchPage("https://start.example.com/");
    expect(page.finalUrl).toBe("https://final.example.com/page");
    expect(redirected).toHaveBeenCalledTimes(2);

    const toPrivate = vi.fn(async () =>
      htmlResponse("never", 200, { location: "http://127.0.0.1/admin" }),
    );
    const blockedFetcher = createSafeWebFetcher({
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/admin" },
        }),
      lookup: publicLookup,
    });
    await expect(
      blockedFetcher.fetchPage("https://public.example.com/"),
    ).rejects.toMatchObject({ code: "blocked_url" });
    expect(toPrivate).not.toHaveBeenCalled();

    let hops = 0;
    const loopFetcher = createSafeWebFetcher({
      fetchImpl: async () => {
        hops += 1;
        return new Response(null, {
          status: 302,
          headers: { location: `https://loop.example.com/${hops}` },
        });
      },
      lookup: publicLookup,
      maxRedirects: 2,
    });
    await expect(
      loopFetcher.fetchPage("https://loop.example.com/0"),
    ).rejects.toMatchObject({ code: "redirect_limit" });
    expect(hops).toBe(3);
  });

  it("enforces HTTP status, content type, size and timeout limits", async () => {
    const lookup = publicLookup;
    await expect(
      createSafeWebFetcher({
        fetchImpl: async () => htmlResponse("missing", 404),
        lookup,
      }).fetchPage("https://example.com/"),
    ).rejects.toMatchObject({ code: "http_status", status: 404 });

    await expect(
      createSafeWebFetcher({
        fetchImpl: async () =>
          new Response("%PDF", {
            status: 200,
            headers: { "content-type": "application/pdf" },
          }),
        lookup,
      }).fetchPage("https://example.com/file.pdf"),
    ).rejects.toMatchObject({ code: "unsupported_content_type" });

    await expect(
      createSafeWebFetcher({
        fetchImpl: async () =>
          htmlResponse("x", 200, { "content-length": "999999" }),
        lookup,
        maxBytes: 100,
      }).fetchPage("https://example.com/big"),
    ).rejects.toMatchObject({ code: "response_too_large" });

    await expect(
      createSafeWebFetcher({
        fetchImpl: async () => htmlResponse(`<p>${"x".repeat(200)}</p>`),
        lookup,
        maxBytes: 100,
      }).fetchPage("https://example.com/big"),
    ).rejects.toMatchObject({ code: "response_too_large" });

    await expect(
      createSafeWebFetcher({
        fetchImpl: async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          }),
        lookup,
        timeoutMs: 10,
      }).fetchPage("https://example.com/slow"),
    ).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("web search provider", () => {
  it("is honestly unconfigured without an API key", async () => {
    const provider = createWebSearchProvider({});
    expect(provider.configured).toBe(false);
    expect(provider.name).toBe("tavily");
    await expect(provider.search("roofers leeds", 5)).rejects.toMatchObject({
      code: "not_configured",
      message: expect.stringContaining("TAVILY_API_KEY"),
    });
  });

  it("calls Tavily with authorization and filters malformed results", async () => {
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.headers).toMatchObject({
          Authorization: "Bearer tvly-test-key",
          "Content-Type": "application/json",
        });
        expect(JSON.parse(String(init?.body))).toMatchObject({
          query: "roofers leeds",
          max_results: 2,
        });
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Acme Roofing",
                url: "https://acme.example/",
                content: "Roofing services",
              },
              {
                title: "Bad credentials URL",
                url: "https://user:pass@evil.example/",
                content: "skip",
              },
              { title: "Missing URL", content: "skip" },
              { url: "https://no-title.example/", content: "skip" },
              {
                title: "Second Result",
                url: "https://second.example/page#frag",
                content: "More info",
              },
              {
                title: "Third",
                url: "https://third.example/",
                content: "beyond limit",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    const provider = createTavilySearchProvider({
      apiKey: "tvly-test-key",
      fetchImpl,
    });
    const results = await provider.search("roofers leeds", 2);
    expect(fetchImpl).toHaveBeenCalledWith(
      TAVILY_SEARCH_ENDPOINT,
      expect.objectContaining({ method: "POST" }),
    );
    expect(results).toEqual([
      {
        title: "Acme Roofing",
        url: "https://acme.example/",
        content: "Roofing services",
      },
      {
        title: "Second Result",
        url: "https://second.example/page",
        content: "More info",
      },
    ]);
  });

  it("reports provider failures and invalid payloads", async () => {
    const failing = createTavilySearchProvider({
      apiKey: "tvly-test-key",
      fetchImpl: async () => new Response("error", { status: 401 }),
    });
    await expect(failing.search("query", 3)).rejects.toMatchObject({
      code: "search_failed",
      status: 401,
    });

    const invalidJson = createTavilySearchProvider({
      apiKey: "tvly-test-key",
      fetchImpl: async () => new Response("not json", { status: 200 }),
    });
    await expect(invalidJson.search("query", 3)).rejects.toMatchObject({
      code: "invalid_response",
    });

    const missingResults = createTavilySearchProvider({
      apiKey: "tvly-test-key",
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    await expect(missingResults.search("query", 3)).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});

describe("research service, provenance store and tools", () => {
  function samplePage(overrides: Partial<FetchedPage> = {}): FetchedPage {
    return {
      url: "https://acme.example/",
      finalUrl: "https://www.acme.example/",
      status: 200,
      contentType: "text/html",
      title: "Acme Example",
      description: "Example description",
      text: "Acme provides services. Contact hello@acme.example.",
      headings: ["Welcome"],
      links: ["https://www.acme.example/contact"],
      emails: ["hello@acme.example"],
      phones: [],
      signals: {
        https: true,
        mobileViewport: true,
        metaDescription: true,
        hasForms: false,
        socialLinks: [],
        callToActionSignals: [],
        adPixels: {
          metaPixel: false,
          googleTag: false,
          tiktokPixel: false,
          linkedinInsight: false,
        },
      },
      truncated: false,
      htmlLength: 200,
      fetchedAt: "2027-01-02T11:00:00.000Z",
      ...overrides,
    };
  }

  function setupResearch(
    options: {
      fetcher?: WebFetcher;
      searchProvider?: WebSearchProvider;
    } = {},
  ) {
    const fake = createFakeSupabase();
    const db = createSupabaseDatabase({
      url: "https://fake-project.supabase.co",
      serviceRoleKey: "sb_secret_synthetic_research_0123456789",
      fetchImpl: fake.fetch,
    });
    const store = createSupabaseResearchStore({ db, retry: fastRetry });
    const fetcher: WebFetcher = options.fetcher ?? {
      fetchPage: async () => samplePage(),
    };
    const searchProvider: WebSearchProvider = options.searchProvider ?? {
      name: "tavily",
      configured: true,
      search: async () => [
        {
          title: "Result One",
          url: "https://result-one.example/",
          content: "Snippet one",
        },
        {
          title: "Result Two",
          url: "https://result-two.example/",
          content: "Snippet two",
        },
      ],
    };
    const service = createResearchService({
      store,
      fetcher,
      searchProvider,
    });
    const logger = createLogger({ level: "error", write: () => {} });
    const registry = createToolRegistry(createResearchTools(service));
    const context: ToolContext = {
      logger,
      source: { ownerId: OWNER_A, chatId: CHAT_ID },
    };
    return { fake, db, store, service, registry, context, logger };
  }

  it("analyzes a website and persists source provenance idempotently per owner", async () => {
    const { service, fake } = setupResearch();
    const first = await service.analyzeWebsite(
      OWNER_A,
      "https://acme.example/",
    );
    expect(first.page.title).toBe("Acme Example");
    expect(first.source).toMatchObject({
      ownerId: OWNER_A,
      url: "https://www.acme.example/",
      title: "Acme Example",
      publisher: "acme.example",
      retrievedAt: "2027-01-02T11:00:00.000Z",
      httpStatus: 200,
    });
    expect(first.source.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.source.metadata).toMatchObject({
      kind: "website_analysis",
      requestedUrl: "https://acme.example/",
      finalUrl: "https://www.acme.example/",
      summary: "Example description",
    });

    const again = await service.analyzeWebsite(
      OWNER_A,
      "https://acme.example/",
    );
    expect(again.source.id).toBe(first.source.id);
    expect(fake.state.researchSources).toHaveLength(1);

    const otherOwner = await service.analyzeWebsite(
      OWNER_B,
      "https://acme.example/",
    );
    expect(otherOwner.source.id).not.toBe(first.source.id);
    expect(fake.state.researchSources).toHaveLength(2);

    const listedA = await service.listSources(OWNER_A);
    expect(listedA.map((item) => item.id)).toEqual([first.source.id]);
    const filtered = await service.listSources(OWNER_A, { query: "acme" });
    expect(filtered).toHaveLength(1);
    expect(await service.listSources(OWNER_A, { query: "missing" })).toEqual(
      [],
    );
  });

  it("stores search results as sources and reports honest unconfigured status", async () => {
    const configured = setupResearch();
    const response = await configured.service.searchWeb(
      OWNER_A,
      "roofers leeds",
      2,
    );
    expect(response.provider).toBe("tavily");
    expect(response.results).toHaveLength(2);
    expect(response.results[0]).toMatchObject({
      title: "Result One",
      url: "https://result-one.example/",
      content: "Snippet one",
    });
    expect(response.results[0]!.sourceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(configured.fake.state.researchSources).toHaveLength(2);
    expect(
      configured.fake.state.researchSources.map((row) => row.metadata),
    ).toEqual([
      expect.objectContaining({ kind: "search_result", provider: "tavily" }),
      expect.objectContaining({ kind: "search_result", provider: "tavily" }),
    ]);
    expect(configured.service.status()).toEqual({
      webSearchConfigured: true,
      webSearchProvider: "tavily",
    });

    const unconfigured = setupResearch({
      searchProvider: createWebSearchProvider({}),
    });
    await expect(
      unconfigured.service.searchWeb(OWNER_A, "roofers leeds"),
    ).rejects.toMatchObject({
      code: "not_configured",
      message: expect.stringContaining("no search results were invented"),
    });
    expect(unconfigured.fake.state.researchSources).toEqual([]);
    expect(unconfigured.service.status()).toEqual({
      webSearchConfigured: false,
      webSearchProvider: "tavily",
    });
  });

  it("exposes research tools with owner-scoped execution and honest search failure", async () => {
    const { registry, context, fake } = setupResearch();
    expect(registry.declarations().map((item) => item.name)).toEqual([
      "research_website",
      "search_web",
      "list_research_sources",
    ]);

    const website = await executeTool(
      registry,
      { name: "research_website", args: { url: "https://acme.example/" } },
      context,
    );
    expect(website.ok).toBe(true);
    const parsedWebsite = JSON.parse(website.output ?? "{}") as {
      source: { id: string };
      title: string;
      signals: { https: boolean };
      textTruncated: boolean;
    };
    expect(parsedWebsite.title).toBe("Acme Example");
    expect(parsedWebsite.signals.https).toBe(true);
    expect(parsedWebsite.textTruncated).toBe(false);

    const listed = await executeTool(
      registry,
      { name: "list_research_sources", args: {} },
      context,
    );
    expect(listed.ok).toBe(true);
    expect(JSON.parse(listed.output ?? "{}").count).toBe(1);

    const search = await executeTool(
      registry,
      { name: "search_web", args: { query: "roofers leeds" } },
      context,
    );
    expect(search.ok).toBe(true);
    expect(JSON.parse(search.output ?? "{}").count).toBe(2);

    const anonymous = await executeTool(
      registry,
      { name: "research_website", args: { url: "https://acme.example/" } },
      { logger: context.logger },
    );
    expect(anonymous.ok).toBe(false);
    expect(anonymous.error).toMatch(/owner context/);
    expect(fake.state.researchSources).toHaveLength(3);

    const unconfigured = setupResearch({
      searchProvider: createWebSearchProvider({}),
    });
    const failedSearch = await executeTool(
      unconfigured.registry,
      { name: "search_web", args: { query: "anything" } },
      unconfigured.context,
    );
    expect(failedSearch.ok).toBe(false);
    expect(failedSearch.error).toContain("TAVILY_API_KEY");
  });

  it("propagates fetch failures through the service without inventing sources", async () => {
    const failingFetcher: WebFetcher = {
      fetchPage: async () => {
        throw new ResearchError("http_status", "Web page returned HTTP 503", {
          status: 503,
        });
      },
    };
    const { service, fake } = setupResearch({ fetcher: failingFetcher });
    await expect(
      service.analyzeWebsite(OWNER_A, "https://down.example/"),
    ).rejects.toMatchObject({ code: "http_status", status: 503 });
    expect(fake.state.researchSources).toEqual([]);
  });
});
