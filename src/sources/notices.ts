import { projectName } from "../config.js";
import { Cancelled, disableKeenable, getText, keenableDisabled, keenablePublic, RequestFailure, type TextResponse } from "../net/http.js";
import { getCrossrefWork, workTitle } from "./crossref.js";
import { parseJson, reasonFor, record, requireSuccess } from "./response.js";
import { articleText, matchableText, normalizeText, stripMarkup } from "./text.js";

const europePmc = "https://www.ebi.ac.uk/europepmc/webservices/rest/";
const unverified = "unverified: page may not be the notice";

type Source = "europepmc" | "keenable";
type Attempt = { source: Source; outcome: string };
type NoticeText = Pick<TextResponse, "url" | "fetchedAt" | "sha256"> & {
  source: Source;
  httpStatus: number;
  label: "full text" | "abstract only" | "page text";
  text: string;
};
type EuropePmcText = { fullText?: NoticeText; abstract?: NoticeText; fullTextFailure?: string };
export type NoticeTextResult =
  | (NoticeText & { status: "text found"; verification: "verified" | typeof unverified; attempts: Attempt[] })
  | { status: "no readable text"; attempts: Attempt[] }
  | { status: "unresolved"; reason: string; attempts: Attempt[] };

function readable(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

function noticeText(
  { url, status, fetchedAt, sha256 }: TextResponse,
  source: Source,
  label: NoticeText["label"],
  text: string,
): NoticeText {
  return { source, url, httpStatus: status, fetchedAt, sha256, label, text };
}

async function fromEuropePmc(doi: string, attempts: Attempt[], get: typeof getText, signal?: AbortSignal): Promise<EuropePmcText> {
  const search = new URL("search", europePmc);
  search.searchParams.set("query", 'DOI:"' + doi.replace(/["\\]/g, "\\$&") + '"');
  search.searchParams.set("format", "json");
  search.searchParams.set("resultType", "core");
  const response = await get(search, { signal });
  requireSuccess(response);
  const results = record(parseJson(response).resultList)?.result;
  if (!Array.isArray(results)) throw new Error("response is missing resultList.result");

  let abstract: string | undefined;
  let fullTextFailure: string | undefined;
  const checkedPmcids = new Set<string>();
  for (const value of results) {
    const item = record(value);
    if (!item || (typeof item.doi === "string" && item.doi.toLowerCase() !== doi)) continue;
    if (!abstract && typeof item.abstractText === "string") {
      const text = stripMarkup(item.abstractText);
      if (readable(text)) abstract = text;
    }

    if (item.inEPMC !== "Y" || typeof item.pmcid !== "string" || !/^PMC\d+$/i.test(item.pmcid)) continue;
    const pmcid = item.pmcid.toUpperCase();
    if (checkedPmcids.has(pmcid)) continue;
    checkedPmcids.add(pmcid);
    try {
      const fullText = await get(new URL(pmcid + "/fullTextXML", europePmc), { signal });
      requireSuccess(fullText);
      const text = articleText(fullText.body);
      if (readable(text)) return { fullText: noticeText(fullText, "europepmc", "full text", text) };
      attempts.push({ source: "europepmc", outcome: "no readable full text" });
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      const reason = reasonFor(error);
      attempts.push({ source: "europepmc", outcome: reason });
      if (reason !== "HTTP 404" && reason !== "HTTP 410") fullTextFailure ??= reason;
    }
  }

  return {
    abstract: abstract ? noticeText(response, "europepmc", "abstract only", abstract) : undefined,
    fullTextFailure,
  };
}

function landingPage(value: unknown): URL | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url;
}

async function fromKeenable(doi: string, get: typeof getText, signal?: AbortSignal): Promise<NoticeText | undefined> {
  if (keenableDisabled()) throw new Error("Keenable disabled after HTTP 402");

  const work = await getCrossrefWork(doi, signal, get);
  const primary = record(record(work?.resource)?.primary);
  const landing = landingPage(primary?.URL) ?? landingPage(work?.URL);
  if (!landing) return;

  const key = process.env.KEENABLE_API_KEY?.trim();
  const endpoint = new URL("https://api.keenable.ai/v1/fetch" + (keenablePublic() ? "/public" : ""));
  // Pass the publisher URL as data to Keenable.
  endpoint.searchParams.set("url", landing.href);
  const headers: Record<string, string> = key ? { "X-API-Key": key } : { "X-Keenable-Title": projectName };
  let page: TextResponse;
  try {
    page = await get(endpoint, { headers, signal });
  } catch (error) {
    if (error instanceof RequestFailure && error.reason === `HTTP ${error.status}`) {
      if (error.status === 402) disableKeenable();
      if (error.status === 404 || error.status === 410) return;
    }
    throw error;
  }
  if (page.status === 402) disableKeenable();
  if (page.status === 404 || page.status === 410) {
    // The remote page was unavailable, so the provider produced no text.
    return;
  }
  requireSuccess(page);

  const content = parseJson(page).content;
  if (typeof content !== "string") return;
  const text = normalizeText(content);
  if (readable(text)) return noticeText(page, "keenable", "page text", text);
}

export function linksNoticeToWork(text: string, originalDoi: string, title?: string): boolean {
  const normalized = matchableText(text);
  const doi = matchableText(originalDoi);
  if (doi) {
    const escaped = doi.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");
    if (new RegExp("(?<![\\p{L}\\p{N}])" + escaped + "(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}])", "u").test(normalized)) {
      return true;
    }
  }
  const normalizedTitle = title && matchableText(stripMarkup(title));
  return !!normalizedTitle && normalized.includes(normalizedTitle);
}

async function verifyText(text: string, originalDoi: string, get: typeof getText, signal?: AbortSignal): Promise<boolean> {
  if (linksNoticeToWork(text, originalDoi)) return true;
  try {
    const title = workTitle(await getCrossrefWork(originalDoi, signal, get));
    return linksNoticeToWork(text, originalDoi, title);
  } catch (error) {
    if (error instanceof Cancelled) throw error;
    return false;
  }
}

export async function fetchNoticeText(
  noticeDoi: string,
  originalDoi: string,
  signal?: AbortSignal,
  get = getText,
): Promise<NoticeTextResult> {
  const doi = noticeDoi.trim().toLowerCase();
  const attempts: Attempt[] = [];
  const failures: string[] = [];
  let result: NoticeText | undefined;
  let abstract: NoticeText | undefined;

  for (const source of ["europepmc", "keenable"] as const) {
    const previousCount = attempts.length;
    try {
      if (source === "europepmc") {
        const europePmcText = await fromEuropePmc(doi, attempts, get, signal);
        result = europePmcText.fullText;
        abstract = europePmcText.abstract;
        if (europePmcText.fullTextFailure) failures.push(europePmcText.fullTextFailure);
      } else {
        result = await fromKeenable(doi, get, signal);
      }
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      const reason = reasonFor(error);
      attempts.push({ source, outcome: reason });
      failures.push(reason);
      continue;
    }
    if (result) break;
    if (attempts.length === previousCount) {
      attempts.push({ source, outcome: source === "europepmc" ? "no readable full text" : "no readable text" });
    }
  }

  result ??= abstract;
  if (result) {
    attempts.push({ source: result.source, outcome: "text found" });
    const verification = await verifyText(result.text, originalDoi, get, signal) ? "verified" : unverified;
    return { ...result, status: "text found", verification, attempts };
  }
  if (failures.length) {
    const reason = failures.includes("not in recording") ? "not in recording" : failures.join(" / ");
    return { status: "unresolved", reason, attempts };
  }
  return { status: "no readable text", attempts };
}
