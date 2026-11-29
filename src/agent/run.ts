import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { recordingsDirectory } from "../config.js";
import { generateChart } from "../export/chart.js";
import { exportBrief } from "../export/index.js";
import { writeReviewPages, type BriefSummary } from "../export/review.js";
import { withHttpTrace, type HttpMode } from "../net/http.js";
import { holdReason, recoverHoldOrigins } from "../policy/holds.js";
import { withStoreLock } from "../policy/lock.js";
import { applyReviews } from "../policy/reviews.js";
import { findHold, heldReviews, loadStore, recordBriefCheck, recordCheck, reviewKey, saveStore, type Audit, type BriefCheck, type DoiCheck, type Store } from "../policy/store.js";
import { diskArchive, loadManifest, RunRecording, type RecordingArchive } from "../recordings/index.js";
import { openTrace, type Log } from "../trace/index.js";
import { loadBriefs, loadWorkspace } from "../workspace/index.js";
import { clearState, stateDirectory } from "../workspace/state.js";
import { BudgetExceeded, Interpreter } from "./interpret.js";
import { registerRevision, workspaceHash } from "./revision.js";
import { addEvidenceReview, planBrief, scanCounts, scanDoi, type Plan, type ScanCounts } from "./scan.js";
import { stageRepair } from "./stage.js";
import { assertStopCleared, checkStop, onShutdown, requestStop, stopped, watchStop } from "./stop.js";

function reconcileRetractions(store: Store, plan: Plan, checks: Map<string, DoiCheck>): Audit | undefined {
  const { brief, reviews } = plan;
  const hold = findHold(store, brief.id);
  if (!hold) return;
  const cleared = new Set<string>();
  for (const previous of heldReviews(store, brief.id)) {
    if (previous.kind !== "retraction") continue;
    const key = reviewKey(previous);
    if (reviews.some(review => review.hold && reviewKey(review) === key)) continue;
    const removed = previous.originalDoi
      ? !brief.rows.some(row => row.doi === previous.originalDoi && row.role === "result") &&
        (!brief.dois.includes(previous.originalDoi) || !reviews.some(review => review.originalDoi === previous.originalDoi && review.hold))
      : previous.evidenceIds.length ? !brief.rows.some(row => previous.evidenceIds.includes(row.evidence_id)) : !brief.dois.length;
    if (removed && !brief.issues.length && brief.dois.every(doi => checks.get(doi)?.checkedAt)) cleared.add(key);
    else reviews.push(previous);
  }
  if (!cleared.size) return;
  hold.reviewKeys = hold.reviewKeys.filter(key => !cleared.has(key));
  if (hold.reviewKeys.length || reviews.some(review => review.hold)) {
    hold.reason = hold.reviewKeys.map(key => store.reviews[key].reason).join("; ");
    if (!hold.reviewKeys.length) delete store.holds[brief.id];
    return;
  }
  delete store.holds[brief.id];
  delete store.revisions[brief.id];
  return { event: "release", time: new Date().toISOString(), briefId: brief.id, reason: "retracted claim removed or replaced" };
}

function briefFinding({ brief, reviews, reasons }: Plan, checks: Map<string, DoiCheck>, runId: string, observedAt: string): BriefCheck {
  const notices = Object.fromEntries(brief.dois.flatMap(doi => {
    const check = checks.get(doi);
    return check?.checkedAt ? [[doi, check.notices]] : [];
  }));
  const held = reviews.filter(review => review.hold);
  const outcome = held.length ? "held" : brief.dois.some(doi => !Object.hasOwn(notices, doi)) ? "unresolved"
    : reviews.length ? "review" : "unaffected";
  const findings = held.length ? held.map(review => review.reason) : [...reviews.map(review => review.reason), ...reasons];
  const reason = [...new Set(findings)].join("; ") || (outcome === "unresolved"
    ? "not all cited DOI checks succeeded" : "no known notice affects this brief");
  return { runId, observedAt, outcome, reason, workspaceHash: workspaceHash(brief), notices };
}

export async function runAgent({ root, mode, signal: parentSignal, env = process.env, runId, archive, realtime = false, trigger = "manual", fresh = false,
  command = trigger === "schedule" ? "schedule" : mode === "replay" ? "agent:replay" : "agent" }: {
  root: string; mode: HttpMode; signal: AbortSignal; env?: NodeJS.ProcessEnv; runId?: string; archive?: RecordingArchive;
  realtime?: boolean; trigger?: "manual" | "schedule"; fresh?: boolean; command?: string;
}): Promise<ScanCounts & { summaries: BriefSummary[]; tracePath: string; totalCost: number; recordedCost: number;
  discoveredNotices: string[]; manifestId?: string; modelUnavailable?: string; error?: string }> {
  assertStopCleared(root);
  const controller = new AbortController();
  const signal = AbortSignal.any([parentSignal, controller.signal]);
  const { path: tracePath, id, startedAt, log: append } = await openTrace(root, signal);
  let requestedAt: number | undefined;
  let lastCancelledAt: number | undefined;
  const log: Log = (event, fields) => {
    if ((event === "http_finish" || event === "model_finish") && fields?.status === "cancelled") lastCancelledAt = Date.now();
    return append(event, fields);
  };
  const budget = env.MAX_RUN_USD?.trim() ? Number(env.MAX_RUN_USD) : 1;
  await log("run_start", { mode, runId: id, trigger, fresh, maxRunUsd: Number.isFinite(budget) && budget >= 0 ? budget : null });
  let stopLog: Promise<void> | undefined;
  const unwatch = watchStop(root, signal, time => {
    requestedAt = time;
    stopLog = log("stop_requested", { requestedAt: new Date(time).toISOString() });
    controller.abort(new Error(stopped));
  });
  const summaries: BriefSummary[] = [];
  let interpreter: Interpreter | undefined;
  let recording: RunRecording | undefined;
  const counts = scanCounts();
  const discoveredNotices = new Set<string>();
  let failure: string | undefined;
  let pagesWritten = false;
  try {
    checkStop(signal);
    if (fresh) await stateDirectory(root);
    const directory = recordingsDirectory(env, root);
    const files = archive ?? diskArchive(directory);
    const manifest = mode === "replay" ? await loadManifest(files, runId, signal) : {
      version: 1 as const, id, startedAt, traceFile: `${id}.jsonl`, keenablePublic: !process.env.KEENABLE_API_KEY?.trim(), entries: [],
    };
    const run = new RunRecording(files, manifest);
    recording = run;
    if (mode === "replay") {
      await log("replay_manifest", { runId: manifest.id, path: join(directory, "runs", `${manifest.id}.json`) });
      if (recording.manifest.startupError) throw new Error(recording.manifest.startupError);
    }
    await withHttpTrace(mode, event => log("http_call", event),
      (url, sha256) => log("write", { type: "http_recording", url, sha256 }), () => withStoreLock(root, signal, async () => {
        if (fresh) await clearState(root, signal);
        const active = new Interpreter(join(directory, "model"), mode, signal, log, env, undefined, run);
        interpreter = active;
        if (mode === "live") run.manifest.model = active.selection;
        await log("step_start", { step: "load_workspace" });
        const workspace = await loadWorkspace(root, signal);
        await log("step", { step: "load_workspace", briefs: workspace.briefs.length, briefIds: workspace.briefs.map(brief => brief.id),
          dois: workspace.dois.size, issues: workspace.issues });
        const plans = new Map(workspace.briefs.map(brief => [brief.id, planBrief(brief)]));
        const checks = new Map<string, DoiCheck>();
        for (const entry of workspace.dois.values()) {
          const check = await scanDoi(entry, plans, active, signal, log, counts, discoveredNotices, manifest.startedAt);
          if (check) checks.set(entry.doi, check);
        }

        await log("step_start", { step: "apply_policy" });
        const store = await loadStore(root, signal);
        await recoverHoldOrigins(root, store, signal);
        for (const [doi, check] of checks) recordCheck(store, doi, check);
        const findings = new Map<string, BriefCheck>();
        for (const plan of plans.values()) {
          addEvidenceReview(plan);
          const finding = briefFinding(plan, checks, id, manifest.startedAt);
          findings.set(plan.brief.id, finding);
          recordBriefCheck(store, plan.brief.id, finding);
        }
        const releases = [...plans.values()].flatMap(plan => reconcileRetractions(store, plan, checks) ?? []);
        store.audit.push(...releases);
        for (const { brief, reviews } of plans.values()) {
          if (reviews.some(review => review.hold)) delete store.revisions[brief.id];
        }
        const reviews = [...plans.values()].flatMap(plan => applyReviews(store, plan.brief.id, plan.reviews, id));
        await saveStore(root, store, signal);
        for (const { event, ...release } of releases) await log(event, release);
        for (const key of new Set(reviews)) {
          const review = store.reviews[key];
          await log("write", { type: "review", key, briefId: review.briefId, reason: review.reason });
        }
        for (const { brief, reviews: planned } of plans.values()) {
          const hold = findHold(store, brief.id);
          if (hold && planned.some(review => review.hold)) await log("write", { type: "hold", briefId: brief.id, ...hold });
        }
        await log("step", { step: "apply_policy", reviews: reviews.length });
        for (const { brief, repairs, reviews: planned, noticeRecords } of plans.values()) {
          if (!repairs.length) continue;
          await log("step_start", { step: "stage_repair", briefId: brief.id });
          const staged = await stageRepair(root, brief, repairs, signal, log);
          const stagedReviews = planned.filter(review => review.kind === "correction" && review.values.some(value => value.proposed !== null));
          for (const review of stagedReviews) {
            review.stagedPaths = staged.paths;
            review.agreement = staged.agreement;
            const evidenceIds = new Set(review.evidenceIds);
            review.edits = staged.edits.filter(edit => edit.evidenceIds.some(id => evidenceIds.has(id)));
            review.unresolvedItems = [...new Set([...review.unresolvedItems, ...staged.issues])];
          }
          if (brief.dois.every(doi => checks.get(doi)?.notices === store.checks[doi]?.notices && checks.has(doi))) {
            registerRevision(brief, store, staged.files, noticeRecords);
          }
          await saveStore(root, store, signal);
          for (const review of stagedReviews) await log("write", { type: "review_stage", briefId: brief.id, noticeDoi: review.noticeDoi, agreement: staged.agreement });
        }
        for (const { brief } of plans.values()) {
          checkStop(signal);
          await log("step_start", { step: "export", briefId: brief.id });
          let chartPath: string | undefined;
          try {
            chartPath = await generateChart(root, brief, signal);
            if (chartPath) await log("write", { type: "chart", briefId: brief.id, path: chartPath });
          } catch {
            signal.throwIfAborted();
            await log("step", { step: "chart", briefId: brief.id, status: "failed" });
          }
          const hold = findHold(store, brief.id);
          const finding = findings.get(brief.id)!;
          const decision = hold ? "held" : finding.outcome === "unaffected" ? "unaffected" : "review";
          const reason = holdReason(brief, store, finding) ?? finding.reason;
          const inherited = hold && finding.outcome !== "held";
          await log("decision", { briefId: brief.id, outcome: decision, reason,
            ...(inherited ? { holdRunId: hold.runId, checkOutcome: finding.outcome } : {}) });
          const result = await exportBrief(root, brief, store, chartPath, signal, log, env, finding,
            mode === "replay" ? Date.parse(manifest.startedAt) : undefined);
          summaries.push({ briefId: brief.id, decision, reason, export: result });
        }
        await writeReviewPages(root, workspace.briefs, store, summaries, signal, undefined, env);
        pagesWritten = true;
      }, { command, log }), directory, run, undefined, { log, realtime });
  } catch (error) {
    failure = error instanceof BudgetExceeded ? "budget exceeded" : signal.aborted ? "cancelled"
      : error instanceof Error ? error.message : "unresolved: unexpected run failure";
  }
  const totalCost = interpreter?.totalCost ?? 0;
  const recordedCost = interpreter?.recordedCost ?? 0;
  const modelUnavailable = interpreter?.unavailableReason;
  if (mode === "live" && recording && failure && counts.doisScanned === 0) recording.manifest.startupError = failure;
  const manifestId = recording?.manifest.id;
  if (mode === "live" && recording && !signal.aborted) {
    try {
      checkStop(signal);
      await recording.save(signal);
    } catch {
      failure = "could not save run manifest";
    }
  }
  try {
    try { checkStop(signal); } catch { failure = requestedAt === undefined ? "cancelled" : stopped; }
    await stopLog;
    if (!pagesWritten) {
      const cleanup = new AbortController().signal;
      try {
        await withStoreLock(root, cleanup, async () => {
          const briefs = await loadWorkspace(root, cleanup).then(workspace => workspace.briefs, () => loadBriefs(root, cleanup));
          await writeReviewPages(root, briefs, await loadStore(root, cleanup), summaries, cleanup, failure, env);
        }, { command, log });
      } catch {
        failure = [failure, "could not write review pages"].filter(Boolean).join("; ");
      }
    }
    await log("run_end", { status: failure ?? (modelUnavailable ? "model unavailable" : "completed"),
      totalCost, recordedCost, modelUnavailable, manifestId, ...counts,
      ...(requestedAt === undefined ? {} : { stopToLastCancelledMs: lastCancelledAt === undefined
        ? null : Math.max(0, Math.round(lastCancelledAt - requestedAt)) }) });
  } finally {
    unwatch();
  }
  return { summaries, tracePath, manifestId, totalCost, recordedCost, modelUnavailable, ...counts,
    discoveredNotices: [...discoveredNotices].sort(), ...(failure ? { error: failure } : {}) };
}

export function reportRun(result: Awaited<ReturnType<typeof runAgent>>, mode: HttpMode): boolean {
  for (const summary of result.summaries) {
    const inherited = summary.reason.startsWith("held: existing hold from run ");
    const output = summary.export.status === "exported" || (inherited && summary.export.reason === summary.reason)
      ? summary.export.status : `${summary.export.status} (${summary.export.reason})`;
    console.log(`${summary.briefId} | ${inherited ? summary.reason : `${summary.decision} | ${summary.reason}`} | ${output}`);
  }
  if (result.error) console.error(result.error);
  if (result.modelUnavailable) console.error(result.modelUnavailable);
  console.log(`DOIs scanned: ${result.doisScanned}\nscans unresolved: ${result.scansUnresolved}\nnotices found: ${result.noticesFound}\ninterpretations unresolved: ${result.interpretationsUnresolved}`);
  console.log(`Trace: ${result.tracePath}`);
  if (result.manifestId) console.log(`Manifest: ${result.manifestId}`);
  if (mode === "replay") console.log(`spent $0\nrecorded cost of the original run: $${result.recordedCost.toFixed(8)}`);
  else console.log(`spent $${result.totalCost.toFixed(8)}`);
  return !!(result.error || result.modelUnavailable || result.summaries.some(summary => summary.export.status === "failed"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const unlisten = onShutdown(() => requestStop(root));
  try {
    const controller = new AbortController();
    const { values } = parseArgs({ options: { replay: { type: "boolean" }, run: { type: "string" }, realtime: { type: "boolean" }, fresh: { type: "boolean" } } });
    const mode = values.replay ? "replay" : "live";
    if (values.run && mode !== "replay") throw new Error("--run requires replay mode");
    if (values.realtime && mode !== "replay") throw new Error("--realtime requires replay mode");
    const result = await runAgent({ root, mode, runId: values.run, signal: controller.signal, realtime: values.realtime, fresh: values.fresh });
    if (reportRun(result, mode)) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Agent run failed");
    process.exitCode = 1;
  } finally {
    unlisten();
  }
}
