import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { recordingsDirectory } from "../config.js";
import { generateChart } from "../export/chart.js";
import { exportBrief, type ExportResult } from "../export/index.js";
import { withHttpTrace, type HttpMode } from "../net/http.js";
import { applyReviews, makeReview } from "../policy/reviews.js";
import { findHold, loadStore, saveStore, withStoreLock, type Review } from "../policy/store.js";
import { diskArchive, loadManifest, RunRecording, type RecordingArchive } from "../recordings/index.js";
import { discoverNotices, getCrossrefWork, workTitle } from "../sources/crossref.js";
import { fetchNoticeText } from "../sources/notices.js";
import { normalizeText } from "../sources/text.js";
import { openTrace, type Log } from "../trace/index.js";
import { loadWorkspace, type Brief, type DoiEntry } from "../workspace/index.js";
import { BudgetExceeded, Interpreter, type Interpretation } from "./interpret.js";
import { matchNotice, noticeType, selectNotice, type Decision } from "./match.js";
import { stageRepair } from "./stage.js";
import { assertStopCleared, checkStop, requestStop, stopped, watchStop } from "./stop.js";

type Plan = { brief: Brief; reviews: Review[]; repairs: Decision[]; reasons: string[] };
type BriefSummary = { briefId: string; decision: "held" | "review" | "unaffected"; reason: string; export: ExportResult };
type ScanCounts = { doisScanned: number; scansUnresolved: number; noticesFound: number; interpretationsUnresolved: number };

function addWorkspaceReview(plan: Plan): void {
  const { brief } = plan;
  if (!brief.issues.length) return;
  const unresolvedItems = [...new Set(brief.issues.map(issue => issue.reason))];
  const evidenceIds = brief.issues.flatMap(issue => issue.evidenceId ? [issue.evidenceId] : brief.evidenceIds);
  plan.reviews.push(makeReview(brief, { kind: "unresolved", evidenceIds, reason: unresolvedItems.join("; "),
    hold: true, unresolvedItems }));
}

async function scanDoi(entry: DoiEntry, plans: Map<string, Plan>, interpreter: Interpreter, signal: AbortSignal,
  log: Log, counts: ScanCounts, discoveredNotices: Set<string>): Promise<void> {
  signal.throwIfAborted();
  counts.doisScanned++;
  await log("step_start", { step: "discover", doi: entry.doi });
  const discovery = await discoverNotices(entry.doi, signal);
  counts.noticesFound += discovery.notices.length;
  for (const notice of discovery.notices) discoveredNotices.add(notice.doi.toLowerCase());
  await log("step", { step: "discover", doi: entry.doi, status: discovery.status, reason: discovery.reason, notices: discovery.notices });
  if (discovery.status === "unresolved") {
    counts.scansUnresolved++;
    const reason = "unresolved: notice discovery for " + entry.doi + " — " + discovery.reason;
    for (const brief of entry.briefs) {
      const decisions = entry.rows.filter(row => row.brief_id === brief.id).map((row): Decision => ({ row, outcome: "review",
        reason, hold: row.role === "result" }));
      const hold = !decisions.length || decisions.some(decision => decision.hold);
      plans.get(brief.id)!.reviews.push(makeReview(brief, { kind: "unresolved", reason, hold, decisions,
        unresolvedItems: [reason] }));
      await log("decision", { doi: entry.doi, briefId: brief.id, outcome: "review", reason, hold });
    }
    return;
  }
  const notice = selectNotice(discovery.notices);
  if (!notice) return;
  const doi = notice.doi.toLowerCase();
  const type = noticeType(notice);
  for (const superseded of discovery.notices.filter(candidate => candidate !== notice)) {
    await log("decision", { doi: entry.doi, noticeDoi: superseded.doi, outcome: "superseded", winner: doi,
      briefIds: entry.briefs.map(brief => brief.id),
      reason: type === "retraction" && noticeType(superseded) !== "retraction" ? "retraction takes precedence" : "latest notice takes precedence" });
  }
  await log("step_start", { step: "fetch_notice", doi: entry.doi, noticeDoi: doi });
  const source = await fetchNoticeText(doi, entry.doi, signal);
  await log("step", { step: "fetch_notice", doi: entry.doi, noticeDoi: doi, status: source.status, attempts: source.attempts });
  let interpretation: Interpretation;
  await log("step_start", { step: "interpret", doi: entry.doi, noticeDoi: doi });
  if (interpreter.unavailableReason) {
    interpretation = { status: "unresolved", reason: interpreter.unavailableReason };
  } else if (source.status === "text found" && source.verification === "verified") {
    const title = entry.title || workTitle(await getCrossrefWork(entry.doi, signal).catch(() => {
      signal.throwIfAborted();
      return undefined;
    }));
    interpretation = title ? await interpreter.interpret({ text: source.text, noticeType: type, doi: entry.doi, title })
      : { status: "unresolved", reason: "unresolved: original work title is unavailable" };
  } else {
    interpretation = { status: "unresolved", reason: "unresolved: " + (source.status === "text found" ? source.verification
      : source.status === "unresolved" ? source.reason : source.status) };
  }
  if (interpretation.status === "unresolved") counts.interpretationsUnresolved++;
  await log("step", { step: "interpret", noticeDoi: doi, status: interpretation.status,
    ...(interpretation.status === "unresolved" ? { reason: interpretation.reason } : {}) });
  const unresolvedItems = interpretation.status === "unresolved" ? [interpretation.reason] :
    interpretation.record.changes.flatMap((change, index) => change.verified ? [] : [`change ${index + 1}: ${change.reason}`]);
  if (interpretation.status === "interpreted") {
    for (const [index, { verified, reason }] of interpretation.record.changes.entries()) {
      await log("decision", { noticeDoi: doi, change: index + 1, outcome: verified ? "verified" : "unverified", reason,
        briefIds: entry.briefs.map(brief => brief.id) });
    }
  }
  const decisions = matchNotice(notice, interpretation, entry.rows);
  for (const { row, outcome, hold, reason } of decisions) {
    await log("decision", { doi: entry.doi, noticeDoi: doi, briefId: row.brief_id, evidenceId: row.evidence_id, outcome, hold, reason });
  }
  const retractionQuote = type === "retraction" && source.status === "text found" && source.verification === "verified"
    ? /\b(?:the authors|we) (?:have )?retracted (?:this|the) (?:paper|article)\b[^.!?]*[.!?]/i
      .exec(normalizeText(source.text).replace(/\s+/g, " "))?.[0] : undefined;
  for (const brief of entry.briefs) {
    const plan = plans.get(brief.id)!;
    const briefDecisions = decisions.filter(({ row }) => row.brief_id === brief.id);
    const reviewed = briefDecisions.filter(({ outcome }) => outcome !== "unaffected");
    plan.reasons.push(...briefDecisions.map(({ reason }) => reason));
    if (briefDecisions.length && !reviewed.length) continue;
    const hold = !briefDecisions.length || reviewed.some(decision => decision.hold);
    const reason = reviewed.length ? [...new Set(reviewed.map(decision => decision.reason))].join("; ")
      : "unresolved: brief cites a work with a notice without a mapped evidence row";
    const issues = [...unresolvedItems, ...reviewed.filter(decision => decision.hold && decision.outcome === "review")
      .map(decision => `${decision.row.evidence_id}: ${decision.reason}`)];
    if (!briefDecisions.length) {
      issues.push(reason);
      await log("decision", { doi: entry.doi, noticeDoi: doi, briefId: brief.id, outcome: "review", hold, reason });
    }
    plan.reviews.push(makeReview(brief, { noticeDoi: doi, kind: type, decisions: reviewed, reason, hold,
      unresolvedItems: issues, verifiedQuote: retractionQuote }));
    if (type === "correction") plan.repairs.push(...reviewed.filter(decision => decision.outcome === "affected"));
  }
}

export async function runAgent({ root, mode, signal: parentSignal, env = process.env, runId, archive, realtime = false }: {
  root: string; mode: HttpMode; signal: AbortSignal; env?: NodeJS.ProcessEnv; runId?: string; archive?: RecordingArchive; realtime?: boolean;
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
  await log("run_start", { mode, runId: id, maxRunUsd: Number.isFinite(budget) && budget >= 0 ? budget : null });
  let stopLog: Promise<void> | undefined;
  const unwatch = watchStop(root, signal, time => {
    requestedAt = time;
    stopLog = log("stop_requested", { requestedAt: new Date(time).toISOString() });
    controller.abort(new Error(stopped));
  });
  const summaries: BriefSummary[] = [];
  let interpreter: Interpreter | undefined;
  let recording: RunRecording | undefined;
  const counts: ScanCounts = { doisScanned: 0, scansUnresolved: 0, noticesFound: 0, interpretationsUnresolved: 0 };
  const discoveredNotices = new Set<string>();
  let failure: string | undefined;
  try {
    checkStop(signal);
    const directory = recordingsDirectory(env, root);
    const files = archive ?? diskArchive(directory);
    const manifest = mode === "replay" ? await loadManifest(files, runId, signal) : {
      version: 1 as const, id, startedAt, traceFile: `${id}.jsonl`, keenablePublic: !process.env.KEENABLE_API_KEY?.trim(), entries: [],
    };
    recording = new RunRecording(files, manifest);
    if (mode === "replay") {
      await log("replay_manifest", { runId: manifest.id, path: join(directory, "runs", `${manifest.id}.json`) });
      if (recording.manifest.startupError) throw new Error(recording.manifest.startupError);
    }
    const active = new Interpreter(join(directory, "model"), mode, signal, log, env, undefined, recording);
    interpreter = active;
    if (mode === "live") recording.manifest.model = active.selection;
    await withHttpTrace(mode, event => log("http_call", event),
      (url, sha256) => log("write", { type: "http_recording", url, sha256 }), async () => {
      await log("step_start", { step: "load_workspace" });
      const workspace = await loadWorkspace(root, signal);
      await log("step", { step: "load_workspace", briefs: workspace.briefs.length, dois: workspace.dois.size, issues: workspace.issues });
      const plans = new Map<string, Plan>();
      for (const brief of workspace.briefs) {
        const plan: Plan = { brief, reviews: [], repairs: [], reasons: [] };
        plans.set(brief.id, plan);
        addWorkspaceReview(plan);
      }
      for (const entry of workspace.dois.values()) {
        await scanDoi(entry, plans, active, signal, log, counts, discoveredNotices);
      }

      await log("step_start", { step: "apply_policy" });
      await withStoreLock(root, signal, async () => {
        const store = await loadStore(root, signal);
        const reviews = [...plans.values()].flatMap(plan => applyReviews(store, plan.brief.id, plan.reviews));
        if (reviews.length) await saveStore(root, store, signal);
        for (const key of new Set(reviews)) {
          const review = store.reviews[key];
          await log("write", { type: "review", key, briefId: review.briefId, reason: review.reason });
        }
        for (const { brief, reviews: planned } of plans.values()) {
          const hold = findHold(store, brief.id);
          if (hold && planned.some(review => review.hold)) await log("write", { type: "hold", briefId: brief.id, ...hold });
        }
        await log("step", { step: "apply_policy", reviews: reviews.length });
        for (const { brief, repairs, reviews: planned } of plans.values()) {
          if (!repairs.length) continue;
          await log("step_start", { step: "stage_repair", briefId: brief.id });
          const staged = await stageRepair(root, brief, repairs, signal, log);
          const stagedReviews = planned.filter(review => review.kind === "correction" && review.values.some(value => value.proposed !== null));
          for (const review of stagedReviews) {
            review.stagedPaths = staged.paths;
            review.agreement = staged.agreement;
            review.unresolvedItems = [...new Set([...review.unresolvedItems, ...staged.issues])];
          }
          await saveStore(root, store, signal);
          for (const review of stagedReviews) await log("write", { type: "review_stage", briefId: brief.id, noticeDoi: review.noticeDoi, agreement: staged.agreement });
        }
        for (const { brief, reasons, reviews: planned } of plans.values()) {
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
          const decision = hold ? "held" : planned.length ? "review" : "unaffected";
          const reason = hold?.reason ?? ([...new Set([...planned.map(review => review.reason), ...reasons])].join("; ") || "no known notice affects this brief");
          await log("decision", { briefId: brief.id, outcome: decision, reason });
          const result = await exportBrief(root, brief, store, chartPath, signal, log);
          summaries.push({ briefId: brief.id, decision, reason, export: result });
        }
      });
    }, directory, recording, undefined, { log, realtime });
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const onInterrupt = () => requestStop(root);
  process.on("SIGINT", onInterrupt);
  try {
    const controller = new AbortController();
    const { values } = parseArgs({ options: { replay: { type: "boolean" }, run: { type: "string" }, realtime: { type: "boolean" } } });
    const mode = values.replay ? "replay" : "live";
    if (values.run && mode !== "replay") throw new Error("--run requires replay mode");
    if (values.realtime && mode !== "replay") throw new Error("--realtime requires replay mode");
    const result = await runAgent({ root, mode, runId: values.run, signal: controller.signal, realtime: values.realtime });
    for (const summary of result.summaries) {
      const output = summary.export.status === "exported" ? summary.export.status : `${summary.export.status} (${summary.export.reason})`;
      console.log(`${summary.briefId} | ${summary.decision} | ${summary.reason} | ${output}`);
    }
    if (result.error) console.error(result.error);
    if (result.modelUnavailable) console.error(result.modelUnavailable);
    console.log(`DOIs scanned: ${result.doisScanned}\nscans unresolved: ${result.scansUnresolved}\nnotices found: ${result.noticesFound}\ninterpretations unresolved: ${result.interpretationsUnresolved}`);
    console.log(`Trace: ${result.tracePath}`);
    if (result.manifestId) console.log(`Manifest: ${result.manifestId}`);
    if (mode === "replay") console.log(`spent $0\nrecorded cost of the original run: $${result.recordedCost.toFixed(8)}`);
    else console.log(`spent $${result.totalCost.toFixed(8)}`);
    if (result.error || result.modelUnavailable || result.summaries.some(summary => summary.export.status === "failed")) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Agent run failed");
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}
