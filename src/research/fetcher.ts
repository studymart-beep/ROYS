import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { extractHtml } from "./extract.js";
import { ResearchError, type FetchedPage, type WebFetcher } from "./types.js";

/**
 * Safe public web fetcher.
 *
 * Protects the backend from SSRF: only http/https URLs on standard ports
 * without embedded credentials are allowed, hostnames are resolved and every
 * resolved address must be public, and redirects are followed manually with
 * the same validation applied to each hop. Response size, content type,
 * timeout and redirect count are all bounded.
 */

export interface SafeWebFetcherOptions {
  /** Injected fetch for tests. */
  fetchImpl?: typeof fetch;
  /** Injected DNS resolver for tests. */
  lookup?: (
    hostname: string,
  ) => Promise<Array<{ address: string; family: number }>>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  maxChars?: number;
  now?: () => Date;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 1_500_000;
const DEFAULT_MAX_REDIRECTS = 4;
const DEFAULT_MAX_CHARS = 30_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/plain",
]);

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true; // documentation
  if (a === 192 && b === 168) return true; // private
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // documentation
  if (a === 203 && b === 0 && c === 113) return true; // documentation
  if (a >= 224) return true; // multicast/reserved/broadcast
  return false;
}

function isBlockedIpv6(raw: string): boolean {
  const ip = raw.toLowerCase().split("%")[0] ?? "";
  if (ip === "::" || ip === "::1") return true;
  if (ip.startsWith("::ffff:")) return true; // IPv4-mapped (conservative)
  if (ip.startsWith("64:ff9b:")) return true; // NAT64
  if (ip.startsWith("2001:db8:")) return true; // documentation
  const firstGroup = Number.parseInt(ip.split(":")[0] ?? "", 16);
  if (Number.isFinite(firstGroup)) {
    if ((firstGroup & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
    if ((firstGroup & 0xffc0) === 0xfe80) return true; // link local fe80::/10
    if ((firstGroup & 0xff00) === 0xff00) return true; // multicast
  }
  return false;
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family === 6) return isBlockedIpv6(address);
  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "instance-data",
]);

export function validatePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ResearchError("invalid_url", "Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ResearchError(
      "invalid_url",
      "Only http and https URLs are allowed",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new ResearchError(
      "blocked_url",
      "URLs with embedded credentials are not allowed",
    );
  }
  if (url.href.length > 2048) {
    throw new ResearchError("invalid_url", "URL is too long");
  }
  if (url.port !== "" && url.port !== "80" && url.port !== "443") {
    throw new ResearchError(
      "blocked_url",
      "Only standard http/https ports are allowed",
    );
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (hostname.length === 0) {
    throw new ResearchError("invalid_url", "URL has no hostname");
  }
  const unbracketed =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  const family = isIP(unbracketed);
  if (family !== 0) {
    if (isBlockedAddress(unbracketed)) {
      throw new ResearchError(
        "blocked_url",
        "Private, loopback and reserved IP addresses are not allowed",
      );
    }
  } else {
    if (
      BLOCKED_HOSTNAMES.has(unbracketed) ||
      unbracketed.endsWith(".localhost") ||
      unbracketed.endsWith(".local") ||
      unbracketed.endsWith(".internal") ||
      unbracketed.endsWith(".home.arpa") ||
      !unbracketed.includes(".")
    ) {
      throw new ResearchError(
        "blocked_url",
        "Local and internal hostnames are not allowed",
      );
    }
  }
  return url;
}

async function readLimitedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const size = Number.parseInt(contentLength, 10);
    if (Number.isFinite(size) && size > maxBytes) {
      throw new ResearchError("response_too_large", "Web page is too large");
    }
  }
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new ResearchError("response_too_large", "Web page is too large");
    }
    return new TextDecoder("utf-8").decode(buffer);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel failure
        }
        throw new ResearchError("response_too_large", "Web page is too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

export function createSafeWebFetcher(
  options: SafeWebFetcherOptions = {},
): WebFetcher {
  const fetchImpl = options.fetchImpl ?? fetch;
  const lookup =
    options.lookup ??
    (async (hostname: string) =>
      dnsLookup(hostname, { all: true, verbatim: true }));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const now = options.now ?? (() => new Date());

  async function assertPublicHostname(url: URL): Promise<void> {
    const hostname = url.hostname
      .toLowerCase()
      .replace(/\.$/, "")
      .replace(/^\[|\]$/g, "");
    if (isIP(hostname) !== 0) {
      if (isBlockedAddress(hostname)) {
        throw new ResearchError(
          "blocked_url",
          "Private, loopback and reserved IP addresses are not allowed",
        );
      }
      return;
    }
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await lookup(hostname);
    } catch (error) {
      throw new ResearchError("dns_failed", "Could not resolve hostname", {
        cause: error,
      });
    }
    if (addresses.length === 0) {
      throw new ResearchError(
        "dns_failed",
        "Hostname resolved to no addresses",
      );
    }
    if (addresses.some((entry) => isBlockedAddress(entry.address))) {
      throw new ResearchError(
        "blocked_url",
        "Hostname resolves to a private or reserved address",
      );
    }
  }

  return {
    async fetchPage(rawUrl: string): Promise<FetchedPage> {
      const requestedUrl = validatePublicUrl(rawUrl);
      let currentUrl = requestedUrl;
      let response: Response | undefined;
      let redirects = 0;

      for (;;) {
        await assertPublicHostname(currentUrl);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        timeout.unref?.();
        try {
          response = await fetchImpl(currentUrl.href, {
            method: "GET",
            redirect: "manual",
            signal: controller.signal,
            headers: {
              Accept: "text/html, application/xhtml+xml, text/plain;q=0.9",
              "User-Agent": "ROYS-Research/1.0",
            },
          });
        } catch (error) {
          clearTimeout(timeout);
          if (
            error instanceof Error &&
            (error.name === "AbortError" || error.name === "TimeoutError")
          ) {
            throw new ResearchError("timeout", "Web page request timed out", {
              cause: error,
            });
          }
          throw new ResearchError("network", "Could not fetch web page", {
            cause: error,
          });
        }
        clearTimeout(timeout);

        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers.get("location");
          if (!location) {
            throw new ResearchError(
              "http_status",
              `Web page returned HTTP ${response.status}`,
              { status: response.status },
            );
          }
          redirects += 1;
          if (redirects > maxRedirects) {
            throw new ResearchError(
              "redirect_limit",
              "Too many redirects while fetching web page",
            );
          }
          let nextUrl: URL;
          try {
            nextUrl = validatePublicUrl(new URL(location, currentUrl).href);
          } catch (error) {
            if (error instanceof ResearchError) throw error;
            throw new ResearchError("invalid_url", "Invalid redirect URL");
          }
          currentUrl = nextUrl;
          continue;
        }
        break;
      }

      if (!response || response.status < 200 || response.status >= 300) {
        const status = response?.status ?? 0;
        throw new ResearchError(
          "http_status",
          `Web page returned HTTP ${status}`,
          { status },
        );
      }

      const rawContentType = response.headers.get("content-type") ?? "";
      const contentType = rawContentType.split(";")[0]!.trim().toLowerCase();
      if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
        throw new ResearchError(
          "unsupported_content_type",
          contentType.length > 0
            ? `Unsupported content type: ${contentType}`
            : "Response has no supported content type",
        );
      }

      const body = await readLimitedText(response, maxBytes);
      const extracted = extractHtml(
        body,
        currentUrl.href,
        contentType === "text/plain" ? { maxChars } : { maxChars },
      );
      if (contentType === "text/plain") {
        const text = body.slice(0, maxChars);
        return {
          ...extracted,
          title: null,
          description: null,
          text,
          headings: [],
          links: [],
          emails: [],
          phones: [],
          signals: {
            https: currentUrl.protocol === "https:",
            mobileViewport: false,
            metaDescription: false,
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
          truncated: body.length > maxChars,
          url: requestedUrl.href,
          finalUrl: currentUrl.href,
          status: response.status,
          contentType,
          htmlLength: body.length,
          fetchedAt: now().toISOString(),
        };
      }
      return {
        ...extracted,
        url: requestedUrl.href,
        finalUrl: currentUrl.href,
        status: response.status,
        contentType,
        htmlLength: body.length,
        fetchedAt: now().toISOString(),
      };
    },
  };
}
