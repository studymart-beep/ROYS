import type { ExtractedPage, WebsiteSignals } from "./types.js";

/**
 * Lightweight, dependency-free HTML content extraction.
 *
 * This is not a full browser or DOM parser; it extracts the factual fields
 * needed for business research (title, description, visible text, headings,
 * public links, publicly visible contact details and marketing-presence
 * markers). It never fabricates values: missing data stays null/empty.
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  hellip: "...",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
  copy: "(c)",
  reg: "(R)",
  trade: "(TM)",
};

export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi,
    (match, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (entity.startsWith("#")) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    },
  );
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, " "));
}

function parseAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern =
    /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(tag)) !== null) {
    const name = match[1]!.toLowerCase();
    const raw = match[2] ?? match[3] ?? match[4] ?? "";
    attributes[name] = decodeHtmlEntities(raw);
  }
  return attributes;
}

function metaTags(html: string): Array<Record<string, string>> {
  const tags: Array<Record<string, string>> = [];
  const pattern = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    tags.push(parseAttributes(match[0]));
  }
  return tags;
}

function absoluteHttpUrl(href: string, baseUrl: string): string | null {
  const value = href.trim();
  if (value.length === 0 || value.startsWith("#")) return null;
  if (/^(?:javascript|mailto|tel|data|sms|whatsapp):/i.test(value)) {
    return value;
  }
  try {
    const url = new URL(value, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    const hrefValue = url.href;
    return hrefValue.length <= 2048 ? hrefValue : null;
  } catch {
    return null;
  }
}

function extractTitle(html: string): string | null {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return null;
  const title = collapseWhitespace(stripTags(match[1] ?? ""));
  return title.length > 0 ? title.slice(0, 500) : null;
}

function extractDescription(
  metas: Array<Record<string, string>>,
): string | null {
  const preferred = [
    metas.find((meta) => meta.name?.toLowerCase() === "description"),
    metas.find((meta) => meta.property?.toLowerCase() === "og:description"),
    metas.find((meta) => meta.name?.toLowerCase() === "twitter:description"),
  ];
  for (const meta of preferred) {
    if (meta?.content) {
      const description = collapseWhitespace(meta.content);
      if (description.length > 0) return description.slice(0, 2000);
    }
  }
  return null;
}

function extractHeadings(html: string): string[] {
  const headings: string[] = [];
  const pattern = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null && headings.length < 30) {
    const heading = collapseWhitespace(stripTags(match[1] ?? ""));
    if (heading.length > 0) headings.push(heading.slice(0, 300));
  }
  return [...new Set(headings)];
}

function extractLinksAndContacts(
  html: string,
  baseUrl: string,
): { links: string[]; emails: string[]; phones: string[]; cta: string[] } {
  const links: string[] = [];
  const emails: string[] = [];
  const phones: string[] = [];
  const cta: string[] = [];
  const linkPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const ctaPattern =
    /\b(book|booking|appointment|schedule|contact|call|quote|consultation|reserve|reservation|get started|enquir|inquir|demo|estimate)\w*/i;
  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(html)) !== null) {
    const attributes = parseAttributes(match[1] ?? "");
    const href = attributes.href ?? "";
    const text = collapseWhitespace(stripTags(match[2] ?? ""));
    if (text.length > 0 && ctaPattern.test(text) && cta.length < 20) {
      const signal = text.slice(0, 120);
      if (!cta.includes(signal)) cta.push(signal);
    }
    if (/^mailto:/i.test(href)) {
      const email = decodeURIComponent(href.slice(7).split("?")[0] ?? "")
        .trim()
        .toLowerCase();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && !emails.includes(email)) {
        if (emails.length < 20) emails.push(email);
      }
    }
    if (/^tel:/i.test(href)) {
      const phone = decodeURIComponent(href.slice(4)).trim();
      if (phone.length >= 3 && phone.length <= 60 && !phones.includes(phone)) {
        if (phones.length < 20) phones.push(phone);
      }
    }
    const resolved = absoluteHttpUrl(href, baseUrl);
    if (resolved && /^https?:/i.test(resolved) && links.length < 200) {
      if (!links.includes(resolved)) links.push(resolved);
    }
  }
  return { links, emails, phones, cta };
}

function extractVisibleText(html: string): string {
  const withoutNonContent = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, " ");
  const withBreaks = withoutNonContent
    .replace(
      /<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi,
      "\n",
    )
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(withBreaks)
    .split(/\r?\n/)
    .map((line) => collapseWhitespace(line))
    .filter((line) => line.length > 0)
    .join("\n");
}

function extractVisibleEmails(text: string): string[] {
  const found: string[] = [];
  const pattern = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null && found.length < 20) {
    const email = match[0].toLowerCase();
    if (/\.(?:png|jpe?g|gif|webp|svg|css|js)$/i.test(email)) continue;
    if (!found.includes(email)) found.push(email);
  }
  return found;
}

function extractVisiblePhones(text: string): string[] {
  const found: string[] = [];
  const pattern =
    /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?)?\d{3,4}[\s.-]\d{3,4}(?:[\s.-]\d{3,4})?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null && found.length < 20) {
    const phone = match[0].trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(phone)) continue;
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 7 || digits.length > 15) continue;
    if (!found.includes(phone)) found.push(phone);
  }
  return found;
}

function detectSignals(
  html: string,
  baseUrl: string,
  metas: Array<Record<string, string>>,
  links: string[],
  cta: string[],
  description: string | null,
): WebsiteSignals {
  const lower = html.toLowerCase();
  const socialHosts = [
    "facebook.com",
    "instagram.com",
    "linkedin.com",
    "tiktok.com",
    "twitter.com",
    "x.com",
    "youtube.com",
    "pinterest.com",
  ];
  const socialLinks: string[] = [];
  for (const link of links) {
    try {
      const host = new URL(link).hostname.toLowerCase().replace(/^www\./, "");
      if (
        socialHosts.some(
          (domain) => host === domain || host.endsWith(`.${domain}`),
        ) &&
        !socialLinks.includes(link) &&
        socialLinks.length < 20
      ) {
        socialLinks.push(link);
      }
    } catch {
      // ignore malformed links (already filtered)
    }
  }
  const protocol = (() => {
    try {
      return new URL(baseUrl).protocol === "https:";
    } catch {
      return false;
    }
  })();

  return {
    https: protocol,
    mobileViewport: metas.some(
      (meta) =>
        meta.name?.toLowerCase() === "viewport" && Boolean(meta.content),
    ),
    metaDescription: description !== null,
    hasForms: /<form\b/i.test(html),
    socialLinks,
    callToActionSignals: cta,
    adPixels: {
      metaPixel: /connect\.facebook\.net|fbq\s*\(|facebook\.com\/tr/i.test(
        html,
      ),
      googleTag:
        /googletagmanager\.com\/gtag\/js|gtag\s*\(|google-analytics\.com\/analytics\.js|gtag\/js\?id=googletagmanager/i.test(
          lower,
        ) || /googletagmanager\.com\/gtm\.js/i.test(lower),
      tiktokPixel: /analytics\.tiktok\.com|ttq\.(?:load|page|track)\s*\(/i.test(
        html,
      ),
      linkedinInsight: /snap\.licdn\.com|_linkedin_partner_id/i.test(html),
    },
  };
}

export interface ExtractHtmlOptions {
  maxChars?: number;
}

export function extractHtml(
  html: string,
  baseUrl: string,
  options: ExtractHtmlOptions = {},
): ExtractedPage {
  const maxChars = options.maxChars ?? 30_000;
  const metas = metaTags(html);
  const title = extractTitle(html);
  const description = extractDescription(metas);
  const headings = extractHeadings(html);
  const { links, emails, phones, cta } = extractLinksAndContacts(html, baseUrl);
  const fullText = extractVisibleText(html);
  const visibleEmails = extractVisibleEmails(fullText);
  const mergedEmails = [...emails];
  for (const email of visibleEmails) {
    if (!mergedEmails.includes(email) && mergedEmails.length < 20) {
      mergedEmails.push(email);
    }
  }
  const mergedPhones = [...phones];
  for (const phone of extractVisiblePhones(fullText)) {
    if (!mergedPhones.includes(phone) && mergedPhones.length < 20) {
      mergedPhones.push(phone);
    }
  }
  const truncated = fullText.length > maxChars;
  const text = truncated ? fullText.slice(0, maxChars) : fullText;
  const signals = detectSignals(html, baseUrl, metas, links, cta, description);
  return {
    title,
    description,
    text,
    headings,
    links,
    emails: mergedEmails,
    phones: mergedPhones,
    signals,
    truncated,
  };
}
