import { withStoreLock } from "../policy/lock.js";
import { applyReviews, evidenceReview } from "../policy/reviews.js";
import { findHold, heldReviews, loadStore, reviewKey, saveStore } from "../policy/store.js";
import { openTrace, type Log } from "../trace/index.js";
import { evidenceDisagreements } from "../workspace/agreement.js";
import { idPattern } from "../workspace/evidence.js";
import { loadWorkspace } from "../workspace/index.js";
import { generateChart } from "./chart.js";
import { exportBlock, exportBrief } from "./index.js";
import { writeReviewPages } from "./review.js";

let log: Log | undefined;
let status = "completed";
try {
  const id = process.argv[2];
  if (!id || !idPattern.test(id)) throw new Error("Usage: npm run export -- <brief id>");
  const root = process.cwd();
  const { signal } = new AbortController();
  const { log: trace, id: runId } = await openTrace(root, signal);
  log = trace;
  await trace("run_start", { command: "export", briefId: id });
  await withStoreLock(root, signal, async () => {
    const store = await loadStore(root, signal);
    const workspace = await loadWorkspace(root, signal);
    const brief = workspace.briefs.find(brief => brief.id === id);
    if (!brief) throw new Error("Unknown brief " + id);
    const review = evidenceReview(brief, evidenceDisagreements(brief));
    if (review) {
      const key = reviewKey(review);
      const previous = heldReviews(store, id);
      if (!previous.some(existing => reviewKey(existing) === key && existing.reason === review.reason)) {
        applyReviews(store, id, [...previous.filter(existing => reviewKey(existing) !== key), review], runId);
        delete store.revisions[id];
        await saveStore(root, store, signal);
        await trace("write", { type: "review", key, briefId: id, reason: review.reason });
        await trace("write", { type: "hold", briefId: id, ...findHold(store, id) });
      }
    }
    const chartPath = exportBlock(brief, store, process.env) ? undefined : await generateChart(root, brief, signal);
    if (chartPath) await trace("write", { type: "chart", briefId: id, path: chartPath });
    const result = await exportBrief(root, brief, store, chartPath, signal, trace);
    await writeReviewPages(root, workspace.briefs, store, [{
      briefId: id, decision: result.status === "exported" ? "unaffected" : findHold(store, id) ? "held" : "review",
      reason: result.status === "exported" ? "passed the export checks" : result.reason, export: result,
    }], signal);
    if (result.status !== "exported") throw new Error("Export " + result.status + " for " + id + " — " + result.reason);
    console.log(result.path);
  }, { command: "export", log: trace });
} catch (error) {
  status = error instanceof Error ? error.message : "Export failed";
  console.error(status);
  process.exitCode = 1;
} finally {
  await log?.("run_end", { status, totalCost: 0 });
}
