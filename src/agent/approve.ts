import { lstat, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { recordingsDirectory } from "../config.js";
import { chartFilename, renderChart } from "../export/chart.js";
import { writeReviewPages } from "../export/review.js";
import { withHttpTrace, type HttpMode } from "../net/http.js";
import { withStoreLock } from "../policy/lock.js";
import { applyReviews } from "../policy/reviews.js";
import { heldReviews, loadStore, recordCheck, saveStore, type Audit, type DoiCheck } from "../policy/store.js";
import { diskArchive, loadManifest, RunRecording, type Manifest, type RecordingArchive } from "../recordings/index.js";
import { discoverNotices, type Notice } from "../sources/crossref.js";
import { openTrace } from "../trace/index.js";
import { idPattern, parseEvidence, serializeEvidence } from "../workspace/evidence.js";
import { atomicWrite, missing } from "../workspace/files.js";
import { loadWorkspace } from "../workspace/index.js";
import type { VerifiedChangeRecord } from "./changes.js";
import { selectNotice } from "./match.js";
import { readStagedFiles, revisionId, staleApproval, workspaceHash } from "./revision.js";
import { addEvidenceReview, matchBriefs, noticeFingerprint, planBrief } from "./scan.js";
import { assertStopCleared, onShutdown } from "./stop.js";

const revisionPattern = /^[a-f0-9]{64}$/;
const usage = "Usage: npm run approve -- <brief> --revision <id>";
const missingRecord = "approval refused: run the agent again to re-check this brief";

function discoveryRecording(files: RecordingArchive, manifest: Manifest, dois: string[]): RunRecording {
  const filters = new Set(dois.map(doi => `updates:${doi}`));
  const entries = manifest.entries.filter(entry => {
    if (entry.kind !== "http" || entry.method !== "GET") return false;
    const url = new URL(entry.url);
    return url.origin === "https://api.crossref.org" && url.pathname === "/works" && filters.has(url.searchParams.get("filter") ?? "");
  });
  return new RunRecording(files, { ...manifest, entries });
}

async function readOptional(path: string, signal: AbortSignal): Promise<Buffer | undefined> {
  try {
    signal.throwIfAborted();
    if (!(await lstat(path)).isFile()) throw new Error("Invalid workspace file");
    return await readFile(path, { signal });
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export async function approveRevision({ root, briefId, revision, mode = "live", env = process.env, archive, runId,
  signal = new AbortController().signal }: {
  root: string; briefId: string; revision: string; mode?: HttpMode; env?: NodeJS.ProcessEnv; archive?: RecordingArchive; runId?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const trace = await openTrace(root, signal);
  const id = idPattern.test(briefId) ? briefId : null;
  const requested = revisionPattern.test(revision) ? revision : undefined;
  const fields = { briefId: id, revision: requested };
  let status = "completed";
  let refusalLogged = false;
  let released = false;
  await trace.log("run_start", { command: "approve", mode, ...fields });
  try {
    await withStoreLock(root, signal, async () => {
      const store = await loadStore(root, signal);
      const audit = (event: Audit["event"], reason: string): Audit => ({ event, reason, ...fields, time: new Date().toISOString() });
      const writeAudit = async (...events: Audit[]) => {
        store.audit.push(...events);
        await saveStore(root, store, signal);
        for (const { event, ...data } of events) await trace.log(event, data);
      };

      try {
        if (!id || !revision) throw new Error(usage);
        assertStopCleared(root);
        const reviews = heldReviews(store, id);
        if (reviews.some(review => review.kind === "retraction")) throw new Error("No automatic repair: remove or replace this claim.");
        if (reviews.some(review => !review.interpretation)) throw new Error(missingRecord);
        const staged = Object.hasOwn(store.revisions, id) ? store.revisions[id] : undefined;
        if (!requested || !reviews.length || !staged || requested !== staged.id) throw new Error(staleApproval);

        const readCurrent = async () => {
          const workspace = await loadWorkspace(root, signal).catch(() => { throw new Error(staleApproval); });
          const brief = workspace.briefs.find(item => item.id === id);
          if (!brief || staged.workspaceHash !== workspaceHash(brief)) throw new Error(staleApproval);
          const files = await readStagedFiles(root, id, signal).catch(() => { throw new Error(staleApproval); });
          if (revisionId(files, reviews, staged) !== requested) throw new Error(staleApproval);
          return { workspace, brief, files };
        };
        const { workspace, brief } = await readCurrent();
        if (brief.dois.some(doi => store.checks[doi]?.notices !== staged.notices[doi])) throw new Error(staleApproval);
        if (reviews.some(review => review.kind !== "correction" || review.agreement !== "agrees")) {
          throw new Error("approval refused: the staged repair has unresolved items or failed agreement");
        }

        const directory = recordingsDirectory(env, root);
        const files = archive ?? diskArchive(directory);
        const manifest: Manifest = mode === "replay" ? await loadManifest(files, runId, signal) : {
          version: 1, id: trace.id, startedAt: trace.startedAt, traceFile: `${trace.id}.jsonl`,
          keenablePublic: !process.env.KEENABLE_API_KEY?.trim(), entries: [],
        };
        const dois = [...workspace.dois.keys()].filter(doi => brief.dois.includes(doi));
        const recording = mode === "replay" ? discoveryRecording(files, manifest, dois) : new RunRecording(files, manifest);
        const checks = new Map<string, DoiCheck>();
        const matches = new Map<string, { notice: Notice; record: VerifiedChangeRecord }>();
        await withHttpTrace(mode, event => trace.log("http_call", event),
          (url, sha256) => trace.log("write", { type: "http_recording", url, sha256 }), async () => {
            for (const doi of dois) {
              const result = await discoverNotices(doi, signal);
              signal.throwIfAborted();
              if (result.status === "unresolved") throw new Error(`approval refused: could not verify current notices for ${doi}`);
              const notices = noticeFingerprint(result.notices);
              if (notices !== staged.notices[doi]) throw new Error(staleApproval);
              checks.set(doi, { notices, observedAt: manifest.startedAt, checkedAt: manifest.startedAt });
              const notice = selectNotice(result.notices);
              if (!notice) continue;
              const noticeDoi = notice.doi.toLowerCase();
              const review = reviews.find(review => review.originalDoi === doi && review.noticeDoi === noticeDoi);
              const additional = staged.additionalRecords?.[doi];
              const record = review?.interpretation ?? (additional?.noticeDoi === noticeDoi ? additional.record : undefined);
              if (!record) throw new Error(missingRecord);
              matches.set(doi, { notice, record });
            }
          }, directory, recording, undefined, { log: trace.log });

        const payload = (await readCurrent()).files;
        const proposed = parseEvidence(payload.evidence.toString("utf8"));
        if (proposed.issues.length || payload.chart.toString("utf8") !== renderChart(proposed.rows)) throw new Error(staleApproval);
        const workspaceDirectory = join(root, "workspace");
        const evidencePath = join(workspaceDirectory, "evidence.csv");
        const evidence = await readFile(evidencePath, { signal });
        const original = parseEvidence(evidence.toString("utf8"));
        if (original.issues.length || JSON.stringify(original.rows.filter(row => row.brief_id === id)) !== JSON.stringify(brief.rows)) {
          throw new Error(staleApproval);
        }
        const changed = new Map(proposed.rows.map(row => [row.evidence_id, row]));
        const merged = serializeEvidence(original.rows.map(row => row.brief_id === id ? changed.get(row.evidence_id)! : row));
        const chartPath = join(workspaceDirectory, "charts", chartFilename(id));
        const targets = [
          { path: join(workspaceDirectory, "briefs", brief.path), before: Buffer.from(brief.source), after: payload.brief },
          { path: evidencePath, before: evidence, after: Buffer.from(merged) },
          { path: chartPath, before: await readOptional(chartPath, signal), after: payload.chart },
        ];
        const applied: typeof targets = [];
        try {
          assertStopCleared(root);
          for (const target of targets) {
            const current = await readOptional(target.path, signal);
            if (target.before ? !current?.equals(target.before) : current) throw new Error(staleApproval);
            await atomicWrite(target.path, target.after, signal);
            applied.push(target);
          }
          const updated = await loadWorkspace(root, signal);
          const updatedBrief = updated.briefs.find(item => item.id === id);
          if (!updatedBrief) throw new Error("approval refused: the staged brief could not be reloaded");
          const plan = planBrief(updatedBrief);
          const plans = new Map([[id, plan]]);
          for (const [doi, { notice, record }] of matches) {
            const entry = updated.dois.get(doi);
            if (!entry || !updatedBrief.dois.includes(doi)) throw new Error(staleApproval);
            await trace.log("stored_change_record_used", { ...fields, doi, noticeDoi: notice.doi.toLowerCase() });
            await matchBriefs({ ...entry, briefs: [updatedBrief] }, plans, notice, { status: "interpreted", record }, trace.log);
          }
          addEvidenceReview(plan);
          if (updatedBrief.dois.some(doi => !checks.has(doi)) || plan.reviews.some(review => review.hold || review.unresolvedItems.length)) {
            throw new Error("approval refused: re-check did not find the brief unaffected");
          }
          assertStopCleared(root);
          for (const target of targets) {
            if (!(await readOptional(target.path, signal))?.equals(target.after)) throw new Error(staleApproval);
          }
          const reopened = await readStagedFiles(root, id, signal).catch(() => { throw new Error(staleApproval); });
          if (revisionId(reopened, reviews, staged) !== requested) throw new Error(staleApproval);
          const updatedStore = structuredClone(store);
          for (const [doi, check] of checks) recordCheck(updatedStore, doi, check);
          delete updatedStore.holds[id];
          delete updatedStore.revisions[id];
          applyReviews(updatedStore, id, plan.reviews);
          const events = [audit("approval", "applied the staged revision"), audit("release", "re-check found the brief unaffected")];
          updatedStore.audit.push(...events);
          await saveStore(root, updatedStore, signal);
          released = true;
          for (const { event, ...data } of events) await trace.log(event, data);
          await writeReviewPages(root, updated.briefs, updatedStore, [{ briefId: id, decision: "unaffected",
            reason: events[1].reason, export: { status: "refused", reason: events[1].reason } }], signal, undefined, env);
        } finally {
          if (!released) {
            const cleanup = new AbortController().signal;
            let failed = false;
            for (const target of applied.reverse()) {
              try {
                if (!(await readOptional(target.path, cleanup))?.equals(target.after)) continue;
                if (target.before) await atomicWrite(target.path, target.before, cleanup);
                else await rm(target.path, { force: true });
              } catch {
                failed = true;
              }
            }
            if (failed) throw new Error("approval refused: could not restore every workspace file after re-check");
          }
        }
      } catch (error) {
        if (!released && !signal.aborted) {
          const reason = error instanceof Error ? error.message : "approval refused";
          await writeAudit(audit("approval_refused", reason));
          refusalLogged = true;
        }
        throw error;
      }
    }, { command: "approve", log: trace.log });
  } catch (error) {
    status = signal.aborted ? "cancelled" : error instanceof Error ? error.message : "approval refused";
    if (!refusalLogged && !signal.aborted) await trace.log(released ? "approval_error" : "approval_refused", { ...fields, reason: status });
    throw error;
  } finally {
    await trace.log("run_end", { status });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const unlisten = onShutdown(() => controller.abort(new Error("cancelled")));
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true,
      options: { revision: { type: "string" } } });
    if (positionals.length > 1) throw new Error(usage);
    await approveRevision({ root: process.cwd(), briefId: positionals[0] ?? "", revision: values.revision ?? "", signal: controller.signal });
    console.log(`Released ${positionals[0]}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Approval failed");
    process.exitCode = 1;
  } finally {
    unlisten();
  }
}
