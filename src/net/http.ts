import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { checkStop } from "../agent/stop.js";
import { recordingsDirectory, userAgent } from "../config.js";
import { diskArchive, missingRecording, readHttpBody, sha256, type HttpEntry, type RunRecording } from "../recordings/index.js";
import { traceCall, type Log } from "../trace/index.js";

export { sha256 } from "../recordings/index.js";

const allowedOrigins = new Set(["https://api.crossref.org", "https://www.ebi.ac.uk", "https://api.keenable.ai"]);
const nextRequestAt = new Map<string, number>();
const requestIntervalMs = 1_000;
const maxRetries = 3;
const credentialNames = new Set([
  "mailto", "key", "apikey", "xapikey", "keenableapikey", "token", "accesstoken", "authorization",
  "proxyauthorization", "cookie", "password", "secret", "clientsecret", "crossrefapikey", "signature", "sig", "xgoogapikey",
  "apitoken", "oauthtoken", "sessiontoken", "sessionid", "credential", "credentials", "clientid",
]);

export type HttpMode = "live" | "replay";
type HttpEvent = { url: string; status: number | null; sha256: string | null; mode: HttpMode; fetchedAt?: string; reason?: string };
type CallTrace = { log: Log; realtime?: boolean };
const httpContext = new AsyncLocalStorage<{ mode: HttpMode; directory: string; trace: (event: HttpEvent) => Promise<void>;
  recorded: (url: string, hash: string) => Promise<void>; run?: RunRecording; keenableDisabled?: boolean; audit?: Log; calls?: CallTrace }>();

export function withHttpTrace<T>(mode: HttpMode, trace: (event: HttpEvent) => Promise<void>,
  recorded: (url: string, hash: string) => Promise<void>, run: () => Promise<T>, directory = recordingsDirectory(),
  recording?: RunRecording, audit?: Log, calls?: CallTrace): Promise<T> {
  return httpContext.run({ mode, directory, trace, recorded, run: recording, audit, calls }, run);
}

export function httpMode(): string {
  return httpContext.getStore()?.mode ?? process.env.AGENT_MODE ?? "live";
}

async function traceHttp(event: HttpEvent): Promise<void> {
  await httpContext.getStore()?.trace(event);
}

export function keenablePublic(): boolean {
  return httpContext.getStore()?.run?.manifest.keenablePublic ?? !process.env.KEENABLE_API_KEY?.trim();
}

export function keenableDisabled(): boolean { return !!httpContext.getStore()?.keenableDisabled; }

export function disableKeenable(): void {
  const scope = httpContext.getStore();
  if (scope) scope.keenableDisabled = true;
}

export async function traceReplayedModelInput(promptHash: string, prompt: string): Promise<void> {
  await httpContext.getStore()?.audit?.("model_input", { mode: "replay", promptHash, body: prompt });
}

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

export class RequestFailure extends Error {
  constructor(readonly reason: string, readonly status: number | null, replay = false) {
    super(replay ? `replayed failure: ${reason}` : reason);
  }
}

function ensureActive(signal?: AbortSignal): void {
  if (!signal) return;
  try { checkStop(signal); } catch (error) {
    if (signal.aborted) throw new Cancelled();
    throw error;
  }
}

function tracedRequest<T extends { status: number | null }>(method: string, url: string, signal: AbortSignal | undefined,
  call: (started: number) => Promise<T>): Promise<T> {
  return traceCall(httpContext.getStore()?.calls?.log, "http", { host: new URL(url).hostname, method, mode: httpMode() },
    signal, () => call(performance.now()), result => ({ status: result.status }),
    error => error instanceof RequestFailure ? { httpStatus: error.status, reason: error.reason } : {});
}

function isCredential(name: string): boolean {
  return credentialNames.has(name.toLowerCase().replace(/[-_]/g, ""));
}

function stripQueryCredentials(url: URL, secrets: Set<string>): void {
  url.hash = "";
  for (const name of new Set(url.searchParams.keys())) {
    if (!isCredential(name) && !/^(?:x-amz-|x-goog-)/i.test(name)) continue;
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

export function redact(text: string, secrets: Set<string>): string {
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

export function checkedProviderFetch(origin: string, signal: AbortSignal,
  preflight: (body: string) => void | Promise<void>, onStatus?: (status: number, retryDelayMs: number) => void,
  promptHash?: string, secrets = new Set<string>()): typeof fetch {
  return async (input, init) => {
    ensureActive(signal);
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== origin || url.username || url.password || request.method !== "POST") {
      throw new Error("request refused by the egress allowlist");
    }
    const safeUrl = new URL(url);
    // Provider endpoints do not need query parameters for trace identification.
    safeUrl.search = "";
    safeUrl.hash = "";
    const requestBody = await request.clone().text();
    await preflight(requestBody);
    const address = redact(safeUrl.href, secrets);
    const context = httpContext.getStore();
    await context?.audit?.("outbound_http", { mode: "live", method: "POST", url: address });
    await context?.audit?.("model_input", { mode: "live", url: address, promptHash, body: redact(requestBody, secrets) });
    return tracedRequest("POST", address, signal, async started => {
      let response: Response;
      try {
        ensureActive(signal);
        response = await fetch(request, { signal: AbortSignal.any([signal, request.signal]), redirect: "error" });
        onStatus?.(response.status, response.status === 429 ? await modelRetryDelay(response) : 0);
      } catch {
        ensureActive(signal);
        const reason = "provider request failed";
        await recordFailure({ kind: "http", method: "POST", url: address, fetchedAt: new Date().toISOString(), promptHash,
          status: null, reason, retry: false }, started);
        throw new RequestFailure(reason, null);
      }
      ensureActive(signal);
      const { status } = response;
      const fetchedAt = new Date().toISOString();
      if (!response.ok) {
        await recordFailure({ kind: "http", method: "POST", url: address, fetchedAt, promptHash, status,
          reason: `HTTP ${status}`, retry: false }, started);
      } else if (context?.run) {
        await recordSuccess({ kind: "http", method: "POST", url: address, fetchedAt, promptHash, status },
          response.clone(), secrets, signal, started);
      } else {
        await traceHttp({ url: address, status, sha256: null, mode: "live", fetchedAt });
      }
      return response;
    });
  };
}

function retryAfterMs(value: string | null): number {
  if (!value) return 0;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const delay = Number(value) * 1_000;
    return Number.isFinite(delay) ? delay : 0;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

async function modelRetryDelay(response: Response): Promise<number> {
  const headerMs = Number(response.headers.get("retry-after-ms") ?? 0);
  const headerDelay = Math.max(retryAfterMs(response.headers.get("retry-after")), Number.isFinite(headerMs) ? headerMs : 0);
  // Some providers include a retry delay in JSON when they omit Retry-After.
  if (headerDelay > 0) return headerDelay;
  const body = await response.clone().json().catch(() => undefined) as { error?: { details?: unknown } } | undefined;
  if (!Array.isArray(body?.error?.details)) return 0;
  const delays = body.error.details.map(detail => {
    if (!detail || typeof detail !== "object" || typeof detail["@type"] !== "string" ||
      !detail["@type"].endsWith("google.rpc.RetryInfo") || typeof detail.retryDelay !== "string") return 0;
    const matched = /^(\d+(?:\.\d+)?)s$/.exec(detail.retryDelay);
    const milliseconds = matched ? Number(matched[1]) * 1_000 : 0;
    return Number.isFinite(milliseconds) ? milliseconds : 0;
  });
  return Math.max(0, ...delays);
}

async function recordFailure(fields: Omit<Extract<HttpEntry, { outcome: "failure" }>, "outcome">, started: number): Promise<void> {
  const run = httpContext.getStore()?.run;
  const timing = fields.durationMs === undefined ? run?.liveTiming(started) : undefined;
  run?.append({ ...fields, ...timing, outcome: "failure" });
  await traceHttp({ url: fields.url, status: fields.status, sha256: null, mode: "live", reason: fields.reason, fetchedAt: fields.fetchedAt });
}

async function recordSuccess(fields: Omit<Extract<HttpEntry, { outcome: "success" }>, "outcome" | "bodyHash">, response: Response,
  secrets: Set<string>, signal: AbortSignal, started: number, timeout?: AbortSignal): Promise<TextResponse> {
  const context = httpContext.getStore();
  const archive = context?.run?.archive ?? diskArchive(context?.directory ?? recordingsDirectory());
  let body: string;
  try {
    body = redact(await response.text(), secrets);
  } catch {
    ensureActive(signal);
    const reason = timeout?.aborted ? "request timed out" : "response body unavailable";
    await recordFailure({ ...fields, reason, retry: false }, started);
    throw new RequestFailure(reason, fields.status);
  }
  const bodyHash = sha256(body);
  ensureActive(signal);
  const timing = context?.run?.liveTiming(started);
  let written: boolean;
  try {
    const type = response.headers.get("content-type");
    const contentType = type === null ? null : redact(type, secrets);
    written = await archive.writeOnce(`http/${bodyHash}.json`, JSON.stringify({ body, contentType }) + "\n", signal);
    if (!written) await readHttpBody(archive, bodyHash, signal);
  } catch {
    ensureActive(signal);
    await recordFailure({ ...fields, ...timing, reason: "could not save HTTP recording", retry: false }, started);
    throw new RequestFailure("could not save HTTP recording", fields.status);
  }
  ensureActive(signal);
  context?.run?.append({ ...fields, ...timing, outcome: "success", bodyHash });
  await traceHttp({ url: fields.url, status: fields.status, sha256: bodyHash, mode: "live", fetchedAt: fields.fetchedAt });
  if (written) await context?.recorded(fields.url, bodyHash);
  return { url: fields.url, status: fields.status, fetchedAt: fields.fetchedAt, body, sha256: bodyHash };
}

async function replayWait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  while (milliseconds > 0) {
    const interval = Math.min(milliseconds, 2_147_483_647);
    await wait(interval, undefined, { signal });
    milliseconds -= interval;
  }
}

export async function replayHttp(run: RunRecording, entry: HttpEntry, signal?: AbortSignal): Promise<TextResponse | undefined> {
  const context = httpContext.getStore();
  const timing = context?.calls?.realtime ? run.replayTiming(entry) : undefined;
  await replayWait(timing?.gapMs ?? 0, signal);
  const replayed = await tracedRequest(entry.method, entry.url, signal, async () => {
    await context?.audit?.("outbound_http", { mode: "replay", method: entry.method, url: entry.url });
    await replayWait(timing?.durationMs ?? 0, signal);
    ensureActive(signal);
    const reason = entry.outcome === "failure" ? `replayed failure: ${entry.reason}` : undefined;
    const sha256 = entry.outcome === "success" ? entry.bodyHash : null;
    await traceHttp({ url: entry.url, status: entry.status, fetchedAt: entry.fetchedAt, mode: "replay", sha256, reason });
    if (entry.outcome === "failure") return { status: entry.status };
    const { body } = await readHttpBody(run.archive, entry.bodyHash, signal ?? new AbortController().signal);
    return { url: entry.url, status: entry.status, fetchedAt: entry.fetchedAt, body, sha256: entry.bodyHash };
  });
  return replayed.body !== undefined ? replayed : undefined;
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
  const run = httpContext.getStore()?.run;
  const mode = httpMode();
  if (mode === "replay") {
    for (;;) {
      const entry = run?.nextHttp(safeUrl);
      if (!entry || !run) {
        await traceHttp({ url: safeUrl, status: null, sha256: null, mode, reason: "unresolved: not in recording" });
        throw missingRecording();
      }
      const result = await replayHttp(run, entry, signal);
      if (result) return result;
      if (entry.outcome === "failure" && !entry.retry) throw new RequestFailure(entry.reason, entry.status, true);
    }
  }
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
    const result = await tracedRequest("GET", safeUrl, signal, async started => {
      const timeout = AbortSignal.timeout(20_000);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response;
      await httpContext.getStore()?.audit?.("outbound_http", { mode: "live", method: "GET", url: safeUrl });
      try {
        ensureActive(signal);
        const pending = fetch(url, { method: "GET", headers: requestHeaders, signal: requestSignal, redirect: "manual" });
        nextRequestAt.set(host, performance.now() + requestIntervalMs);
        response = await pending;
      } catch {
        ensureActive(signal);
        const reason = timeout.aborted ? "request timed out" : "network request failed";
        await recordFailure({ kind: "http", method: "GET", url: safeUrl, status: null,
          fetchedAt: new Date().toISOString(), reason, retry: false }, started);
        throw new RequestFailure(reason, null);
      }
      ensureActive(signal);
      const { status } = response;
      const fields = { kind: "http", method: "GET", url: safeUrl, status, fetchedAt: new Date().toISOString() } as const;
      if (response.ok) return recordSuccess(fields, response, secrets, signal ?? new AbortController().signal, started, timeout);
      const retryable = status === 429 || (status >= 500 && status < 600);
      const retry = retryable && attempt < maxRetries;
      if (retryable) {
        const now = performance.now();
        const serverDelay = retryAfterMs(response.headers.get("Retry-After"));
        const backoff = retry ? requestIntervalMs * 2 ** attempt : 0;
        nextRequestAt.set(host, Math.max(nextRequestAt.get(host) ?? 0, now + serverDelay, now + backoff));
      }
      await recordFailure({ ...fields, reason: `HTTP ${status}`, retry }, started);
      void response.body?.cancel().catch(() => undefined);
      if (!retry) throw new RequestFailure(`HTTP ${status}`, status);
      return { status };
    });
    if ("body" in result) return result;
  }
}
