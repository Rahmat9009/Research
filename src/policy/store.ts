import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { checkStop } from "../agent/stop.js";
import { idPattern } from "../workspace/evidence.js";
import { atomicWrite, missing } from "../workspace/files.js";

const reviewSchema = z.object({
  briefId: z.string().regex(idPattern), noticeDoi: z.string().nullable(), link: z.string().nullable(),
  evidenceIds: z.array(z.string()), kind: z.string(), reason: z.string(), hold: z.boolean(),
  values: z.array(z.object({ evidenceId: z.string(), original: z.string(), proposed: z.union([z.number(), z.string()]).nullable(),
    verifiedQuote: z.string().nullable() })),
  verifiedQuote: z.string().nullable(), affectedOutputs: z.array(z.string()), unresolvedItems: z.array(z.string()),
  stagedPaths: z.array(z.string()), agreement: z.string().nullable(),
});
const storeSchema = z.object({
  holds: z.record(z.string().regex(idPattern), z.object({ reason: z.string(), reviewKeys: z.array(z.string()).min(1) })),
  reviews: z.record(z.string(), reviewSchema),
});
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
    if (missing(error)) return { holds: Object.create(null), reviews: Object.create(null) };
    throw new Error("unresolved: state/store.json could not be read or validated");
  }
}

export async function saveStore(root: string, store: Store, signal: AbortSignal): Promise<void> {
  await atomicWrite(join(root, "state", "store.json"), JSON.stringify(store, null, 2) + "\n", signal);
}

export function findHold(store: Store, briefId: string): Store["holds"][string] | undefined {
  return Object.hasOwn(store.holds, briefId) ? store.holds[briefId] : undefined;
}

export async function withStoreLock<T>(root: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  checkStop(signal);
  const directory = join(root, "state");
  await mkdir(directory, { recursive: true });
  checkStop(signal);
  const path = join(directory, "store.lock");
  const lock = await open(path, "wx").catch(error => {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error("unresolved: another agent or export holds the store lock");
    }
    throw error;
  });
  try {
    signal.throwIfAborted();
    return await action();
  } finally {
    await lock.close();
    await unlink(path);
  }
}
