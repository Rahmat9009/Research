import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { checkStop } from "../agent/stop.js";

export type Log = (event: string, fields?: Record<string, unknown>) => Promise<void>;

export async function traceCall<T>(log: Log | undefined, kind: "http" | "model", fields: Record<string, unknown>,
  signal: AbortSignal | undefined, call: () => Promise<T>, details: (value: T) => Record<string, unknown>,
  failure: (error: unknown) => Record<string, unknown> = () => ({})): Promise<T> {
  const callId = randomUUID();
  if (signal) checkStop(signal);
  await log?.(`${kind}_start`, { ...fields, callId });
  const started = performance.now();
  let result: Record<string, unknown> = {};
  try {
    if (signal) checkStop(signal);
    const value = await call();
    if (signal) checkStop(signal);
    result = { status: "succeeded", ...details(value) };
    return value;
  } catch (error) {
    result = { status: "failed", ...failure(error) };
    throw error;
  } finally {
    await log?.(`${kind}_finish`, { ...fields, ...result, callId, durationMs: Math.round(performance.now() - started),
      ...(signal?.aborted ? { status: "cancelled" } : {}) });
  }
}

export async function openTrace(root: string, signal: AbortSignal, directory = join(root, "traces")):
Promise<{ id: string; startedAt: string; path: string; log: Log }> {
  signal.throwIfAborted();
  await mkdir(directory, { recursive: true });
  const startedAt = new Date().toISOString();
  const id = `${startedAt.replace(/[:.]/g, "-")}-${randomUUID()}`;
  const path = join(directory, `${id}.jsonl`);
  const log: Log = async (event, fields) => {
    const diagnostic = event === "run_end" || event === "stop_requested" || event === "stale_lock_removed" ||
      ((event === "http_finish" || event === "model_finish") && fields?.status === "cancelled");
    if (!diagnostic) signal.throwIfAborted();
    appendFileSync(path, JSON.stringify({ time: new Date().toISOString(), event, ...fields }) + "\n");
  };
  return { id, startedAt, path, log };
}
