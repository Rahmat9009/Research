import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicWriteOnce, missing } from "../workspace/files.js";

export const sha256 = (body: string | Uint8Array): string => createHash("sha256").update(body).digest("hex");
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const runIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
export const providerSchema = z.enum(["openai", "anthropic", "google"]);
export const modelNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/);
const model = z.object({ provider: providerSchema, name: modelNameSchema });
const tokens = z.number().int().nonnegative();
export const modelUsageSchema = z.object({ inputTokens: tokens, outputTokens: tokens, totalTokens: tokens.optional() });

const http = z.object({ kind: z.literal("http"), method: z.enum(["GET", "POST"]), url: z.url(),
  fetchedAt: z.iso.datetime(), promptHash: hash.optional(),
  durationMs: z.number().int().nonnegative().optional(), gapMs: z.number().int().nonnegative().optional() });
const httpEntry = z.discriminatedUnion("outcome", [
  http.extend({ outcome: z.literal("success"), status: z.number().int().min(200).max(299), bodyHash: hash }),
  http.extend({ outcome: z.literal("failure"), status: z.number().int().nullable(), reason: z.string().min(1), retry: z.boolean() }),
]);
const modelCall = z.object({ kind: z.literal("model"), promptHash: hash });
const modelEntry = z.discriminatedUnion("outcome", [
  modelCall.extend({ outcome: z.literal("success"), costUsd: z.number().nonnegative(), usage: modelUsageSchema, stop: z.literal("budget exceeded").optional() }),
  modelCall.extend({ outcome: z.literal("failure"), reason: z.string().min(1), httpStatus: z.number().int().optional() }),
]);
const manifestSchema = z.object({ version: z.literal(1), id: runIdSchema, startedAt: z.iso.datetime(),
  traceFile: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\.jsonl$/), keenablePublic: z.boolean(), model: model.optional(),
  startupError: z.string().optional(), entries: z.array(z.union([httpEntry, modelEntry])),
  trap: z.object({ rulesVersion: z.number().int().optional(), modelIssue: z.string().optional(),
    inputs: z.array(z.object({ path: z.string(), hash: hash.nullable() })) }).optional(),
});

export type HttpEntry = z.infer<typeof httpEntry>;
export type ModelEntry = z.infer<typeof modelEntry>;
export type Manifest = z.infer<typeof manifestSchema>;
export const httpBodySchema = z.strictObject({ body: z.string(), contentType: z.string().nullable() });
type HttpBody = z.infer<typeof httpBodySchema>;
export type RecordingArchive = {
  read(path: string, signal: AbortSignal): Promise<string>;
  writeOnce(path: string, text: string, signal: AbortSignal): Promise<boolean>;
  runs(): Promise<string[]>;
};

export function diskArchive(directory: string): RecordingArchive {
  return {
    read: (path, signal) => readFile(join(directory, path), { encoding: "utf8", signal }),
    writeOnce: (path, text, signal) => atomicWriteOnce(join(directory, path), text, signal),
    async runs() {
      const files = await readdir(join(directory, "runs"), { withFileTypes: true }).catch(error => {
        if (missing(error)) return [];
        throw error;
      });
      return files.filter(file => file.isFile() && file.name.endsWith(".json"))
        .map(file => file.name.slice(0, -5)).filter(id => runIdSchema.safeParse(id).success);
    },
  };
}

export function missingRecording(): Error {
  return new Error("unresolved: not in recording");
}

export async function loadManifest(archive: RecordingArchive, runId: string | undefined, signal: AbortSignal): Promise<Manifest> {
  if (runId !== undefined && !runIdSchema.safeParse(runId).success) throw new Error("Invalid run ID");
  const load = async (id: string) => {
    try {
      const manifest = manifestSchema.parse(JSON.parse(await archive.read(`runs/${id}.json`, signal)));
      if (manifest.id !== id || manifest.traceFile !== `${id}.jsonl`) throw new Error();
      return manifest;
    } catch (error) {
      signal.throwIfAborted();
      if (missing(error)) throw new Error(`unresolved: live run ${id} is not in recording`);
      throw new Error(`unresolved: invalid run manifest ${id}`);
    }
  };
  if (runId !== undefined) return load(runId);
  const runs = await archive.runs();
  // Agent run IDs start with their UTC timestamp.
  const latest = runs.sort().at(-1);
  if (!latest) throw new Error("unresolved: no live run manifest in recording");
  return load(latest);
}

export async function readHttpBody(archive: RecordingArchive, bodyHash: string, signal: AbortSignal, content?: string): Promise<HttpBody> {
  try {
    const body = httpBodySchema.parse(JSON.parse(content ?? await archive.read(`http/${bodyHash}.json`, signal)));
    if (sha256(body.body) !== bodyHash) throw new Error();
    return body;
  } catch (error) {
    signal.throwIfAborted();
    if (missing(error)) throw missingRecording();
    throw new Error("unresolved: invalid HTTP recording");
  }
}

export class RunRecording {
  private cursor = 0;
  private previousFinish = performance.now();
  private previousFetchedAt: number;
  constructor(readonly archive: RecordingArchive, readonly manifest: Manifest) {
    this.previousFetchedAt = Date.parse(manifest.startedAt);
  }

  liveTiming(started: number): { gapMs: number; durationMs: number } {
    const finished = performance.now();
    const gapMs = Math.max(0, Math.round(started - this.previousFinish));
    this.previousFinish = finished;
    return { gapMs, durationMs: Math.round(finished - started) };
  }

  replayTiming(entry: HttpEntry): { gapMs: number; durationMs: number } {
    const fetchedAt = Date.parse(entry.fetchedAt);
    const sinceLastResponse = Math.max(0, fetchedAt - this.previousFetchedAt);
    this.previousFetchedAt = fetchedAt;
    return { gapMs: entry.gapMs ?? 0, durationMs: entry.durationMs ?? sinceLastResponse };
  }

  append(entry: HttpEntry | ModelEntry): void { this.manifest.entries.push(entry); }

  nextHttp(url: string): HttpEntry | undefined {
    const entry = this.manifest.entries[this.cursor];
    if (entry?.kind === "http" && entry.method === "GET" && entry.url === url) {
      this.cursor++;
      return entry;
    }
  }

  nextModel(promptHash: string): { model: ModelEntry; http: HttpEntry[] } | undefined {
    const http: HttpEntry[] = [];
    let index = this.cursor;
    for (let entry = this.manifest.entries[index]; entry?.kind === "http" && entry.method === "POST" && entry.promptHash === promptHash;
      entry = this.manifest.entries[++index]) http.push(entry);
    const entry = this.manifest.entries[index];
    if (entry?.kind === "model" && entry.promptHash === promptHash) {
      this.cursor = index + 1;
      return { model: entry, http };
    }
  }

  async save(signal: AbortSignal): Promise<void> {
    const path = `runs/${this.manifest.id}.json`;
    if (!await this.archive.writeOnce(path, JSON.stringify(this.manifest, null, 2) + "\n", signal)) {
      throw new Error(`Run manifest already exists for ${this.manifest.id}`);
    }
  }
}
