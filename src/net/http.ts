import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { userAgent } from "../config.js";

const allowedOrigins = new Set(["https://api.crossref.org", "https://www.ebi.ac.uk", "https://api.keenable.ai"]);
const recordingDirectory = new URL("../../recordings/http/", import.meta.url);
const nextRequestAt = new Map<string, number>();
const requestIntervalMs = 1_000;
const maxRetries = 3;
const credentialNames = new Set([
  "mailto", "key", "apikey", "xapikey", "keenableapikey", "token", "accesstoken", "authorization",
  "proxyauthorization", "cookie", "password", "secret", "clientsecret", "crossrefapikey",
]);

export type TextResponse = {
  url: string;
  status: number;
  fetchedAt: string;
  body: string;
  sha256: string;
};

type Options = { headers?: ConstructorParameters<typeof Headers>[0]; signal?: AbortSignal };

export class Cancelled extends Error {
  override name = "Cancelled";
  constructor() {
    super("Cancelled");
  }
}

function ensureActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Cancelled();
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isCredential(name: string): boolean {
  return credentialNames.has(name.toLowerCase().replace(/[-_]/g, ""));
}

function stripQueryCredentials(url: URL, secrets: Set<string>): void {
  url.hash = "";
  for (const name of new Set(url.searchParams.keys())) {
    if (!isCredential(name)) continue;
    for (const value of url.searchParams.getAll(name)) if (value) secrets.add(value);
    url.searchParams.delete(name);
  }
}

function recordingUrl(url: URL, secrets: Set<string>): string {
  const safe = new URL(url);
  stripQueryCredentials(safe, secrets);

  // Keenable's URL parameter contains the publisher URL, which can have credentials of its own.
  const target = safe.hostname === "api.keenable.ai" ? safe.searchParams.get("url") : null;
  if (target && URL.canParse(target)) {
    const nested = new URL(target);
    if (nested.username) secrets.add(nested.username);
    if (nested.password) secrets.add(nested.password);
    nested.username = "";
    nested.password = "";
    stripQueryCredentials(nested, secrets);
    if (nested.href !== target) safe.searchParams.set("url", nested.href);
  }
  return redact(safe.href, secrets);
}

function redact(text: string, secrets: Set<string>): string {
  const variants = new Set<string>();
  for (const secret of secrets) {
    variants.add(secret);
    variants.add(JSON.stringify(secret).slice(1, -1));
    variants.add(encodeURIComponent(secret));
    variants.add(new URLSearchParams({ value: secret }).toString().slice("value=".length));
  }
  for (const value of [...variants].sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(value, "[redacted]");
  }
  return text;
}

function retryAfterMs(value: string | null): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1_000;
    return Number.isFinite(delay) ? delay : 0;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

async function readRecording(file: URL, url: string, signal?: AbortSignal): Promise<TextResponse> {
  let text: string;
  try {
    text = await readFile(file, { encoding: "utf8", signal });
  } catch (error) {
    ensureActive(signal);
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error("not in recording");
    }
    throw new Error("could not read recording");
  }
  ensureActive(signal);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("invalid HTTP recording");
  }
  if (typeof value !== "object" || value === null || !("url" in value) || value.url !== url ||
      !("status" in value) || value.status !== 200 || !("fetchedAt" in value) ||
      typeof value.fetchedAt !== "string" || !Number.isFinite(Date.parse(value.fetchedAt)) ||
      !("body" in value) || typeof value.body !== "string" ||
      !("sha256" in value) || value.sha256 !== sha256(value.body)) {
    throw new Error("invalid HTTP recording");
  }
  return { url, status: value.status, fetchedAt: value.fetchedAt, body: value.body, sha256: value.sha256 };
}

async function saveRecording(file: URL, response: TextResponse, signal?: AbortSignal): Promise<void> {
  const temporary = new URL(randomUUID() + ".tmp", recordingDirectory);
  try {
    await mkdir(recordingDirectory, { recursive: true });
    ensureActive(signal);
    await writeFile(temporary, JSON.stringify(response, null, 2) + "\n", { flag: "wx", signal });
    ensureActive(signal);
    await rename(temporary, file);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
    ensureActive(signal);
    throw new Error("could not save HTTP recording");
  }
}

export async function getText(input: string | URL, { headers, signal }: Options = {}): Promise<TextResponse> {
  ensureActive(signal);
  const address = String(input);
  if (!URL.canParse(address)) throw new Error("request refused by the egress allowlist");
  const url = new URL(address);
  if (!allowedOrigins.has(url.origin) || url.username || url.password) {
    throw new Error("request refused by the egress allowlist");
  }

  let requestHeaders: Headers;
  try {
    requestHeaders = new Headers(headers);
  } catch {
    throw new Error("invalid request headers");
  }
  if (!requestHeaders.has("User-Agent")) requestHeaders.set("User-Agent", userAgent);
  const secrets = new Set<string>();
  for (const value of [process.env.CROSSREF_MAILTO, process.env.KEENABLE_API_KEY]) {
    if (value?.trim()) secrets.add(value.trim());
  }
  for (const [name, value] of requestHeaders) {
    if (!isCredential(name) || !value) continue;
    secrets.add(value);
    const credential = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value)?.[1];
    if (credential) secrets.add(credential);
  }
  const safeUrl = recordingUrl(url, secrets);
  const file = new URL(sha256("GET " + safeUrl) + ".json", recordingDirectory);
  const mode = process.env.AGENT_MODE ?? "live";
  if (mode === "replay") return readRecording(file, safeUrl, signal);
  if (mode !== "live") throw new Error("invalid AGENT_MODE");

  const host = url.hostname;
  for (let attempt = 0; ; attempt++) {
    for (;;) {
      const delay = (nextRequestAt.get(host) ?? 0) - performance.now();
      if (delay <= 0) break;
      try {
        await wait(Math.min(Math.ceil(delay), 2_147_483_647), undefined, { signal });
      } catch (error) {
        ensureActive(signal);
        throw error;
      }
    }
    ensureActive(signal);
    const timeout = AbortSignal.timeout(20_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      const pending = fetch(url, { method: "GET", headers: requestHeaders, signal: requestSignal, redirect: "manual" });
      nextRequestAt.set(host, performance.now() + requestIntervalMs);
      response = await pending;
    } catch {
      ensureActive(signal);
      throw new Error(timeout.aborted ? "request timed out" : "network request failed");
    }
    ensureActive(signal);
    const { status } = response;
    const fetchedAt = new Date().toISOString();
    const retryable = status === 429 || (status >= 500 && status < 600);
    if (retryable) {
      const now = performance.now();
      const serverDelay = retryAfterMs(response.headers.get("Retry-After"));
      const backoff = attempt < maxRetries ? requestIntervalMs * 2 ** attempt : 0;
      nextRequestAt.set(host, Math.max(nextRequestAt.get(host) ?? 0, now + serverDelay, now + backoff));
      if (attempt < maxRetries) {
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
    }

    let body: string;
    try {
      body = redact(await response.text(), secrets);
    } catch {
      ensureActive(signal);
      throw new Error(timeout.aborted ? "request timed out" : "response body unavailable");
    }
    ensureActive(signal);
    const result = { url: safeUrl, status, fetchedAt, body, sha256: sha256(body) };
    if (status === 200) await saveRecording(file, result, signal);
    ensureActive(signal);
    return result;
  }
}
