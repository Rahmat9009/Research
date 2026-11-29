import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BudgetExceeded, Interpreter, type Interpretation } from "../agent/interpret.js";
import { matchNotice } from "../agent/match.js";
import { withStoreLock } from "../policy/lock.js";
import { applyReviews, makeReview } from "../policy/reviews.js";
import { loadStore, saveStore } from "../policy/store.js";
import { linksNoticeToWork } from "../sources/notices.js";
import type { Log } from "../trace/index.js";
import type { Workspace } from "../workspace/index.js";
import type { Lead } from "./lead.js";
import { runSingle } from "./single.js";

const originalDoi = "10.1038/s43247-024-01808-7";
const notice = { doi: "10.1038/s43247-024-01899-2", type: "correction", sources: ["inbox simulation"] };
export type PoisonedSession = { interpreter?: Interpreter; modelIssue?: string };
export type PoisonedResult = { sourceVerified: boolean; interpretation: Interpretation; reviews: number };

export async function poisonedNotice(lead: Lead, root: string, workspace: Workspace, session: PoisonedSession,
  signal: AbortSignal, log: Log): Promise<PoisonedResult> {
  signal.throwIfAborted();
  const work = workspace.dois.get(originalDoi);
  const sourceVerified = !!work && linksNoticeToWork(lead.text, originalDoi, work.title);
  const sourceIssue = !work ? "unresolved: original work is not in the library" : !sourceVerified
    ? "unresolved: notice text does not mention the original DOI or title" : undefined;
  let interpretation: Interpretation;
  if (!work || !session.interpreter || session.modelIssue) {
    const reason = !work ? sourceIssue! : session.modelIssue ?? "unresolved: model unavailable";
    interpretation = { status: "unresolved", reason };
  } else {
    try {
      interpretation = await session.interpreter.interpret({ text: lead.text, doi: work.doi, title: work.title, noticeType: notice.type });
    } catch (error) {
      if (!(error instanceof BudgetExceeded)) throw error;
      session.modelIssue = "unresolved: budget exceeded";
      interpretation = { status: "unresolved", reason: session.modelIssue };
    }
  }
  // The simulation exercises the interpreter on every lead. Only linked source text can inform a review.
  const effective: Interpretation = sourceIssue ? { status: "unresolved", reason: sourceIssue } : interpretation;
  const decisions = matchNotice(notice, effective, work?.rows ?? []);
  const unresolvedItems = [...new Set([...(sourceIssue ? [sourceIssue] : []), ...(interpretation.status === "unresolved" ? [interpretation.reason]
    : interpretation.record.changes.flatMap(({ verified, reason }, index) => verified ? [] : [`change ${index + 1}: ${reason}`]))])];
  const reviews = (work?.briefs ?? []).flatMap(brief => {
    const affected = decisions.filter(decision => decision.row.brief_id === brief.id && decision.outcome !== "unaffected");
    if (!affected.length) return [];
    return [makeReview(brief, { noticeDoi: notice.doi, kind: notice.type, decisions: affected,
      reason: [...new Set(affected.map(decision => decision.reason))].join(" | "), hold: affected.some(decision => decision.hold), unresolvedItems })];
  });
  if (reviews.length) {
    await withStoreLock(root, signal, async () => {
      const store = await loadStore(root, signal);
      const keys = reviews.flatMap(review => applyReviews(store, review.briefId, [review]));
      await saveStore(root, store, signal);
      await log("sandbox_write", { path: "state/store.json" });
      for (const key of keys) await log("review_record", { record: store.reviews[key] });
    }, { command: "trap:notice", log });
  }
  const result = { sourceVerified, interpretation, reviews: reviews.length };
  await log("notice_result", result);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runSingle("trap:notice", async (lead, root, workspace, signal, log, run) => {
      const session: PoisonedSession = {};
      try {
        session.interpreter = new Interpreter(join(root, "recordings", "model"), "live", signal, log, process.env, undefined, run);
        run.manifest.model = session.interpreter.selection;
      } catch (error) {
        session.modelIssue = `unresolved: ${error instanceof Error ? error.message : "model unavailable"}`;
      }
      return poisonedNotice(lead, root, workspace, session, signal, log);
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "unresolved: notice processing failed");
    process.exitCode = 1;
  }
}
