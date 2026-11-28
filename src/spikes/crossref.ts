import { mkdir, rename, rm, writeFile } from "node:fs/promises";

const originalDois = [
  "10.1038/s43247-024-01808-7",
  "10.1371/journal.pone.0340539",
  "10.1038/s41586-024-07219-0",
];

const fixtureDirectory = new URL("../../fixtures/crossref/", import.meta.url);
const headers = { "User-Agent": "research-crossref-spike/0.1.0" };
const requestIntervalMs = 1_000;
const maxRetries = 3;
let nextRequestAt = 0;

try {
  process.loadEnvFile();
} catch (error) {
  if (record(error)?.code !== "ENOENT") {
    console.error("Could not load .env. Using the inherited environment.");
  }
}

const mailto = process.env.CROSSREF_MAILTO?.trim();
if (!mailto) {
  console.warn("CROSSREF_MAILTO is empty. Using Crossref's lower-limit public pool.");
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function retryAfterMs(value: string | null): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

async function saveFixture(fixture: {
  requestedDoi: string;
  url: string;
  status: number;
  fetchedAt: string;
  body: unknown;
}): Promise<void> {
  const name = `${fixture.requestedDoi.replaceAll("/", "_")}.json`;
  const destination = new URL(name, fixtureDirectory);
  const temporary = new URL(`.${name}.${crypto.randomUUID()}.tmp`, fixtureDirectory);
  try {
    await mkdir(fixtureDirectory, { recursive: true });
    await writeFile(temporary, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
    await rename(temporary, destination);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new Error("could not save fixture");
  }
}

async function fetchUpdates(requestedDoi: string): Promise<unknown> {
  const url = new URL("https://api.crossref.org/works");
  url.searchParams.set("filter", `updates:${requestedDoi}`);
  url.searchParams.set("rows", "100");
  const fixtureUrl = url.href;
  if (mailto) url.searchParams.set("mailto", mailto);

  for (let attempt = 0; ; attempt++) {
    let wait = nextRequestAt - performance.now();
    while (wait > 0) {
      // Node timers cannot wait more than 2^31 - 1 milliseconds in one call.
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(Math.ceil(wait), 2_147_483_647)));
      wait = nextRequestAt - performance.now();
    }

    const signal = AbortSignal.timeout(15_000);
    nextRequestAt = performance.now() + requestIntervalMs;
    let response: Response;
    try {
      response = await fetch(url, { headers, signal, redirect: "manual" });
    } catch {
      throw new Error(signal.aborted ? "request timed out" : "network request failed");
    }

    const status = response.status;
    if (status === 200) {
      const fetchedAt = new Date().toISOString();
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new Error(signal.aborted ? "request timed out" : "response was not valid JSON");
      }
      await saveFixture({ requestedDoi, url: fixtureUrl, status, fetchedAt, body });
      return body;
    }

    const retryable = status === 429 || (status >= 500 && status < 600);
    const retryAt = performance.now() + retryAfterMs(response.headers.get("Retry-After"));
    let detail = await response.text().catch(() => "(response body unavailable)");
    if (mailto) {
      const encodedMailto = new URLSearchParams({ mailto }).toString().slice("mailto=".length);
      detail = detail.replaceAll(mailto, "[redacted]").replaceAll(encodedMailto, "[redacted]");
    }
    console.error("%s | HTTP %d | %j", requestedDoi, status, detail);
    if (!retryable || attempt === maxRetries) throw new Error(`HTTP ${status}`);

    const backoffMs = requestIntervalMs * 2 ** attempt;
    nextRequestAt = Math.max(retryAt, performance.now() + backoffMs);
  }
}

type Notice = {
  doi: string;
  title: string | undefined;
  type: string;
  sources: Set<string>;
  date: string | undefined;
};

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

function readNotices(body: unknown, originalDoi: string): Notice[] {
  const message = record(record(body)?.message);
  const items = message?.items;
  if (!Array.isArray(items)) throw new Error("response is missing message.items");
  const totalResults = message?.["total-results"];
  if (typeof totalResults === "number" && totalResults > items.length) {
    throw new Error("more notices than one page");
  }

  const originalKey = originalDoi.toLowerCase();
  const notices = new Map<string, Notice>();
  for (const item of items) {
    const work = record(item);
    const updates = work?.["update-to"];
    if (!Array.isArray(updates)) continue;

    const doi = work?.DOI;
    const title = work?.title;
    for (const value of updates) {
      const update = record(value);
      const targetDoi = update?.DOI;
      if (typeof targetDoi !== "string" || targetDoi.toLowerCase() !== originalKey) continue;

      const type = update?.type;
      if (typeof doi !== "string" || !doi || typeof type !== "string" || !type) {
        throw new Error("matching notice is missing its DOI or type");
      }

      const key = JSON.stringify([doi.toLowerCase(), type]);
      const notice = notices.get(key) ?? {
        doi,
        title: Array.isArray(title) ? title.find((part): part is string => typeof part === "string") : undefined,
        type,
        sources: new Set<string>(),
        date: undefined,
      };
      const source = update?.source;
      if (typeof source === "string" && source) notice.sources.add(source);
      notice.date ??= updateDate(update?.updated);
      notices.set(key, notice);
    }
  }
  return [...notices.values()];
}

for (const doi of originalDois) {
  try {
    const notices = readNotices(await fetchUpdates(doi), doi);
    for (const notice of notices) {
      const sources = [...notice.sources].sort().join(", ");
      console.log([doi, notice.doi, notice.type, sources, notice.date ?? ""].join(" | "));
    }
    console.log(`${doi} | ${notices.length ? "found" : "no known notice"}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unexpected error";
    console.log(`${doi} | unresolved: ${reason}`);
    process.exitCode = 1;
  }
}
