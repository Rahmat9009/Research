import { setTimeout as wait } from "node:timers/promises";
import project from "../../package.json" with { type: "json" };
import { record, retryAfterMs, writeFixture } from "./support.js";

// These expectations are checks for this spike's four inputs.
const notices = [
  { doi: "10.1038/s43247-024-01899-2", expected: ["1.1", "0.8"] },
  { doi: "10.1371/journal.pone.0362566", expected: ["1 for IFA", "3 for CTS"] },
  { doi: "10.1038/s41586-025-09726-0", expected: [/retract/i] },
  { doi: "10.1038/s41586-024-07732-2", expected: [] },
];

const europePmc = "https://www.ebi.ac.uk/europepmc/webservices/rest/";
const allowedOrigins = new Set(["https://api.crossref.org", "https://www.ebi.ac.uk", "https://api.keenable.ai"]);
const fixtureDirectory = new URL("../../fixtures/notices/", import.meta.url);
const nextRequestAt = new Map<string, number>();
const requestIntervalMs = 1_000;
const maxRetries = 3;

try {
  process.loadEnvFile();
} catch (error) {
  if (record(error)?.code !== "ENOENT") {
    console.error("Could not load .env. Using the inherited environment.");
  }
}

const mailto = process.env.CROSSREF_MAILTO?.trim();
const keenableKey = process.env.KEENABLE_API_KEY?.trim();
let warnedAboutPublicPool = false;
let keenableDisabled = false;

type RetrievedBody = { url: string; status: number; fetchedAt: string; body: string };
type NoticeText = Omit<RetrievedBody, "body"> & {
  source: "europepmc" | "keenable";
  label: "full text" | "abstract only" | "page text";
  text: string;
};

class HttpError extends Error {
  constructor(readonly status: number, host: string) {
    super(status >= 300 && status < 400 ? host + " redirect refused" : host + " HTTP " + status);
  }
}

async function get(url: URL, headers: Record<string, string> = {}): Promise<RetrievedBody> {
  if (!allowedOrigins.has(url.origin) || url.username || url.password) {
    throw new Error("request refused by the egress allowlist");
  }

  const host = url.hostname;
  for (let attempt = 0; ; attempt++) {
    const startAt = nextRequestAt.get(host) ?? 0;
    for (let delay = startAt - performance.now(); delay > 0; delay = startAt - performance.now()) {
      await wait(Math.min(Math.ceil(delay), 2_147_483_647));
    }

    const signal = AbortSignal.timeout(20_000);
    nextRequestAt.set(host, performance.now() + requestIntervalMs);
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { "User-Agent": project.name + "/" + project.version, ...headers },
        signal,
        redirect: "manual",
      });
    } catch {
      throw new Error(host + (signal.aborted ? " request timed out" : " network request failed"));
    }

    const status = response.status;
    const fetchedAt = new Date().toISOString();
    if (response.ok) {
      try {
        return { url: url.href, status, fetchedAt, body: await response.text() };
      } catch {
        throw new Error(host + (signal.aborted ? " request timed out" : " response body unavailable"));
      }
    }

    const retryAt = performance.now() + retryAfterMs(response.headers.get("Retry-After"));
    await response.body?.cancel().catch(() => undefined);
    if (attempt === maxRetries || !(status === 429 || (status >= 500 && status < 600))) {
      throw new HttpError(status, host);
    }
    nextRequestAt.set(host, Math.max(retryAt, performance.now() + requestIntervalMs * 2 ** attempt));
  }
}

function parseJson(response: RetrievedBody): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(response.body);
  } catch {
    throw new Error(new URL(response.url).hostname + " returned invalid JSON");
  }
  const object = record(value);
  if (!object) throw new Error(new URL(response.url).hostname + " returned an unexpected JSON shape");
  return object;
}

function normalizeText(text: string): string {
  return text.normalize("NFKC").replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "").trim();
}

const blockTags = new Set([
  "article", "abstract", "body", "br", "div", "list-item", "p", "sec", "td", "th", "title", "tr",
]);

function stripMarkup(markup: string): string {
  const entities: Record<string, string> = { amp: "&", apos: "'", gt: ">", lt: "<", nbsp: " ", quot: '"' };
  return markup
    .replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^>[\]"']|"[^"]*"|'[^']*'|\[[\s\S]*?\])*>/gi, "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>|<\/?([\w:-]+)(?:[^<>"']|"[^"]*"|'[^']*')*>/g,
      (_token, literal: string | undefined, tag: string | undefined) => {
        if (literal !== undefined) return literal;
        return tag && blockTags.has(tag.toLowerCase()) ? " " : "";
      })
    .replace(/&(amp|apos|gt|lt|nbsp|quot|#\d+|#x[\da-f]+);/gi, (entity, name: string) => {
      const key = name.toLowerCase();
      if (!key.startsWith("#")) return entities[key];
      const hex = key.startsWith("#x");
      const codePoint = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
      return codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? String.fromCodePoint(codePoint) : entity;
    })
    .replace(/\s+/gu, " ");
}

function readable(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

function asNoticeText(
  { url, status, fetchedAt }: RetrievedBody,
  source: NoticeText["source"],
  label: NoticeText["label"],
  text: string,
): NoticeText {
  return { source, url, status, fetchedAt, label, text };
}

async function fromEuropePmc(doi: string): Promise<NoticeText | undefined> {
  const search = new URL("search", europePmc);
  search.searchParams.set("query", 'DOI:"' + doi + '"');
  search.searchParams.set("format", "json");
  search.searchParams.set("resultType", "core");
  const response = await get(search);
  const results = record(parseJson(response).resultList)?.result;
  if (!Array.isArray(results)) throw new Error("Europe PMC response is missing resultList.result");

  let abstract: string | undefined;
  let fullTextError: unknown;
  const checkedPmcids = new Set<string>();
  for (const value of results) {
    const item = record(value);
    if (!item || (typeof item.doi === "string" && item.doi.toLowerCase() !== doi.toLowerCase())) continue;
    if (!abstract && typeof item.abstractText === "string") {
      const text = normalizeText(stripMarkup(item.abstractText));
      if (readable(text)) abstract = text;
    }

    if (item.inEPMC !== "Y" || typeof item.pmcid !== "string" || !/^PMC\d+$/i.test(item.pmcid)) continue;
    const pmcid = item.pmcid.toUpperCase();
    if (checkedPmcids.has(pmcid)) continue;
    checkedPmcids.add(pmcid);
    try {
      const fullText = await get(new URL(pmcid + "/fullTextXML", europePmc));
      if (!/<article(?:\s|>)/i.test(fullText.body)) {
        throw new Error("Europe PMC returned an unexpected full-text XML document");
      }
      const text = normalizeText(stripMarkup(fullText.body));
      if (readable(text)) return asNoticeText(fullText, "europepmc", "full text", text);
    } catch (error) {
      if (!(error instanceof HttpError && (error.status === 404 || error.status === 410))) {
        fullTextError ??= error;
      }
    }
  }

  if (abstract) return asNoticeText(response, "europepmc", "abstract only", abstract);
  if (fullTextError) throw fullTextError;
}

function redact(text: string): string {
  for (const secret of [keenableKey, mailto]) {
    if (!secret) continue;
    const encoded = new URLSearchParams({ value: secret }).toString().slice("value=".length);
    for (const value of new Set([secret, normalizeText(secret), encodeURIComponent(secret), encoded])) {
      if (value) text = text.replaceAll(value, "[redacted]");
    }
  }
  return text;
}

function landingPage(value: unknown): URL | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
    return url;
  }
}

async function fromKeenable(doi: string): Promise<NoticeText | undefined> {
  if (keenableDisabled) throw new Error("Keenable disabled after HTTP 402");

  const crossref = new URL("https://api.crossref.org/works/" + doi);
  if (mailto) {
    crossref.searchParams.set("mailto", mailto);
  } else if (!warnedAboutPublicPool) {
    console.warn("CROSSREF_MAILTO is empty. Using Crossref's lower-limit public pool.");
    warnedAboutPublicPool = true;
  }

  let metadata: RetrievedBody;
  try {
    metadata = await get(crossref);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return;
    throw error;
  }
  const work = record(parseJson(metadata).message);
  if (!work) throw new Error("Crossref response is missing message");
  const primary = record(record(work.resource)?.primary);
  const landing = landingPage(primary?.URL) ?? landingPage(work.URL);
  if (!landing) return;

  const endpoint = new URL("https://api.keenable.ai/v1/fetch" + (keenableKey ? "" : "/public"));
  // Pass the landing URL as data. The process never requests the publisher's host.
  endpoint.searchParams.set("url", landing.href);
  const headers: Record<string, string> = keenableKey
    ? { "X-API-Key": keenableKey }
    : { "X-Keenable-Title": project.name };
  let page: RetrievedBody;
  try {
    page = await get(endpoint, headers);
  } catch (error) {
    if (error instanceof HttpError && error.status === 402) keenableDisabled = true;
    if (error instanceof HttpError && (error.status === 404 || error.status === 410)) return;
    throw error;
  }
  const content = parseJson(page).content;
  if (typeof content !== "string") return;
  const text = normalizeText(content);
  if (readable(text)) return asNoticeText(page, "keenable", "page text", text);
}

async function findText(doi: string): Promise<NoticeText | undefined> {
  const failures: string[] = [];
  for (const lookup of [fromEuropePmc, fromKeenable]) {
    try {
      const result = await lookup(doi);
      if (result) return result;
    } catch (error) {
      failures.push(error instanceof Error ? error.message : "unexpected lookup error");
    }
  }
  if (failures.length) throw new Error(failures.join(" / "));
}

for (const { doi, expected } of notices) {
  try {
    const result = await findText(doi);
    if (!result) {
      console.log([doi, "none", 0, "n/a", "-"].join(" | "));
      console.log(doi + " | no readable text");
      continue;
    }

    const text = redact(result.text);
    const name = doi.replaceAll("/", "_") + "." + result.source + ".json";
    await writeFixture(fixtureDirectory, name, { noticeDoi: doi, ...result, url: redact(result.url), text });
    const checkText = result.text.replace(/\s+/gu, " ");
    const found = expected.every((check) => typeof check === "string" ? checkText.includes(check) : check.test(checkText));
    console.log([doi, result.source, [...text].length, expected.length ? (found ? "yes" : "no") : "n/a", result.label].join(" | "));
    console.log(doi + " | text found");
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unexpected error";
    console.log([doi, "none", 0, "n/a", "-"].join(" | "));
    console.log(doi + " | unresolved: " + reason);
    process.exitCode = 1;
  }
}
