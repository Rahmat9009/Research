import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { chartFilename } from "../export/chart.js";
import { heldReviews, type Revision, type Review, type Store } from "../policy/store.js";
import { sha256 } from "../recordings/index.js";
import type { Brief } from "../workspace/index.js";

export const staleApproval = "stale approval: re-run the agent";

export type StagedFiles = { brief: Buffer; evidence: Buffer; chart: Buffer };

export async function readStagedFiles(root: string, briefId: string, signal: AbortSignal): Promise<StagedFiles> {
  const directory = join(root, "staging", briefId);
  const read = async (name: string) => {
    const path = join(directory, name);
    if (!(await lstat(path)).isFile()) throw new Error(staleApproval);
    return readFile(path, { signal });
  };
  const [brief, evidence, chart] = await Promise.all([read("brief.md"), read("evidence.csv"), read(chartFilename(briefId))]);
  return { brief, evidence, chart };
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
}

export function workspaceHash(brief: Brief): string {
  return sha256(canonical([brief.path, brief.source, brief.dois, brief.rows]));
}

export function revisionId(files: StagedFiles, reviews: Review[], { workspaceHash, notices, additionalRecords }: Omit<Revision, "id">): string {
  return sha256(canonical({
    files: Object.fromEntries(Object.entries(files).map(([name, contents]) => [name, sha256(contents)])),
    reviews, workspaceHash, notices, additionalRecords,
  }));
}

export function registerRevision(brief: Brief, store: Store, files: StagedFiles, noticeRecords: NonNullable<Revision["additionalRecords"]>): void {
  const reviews = heldReviews(store, brief.id);
  if (reviews.some(review => review.kind === "retraction")) return;
  if (!reviews.some(review => review.stagedPaths.length === 3)) return;
  const notices: Revision["notices"] = Object.create(null);
  for (const doi of brief.dois) {
    const check = store.checks[doi];
    if (!check) return;
    notices[doi] = check.notices;
  }
  // An unaffected citation can have a notice without a held review to carry its record.
  const additionalRecords = Object.fromEntries(Object.entries(noticeRecords).filter(([doi]) =>
    !reviews.some(review => review.originalDoi === doi && review.interpretation)));
  const base = { workspaceHash: workspaceHash(brief), notices, ...(Object.keys(additionalRecords).length ? { additionalRecords } : {}) };
  store.revisions[brief.id] = { ...base, id: revisionId(files, reviews, base) };
}
