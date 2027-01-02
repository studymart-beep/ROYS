/**
 * Deterministic normalisation helpers shared by CRM validation, duplicate
 * prevention and research-tool ingestion.
 */

const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeWebsite(value: string): string {
  const trimmed = value.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    throw new Error("website must use http or https");
  }
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("website must use http or https");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("website must not include credentials");
  }
  if (url.href.length > 2048) {
    throw new Error("website is too long");
  }
  url.hash = "";
  return url.href;
}

export function normalizeDomain(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0) throw new Error("domain must not be empty");
  const rawHost = /^https?:\/\//i.test(trimmed)
    ? new URL(trimmed).hostname.toLowerCase()
    : (trimmed.split("/")[0]?.split(":")[0] ?? "");
  const host = rawHost.replace(/^www\./, "").replace(/\.$/, "");
  if (host.length === 0 || host.length > 253) {
    throw new Error("invalid domain");
  }
  if (!HOSTNAME_PATTERN.test(host)) {
    throw new Error("invalid domain");
  }
  return host;
}

export function domainFromWebsite(website: string): string {
  return normalizeDomain(normalizeWebsite(website));
}

export function normalizeEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (
    email.length < 3 ||
    email.length > 320 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new Error("invalid email address");
  }
  return email;
}

export function normalizePhone(value: string): string {
  const trimmed = value.trim();
  const plus = trimmed.startsWith("+");
  const digits = trimmed.replace(/[^\d]/g, "");
  if (digits.length < 5 || digits.length > 20) {
    throw new Error("invalid phone number");
  }
  return `${plus ? "+" : ""}${digits}`;
}

export function normalizeSourceUrls(urls: string[]): string[] {
  if (urls.length > 20) throw new Error("too many source URLs (maximum 20)");
  const normalized: string[] = [];
  for (const raw of urls) {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("source URLs must use http or https");
    }
    url.hash = "";
    const href = url.href;
    if (href.length > 2048) throw new Error("source URL is too long");
    if (!normalized.includes(href)) normalized.push(href);
  }
  return normalized;
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}
