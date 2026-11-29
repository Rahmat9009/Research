import { evidenceReview, makeReview } from "../policy/reviews.js";
import type { DoiCheck, Review, Revision } from "../policy/store.js";
import { sha256 } from "../recordings/index.js";
import { discoverNotices, getCrossrefWork, workTitle, type Notice } from "../sources/crossref.js";
import { fetchNoticeText } from "../sources/notices.js";
import { normalizeText } from "../sources/text.js";
import type { Log } from "../trace/index.js";
import { evidenceDisagreements, type EvidenceDisagreement } from "../workspace/agreement.js";
import type { Brief, DoiEntry } from "../workspace/index.js";
import type { Interpreter, Interpretation } from "./interpret.js";
import { matchNotice, noticeType, selectNotice, type Decision } from "./match.js";

export type Plan = { brief: Brief; reviews: Review[]; repairs: Decision[]; reasons: string[]; disagreements: EvidenceDisagreement[];
  noticeRecords: NonNullable<Revision["additionalRecords"]> };
export type ScanCounts = { doisScanned: number; scansUnresolved: number; noticesFound: number; interpretationsUnresolved: number };

export function scanCounts(): ScanCounts {
  return { doisScanned: 0, scansUnresolved: 0, noticesFound: 0, interpretationsUnresolved: 0 };
}

export function planBrief(brief: Brief): Plan {
  const plan: Plan = { brief, reviews: [], repairs: [], reasons: [], disagreements: evidenceDisagreements(brief), noticeRecords: {} };
  addWorkspaceReview(plan);
  return plan;
}

export function addEvidenceReview(plan: Plan): void {
  const review = evidenceReview(plan.brief, plan.disagreements);
  if (review) plan.reviews.push(review);
}

function checkCorrectedRow(decision: Decision, plan: Plan): Decision {
  const { row, change } = decision;
  if (decision.outcome !== "unaffected" || !change?.verified || change.oldValue === null) return decision;
  const issues = evidenceDisagreements(plan.brief, [row], String(change.oldValue));
  if (!issues.length) return decision;
  plan.disagreements = plan.disagreements.filter(issue => issue.row !== row);
  return { ...decision, outcome: "review", hold: true, reason: issues.map(issue => issue.reason).join("; ") };
}

function addWorkspaceReview(plan: Plan): void {
  const { brief } = plan;
  if (!brief.issues.length) return;
  const unresolvedItems = [...new Set(brief.issues.map(issue => issue.reason))];
  const evidenceIds = brief.issues.flatMap(issue => issue.evidenceId ? [issue.evidenceId] : brief.evidenceIds);
  plan.reviews.push(makeReview(brief, { kind: "unresolved", evidenceIds, reason: unresolvedItems.join("; "),
    hold: true, unresolvedItems }));
}

export function noticeFingerprint(notices: Notice[]): string {
  return sha256(notices.map(notice => JSON.stringify([notice.doi.toLowerCase(), noticeType(notice), notice.date ?? null]))
    .sort().join("\n"));
}

export async function scanDoi(entry: DoiEntry, plans: Map<string, Plan>, interpreter: Interpreter, signal: AbortSignal,
  log: Log, counts: ScanCounts, discoveredNotices: Set<string>, observedAt: string): Promise<DoiCheck | undefined> {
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
      plans.get(brief.id)!.reviews.push(makeReview(brief, { kind: "unresolved", originalDoi: entry.doi, reason, hold, decisions,
        unresolvedItems: [reason] }));
      await log("decision", { doi: entry.doi, briefId: brief.id, outcome: "review", reason, hold });
    }
    return;
  }
  const check: DoiCheck = { observedAt, notices: noticeFingerprint(discovery.notices) };
  const notice = selectNotice(discovery.notices);
  if (!notice) return { ...check, checkedAt: observedAt };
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
    interpretation = title ? await interpreter.interpret({ text: source.text, noticeType: type, doi: entry.doi, noticeDoi: doi, title })
      : { status: "unresolved", reason: "unresolved: original work title is unavailable" };
  } else {
    interpretation = { status: "unresolved", reason: "unresolved: " + (source.status === "text found" ? source.verification
      : source.status === "unresolved" ? source.reason : source.status) };
  }
  if (interpretation.status === "unresolved") counts.interpretationsUnresolved++;
  await log("step", { step: "interpret", noticeDoi: doi, status: interpretation.status,
    ...(interpretation.status === "unresolved" ? { reason: interpretation.reason } : {}) });
  if (interpretation.status === "interpreted") {
    for (const [index, { verified, reason }] of interpretation.record.changes.entries()) {
      await log("decision", { noticeDoi: doi, change: index + 1, outcome: verified ? "verified" : "unverified", reason,
        briefIds: entry.briefs.map(brief => brief.id) });
    }
  }
  const retractionQuotes = type === "retraction" && source.status === "text found" && source.verification === "verified"
    ? [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(normalizeText(source.text).replace(/\s+/g, " "))]
      .map(({ segment }) => segment.trim()) : [];
  const retractionQuote = retractionQuotes.find(sentence => /\b(?:retract(?:ed|ing|s)?)\s+(?:this|the)\s+(?:paper|article|work)\b/i.test(sentence))
    ?? retractionQuotes.find(sentence => /\b(?:retract(?:ed|ing|s)?|retraction)\b/i.test(sentence));
  await matchBriefs(entry, plans, notice, interpretation, log, retractionQuote);
  return interpretation.status === "interpreted" ? { ...check, checkedAt: observedAt } : check;
}

export async function matchBriefs(entry: DoiEntry, plans: Map<string, Plan>, notice: Notice, interpretation: Interpretation,
  log: Log, retractionQuote?: string): Promise<void> {
  const doi = notice.doi.toLowerCase();
  const type = noticeType(notice);
  const unresolvedItems = interpretation.status === "unresolved" ? [interpretation.reason] :
    interpretation.record.changes.flatMap((change, index) => change.verified ? [] : [`change ${index + 1}: ${change.reason}`]);
  const decisions = matchNotice(notice, interpretation, entry.rows).map(decision => {
    const plan = plans.get(decision.row.brief_id);
    return plan ? checkCorrectedRow(decision, plan) : decision;
  });
  for (const { row, outcome, hold, reason } of decisions) {
    await log("decision", { doi: entry.doi, noticeDoi: doi, briefId: row.brief_id, evidenceId: row.evidence_id, outcome, hold, reason });
  }
  for (const brief of entry.briefs) {
    const plan = plans.get(brief.id)!;
    if (interpretation.status === "interpreted") plan.noticeRecords[entry.doi] = { noticeDoi: doi, record: interpretation.record };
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
    plan.reviews.push(makeReview(brief, { noticeDoi: doi, originalDoi: entry.doi, kind: type, decisions: reviewed, reason, hold,
      unresolvedItems: issues, verifiedQuote: retractionQuote, interpretation: interpretation.record }));
    if (type === "correction") plan.repairs.push(...reviewed.filter(decision => decision.outcome === "affected"));
  }
}

