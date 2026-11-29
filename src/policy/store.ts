import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { verifiedChangeRecordSchema } from "../agent/changes.js";
import { checkStop } from "../agent/stop.js";
import { runIdSchema } from "../recordings/index.js";
import { doiPattern, idPattern } from "../workspace/evidence.js";
import { atomicWrite, missing } from "../workspace/files.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const editPart = z.object({ text: z.string(), changed: z.boolean() });
const editSchema = z.object({
  evidenceIds: z.array(z.string()), output: z.enum(["text", "table"]),
  before: z.array(editPart), after: z.array(editPart),
});
const reviewSchema = z.object({
  briefId: z.string().regex(idPattern), noticeDoi: z.string().nullable(), link: z.string().nullable(),
  originalDoi: z.string().optional(),
  interpretation: verifiedChangeRecordSchema.optional(),
  evidenceIds: z.array(z.string()), kind: z.string(), reason: z.string(), hold: z.boolean(),
  values: z.array(z.object({ evidenceId: z.string(), original: z.string(), proposed: z.union([z.number(), z.string()]).nullable(),
    verifiedQuote: z.string().nullable(), unit: z.string().optional(), scenario: z.string().optional() })),
  verifiedQuote: z.string().nullable(), affectedOutputs: z.array(z.string()), unresolvedItems: z.array(z.string()),
  stagedPaths: z.array(z.string()), agreement: z.string().nullable(), edits: z.array(editSchema).optional(),
});
const checkSchema = z.object({ observedAt: z.iso.datetime(), notices: hash, checkedAt: z.iso.datetime().optional() });
const revisionSchema = z.object({
  id: hash, workspaceHash: hash, notices: z.record(z.string().regex(doiPattern), hash),
});
const briefCheckSchema = revisionSchema.omit({ id: true }).extend({
  runId: runIdSchema, observedAt: z.iso.datetime(), outcome: z.enum(["held", "review", "unaffected", "unresolved"]), reason: z.string(),
});
const auditSchema = z.object({
  event: z.enum(["approval", "approval_refused", "release", "release_refused"]), time: z.iso.datetime(),
  briefId: z.string().nullable(), revision: hash.optional(), reason: z.string(), holdRunId: runIdSchema.optional(),
  checkRunId: runIdSchema.optional(),
});
const storeSchema = z.object({
  holds: z.record(z.string().regex(idPattern), z.object({ reason: z.string(), reviewKeys: z.array(z.string()).min(1), runId: runIdSchema.optional() })),
  reviews: z.record(z.string(), reviewSchema),
  checks: z.record(z.string().regex(doiPattern), checkSchema).default({}),
  briefChecks: z.record(z.string().regex(idPattern), briefCheckSchema).default({}),
  revisions: z.record(z.string().regex(idPattern), revisionSchema).default({}),
  audit: z.array(auditSchema).default([]),
});
export type BriefEdit = z.infer<typeof editSchema>;
export type DoiCheck = z.infer<typeof checkSchema>;
export type BriefCheck = z.infer<typeof briefCheckSchema>;
export type Revision = z.infer<typeof revisionSchema>;
export type Audit = z.infer<typeof auditSchema>;
export type Review = z.infer<typeof reviewSchema>;
export type Store = z.infer<typeof storeSchema>;

export function reviewKey({ briefId, noticeDoi, evidenceIds }: Pick<Review, "briefId" | "noticeDoi" | "evidenceIds">): string {
  return JSON.stringify([briefId, noticeDoi, [...new Set(evidenceIds)].sort()]);
}

export async function loadStore(root: string, signal: AbortSignal): Promise<Store> {
  try {
    const store = storeSchema.parse(JSON.parse(await readFile(join(root, "state", "store.json"), { encoding: "utf8", signal })));
    for (const [briefId, hold] of Object.entries(store.holds)) {
      if (hold.reviewKeys.some(key => store.reviews[key]?.briefId !== briefId || !store.reviews[key]?.hold)) throw new Error();
    }
    return store;
  } catch (error) {
    signal.throwIfAborted();
    if (missing(error)) return storeSchema.parse({ holds: {}, reviews: {} });
    throw new Error("unresolved: state/store.json could not be read or validated");
  }
}

export async function saveStore(root: string, store: Store, signal: AbortSignal): Promise<void> {
  await atomicWrite(join(root, "state", "store.json"), JSON.stringify(store, null, 2) + "\n", signal);
}

export function findHold(store: Store, briefId: string): Store["holds"][string] | undefined {
  return Object.hasOwn(store.holds, briefId) ? store.holds[briefId] : undefined;
}

export function heldReviews(store: Store, briefId: string): Review[] {
  return findHold(store, briefId)?.reviewKeys.map(key => store.reviews[key]) ?? [];
}

export function findBriefCheck(store: Store, briefId: string): BriefCheck | undefined {
  return Object.hasOwn(store.briefChecks, briefId) ? store.briefChecks[briefId] : undefined;
}

export function recordBriefCheck(store: Store, briefId: string, check: BriefCheck): void {
  const previous = findBriefCheck(store, briefId);
  if (!previous || check.observedAt >= previous.observedAt) {
    Object.defineProperty(store.briefChecks, briefId, { value: check, enumerable: true, configurable: true, writable: true });
  }
}

export function recordCheck(store: Store, doi: string, check: DoiCheck): void {
  const previous = store.checks[doi];
  const latest = !previous || Date.parse(check.observedAt) >= Date.parse(previous.observedAt) ? check : previous;
  const checkedAt = [previous, check].flatMap(item => item?.notices === latest.notices && item.checkedAt ? [item.checkedAt] : [])
    .sort().at(-1);
  store.checks[doi] = { observedAt: latest.observedAt, notices: latest.notices, ...(checkedAt ? { checkedAt } : {}) };
}

export async function withStoreLock<T>(root: string, signal: AbortSignal, action: () => Promise<T>, wait = false): Promise<T> {
  checkStop(signal);
  const directory = join(root, "state");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "store.lock");
  const acquire = async () => {
    for (;;) {
      checkStop(signal);
      try {
        return await open(path, "wx");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        if (!wait) throw new Error("unresolved: another command holds the store lock");
        await delay(100, undefined, { signal });
      }
    }
  };
  const lock = await acquire();
  try {
    signal.throwIfAborted();
    return await action();
  } finally {
    await lock.close();
    await unlink(path);
  }
}
