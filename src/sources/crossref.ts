import { Cancelled, getText, httpMode, RequestFailure } from "../net/http.js";
import { parseJson, reasonFor, record, requireSuccess } from "./response.js";

const crossref = "https://api.crossref.org";
let warnedAboutPublicPool = false;

export type Notice = {
  doi: string;
  title?: string;
  type: string;
  sources: string[];
  date?: string;
};

export type DiscoveryResult =
  | { status: "found" | "no known notice"; notices: Notice[]; reason?: never }
  | { status: "unresolved"; notices: []; reason: string };

function crossrefUrl(path: string, params: Record<string, string> = {}): URL {
  const url = new URL(path, crossref);
  url.search = new URLSearchParams(params).toString();
  const mailto = process.env.CROSSREF_MAILTO?.trim();
  if (mailto) {
    url.searchParams.set("mailto", mailto);
  } else if (httpMode() !== "replay" && !warnedAboutPublicPool) {
    console.warn("CROSSREF_MAILTO is empty. Using Crossref's lower-limit public pool.");
    warnedAboutPublicPool = true;
  }
  return url;
}

export async function getCrossrefWork(doi: string, signal?: AbortSignal, get = getText): Promise<Record<string, unknown> | undefined> {
  const url = crossrefUrl("/works/" + encodeURIComponent(doi.trim().toLowerCase()));
  const response = await get(url, { signal }).catch(error => {
    if (error instanceof RequestFailure && error.status === 404 && error.reason === "HTTP 404") return undefined;
    throw error;
  });
  if (!response) return;
  if (response.status === 404) return;
  requireSuccess(response);
  const work = record(parseJson(response).message);
  if (!work) throw new Error("response is missing message");
  return work;
}

export function workTitle(work?: Record<string, unknown>): string | undefined {
  const title = work?.title;
  return Array.isArray(title) ? title.find((value): value is string => typeof value === "string" && !!value.trim()) : undefined;
}

function updateDate(value: unknown): string | undefined {
  const updated = record(value);
  const dateParts = updated?.["date-parts"];
  if (Array.isArray(dateParts)) {
    const [parts] = dateParts;
    if (Array.isArray(parts) && parts.length >= 1 && parts.length <= 3 && parts.every(Number.isInteger)) {
      return parts.map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0")).join("-");
    }
  }
  const dateTime = updated?.["date-time"];
  if (typeof dateTime === "string") return /^\d{4}-\d{2}-\d{2}(?=T|$)/.exec(dateTime)?.[0];
}

function readNotices(body: Record<string, unknown>, originalDoi: string): Notice[] {
  const message = record(body.message);
  const items = message?.items;
  if (!Array.isArray(items)) throw new Error("response is missing message.items");
  const totalResults = message?.["total-results"];
  if (typeof totalResults === "number" && totalResults > items.length) {
    throw new Error("more notices than one page");
  }

  const notices = new Map<string, Omit<Notice, "sources"> & { sources: Set<string> }>();
  for (const item of items) {
    const work = record(item);
    const updates = work?.["update-to"];
    if (!Array.isArray(updates)) continue;

    const doi = work?.DOI;
    for (const value of updates) {
      const update = record(value);
      const targetDoi = update?.DOI;
      if (typeof targetDoi !== "string" || targetDoi.toLowerCase() !== originalDoi) continue;

      const type = update?.type;
      if (typeof doi !== "string" || !doi || typeof type !== "string" || !type) {
        throw new Error("matching notice is missing its DOI or type");
      }

      const key = JSON.stringify([doi.toLowerCase(), type]);
      const notice = notices.get(key) ?? { doi, title: workTitle(work), type, sources: new Set<string>() };
      const source = update?.source;
      if (typeof source === "string" && source) notice.sources.add(source);
      notice.date ??= updateDate(update?.updated);
      notices.set(key, notice);
    }
  }
  return [...notices.values()].map((notice) => ({ ...notice, sources: [...notice.sources].sort() }));
}

export async function discoverNotices(originalDoi: string, signal?: AbortSignal, get = getText): Promise<DiscoveryResult> {
  try {
    const doi = originalDoi.trim().toLowerCase();
    const url = crossrefUrl("/works", { filter: "updates:" + doi, rows: "100" });

    const response = await get(url, { signal });
    requireSuccess(response);
    const notices = readNotices(parseJson(response), doi);
    return { status: notices.length ? "found" : "no known notice", notices };
  } catch (error) {
    if (error instanceof Cancelled) throw error;
    return { status: "unresolved", reason: reasonFor(error), notices: [] };
  }
}
