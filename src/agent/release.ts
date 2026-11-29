import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { writeReviewPages } from "../export/review.js";
import { redact } from "../net/http.js";
import { recoverHoldOrigins, releaseBlock } from "../policy/holds.js";
import { withStoreLock } from "../policy/lock.js";
import { findBriefCheck, findHold, loadStore, saveStore, type Audit } from "../policy/store.js";
import { openTrace } from "../trace/index.js";
import { idPattern } from "../workspace/evidence.js";
import { loadWorkspace } from "../workspace/index.js";
import { assertStopCleared, onShutdown } from "./stop.js";

const usage = 'Usage: npm run release -- <brief> --reason "<text>"';

export async function releaseHold({ root, briefId, reason, env = process.env, signal = new AbortController().signal }: {
  root: string; briefId: string; reason: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal;
}): Promise<void> {
  if (!idPattern.test(briefId) || !reason.trim()) throw new Error(usage);
  const secrets = new Set([env, process.env].flatMap(source =>
    ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "KEENABLE_API_KEY", "CROSSREF_MAILTO"]
      .flatMap(key => source[key]?.trim() || [])));
  const reviewerReason = redact(reason.trim(), secrets);
  const { log } = await openTrace(root, signal);
  let status = "completed";
  let audited = false;
  await log("run_start", { command: "release", briefId });
  try {
    await withStoreLock(root, signal, async () => {
      const store = await loadStore(root, signal);
      await recoverHoldOrigins(root, store, signal);
      const hold = findHold(store, briefId);
      const check = findBriefCheck(store, briefId);
      const audit = async (event: Audit["event"], reason: string) => {
        const entry = { time: new Date().toISOString(), briefId, reason, holdRunId: hold?.runId, checkRunId: check?.runId };
        store.audit.push({ event, ...entry });
        await saveStore(root, store, signal);
        audited = true;
        await log(event, entry);
      };
      const refuse = (reason: string) => new Error(`release refused: ${reason}`);
      let workspace: Awaited<ReturnType<typeof loadWorkspace>>;
      try {
        assertStopCleared(root);
        if (!hold) throw refuse(`no hold exists for ${briefId}`);
        workspace = await loadWorkspace(root, signal);
        const brief = workspace.briefs.find(item => item.id === briefId);
        if (!brief) throw refuse(`unknown brief ${briefId}`);
        const block = releaseBlock(brief, store, check, env);
        if (block) throw refuse(block);
      } catch (error) {
        if (!signal.aborted) await audit("release_refused", error instanceof Error ? error.message : "release refused");
        throw error;
      }
      delete store.holds[briefId];
      delete store.revisions[briefId];
      await audit("release", reviewerReason);
      await writeReviewPages(root, workspace.briefs, store, [], signal, undefined, env);
    }, { command: "release", log });
  } catch (error) {
    status = signal.aborted ? "cancelled" : error instanceof Error ? error.message : "release failed";
    if (!audited && !signal.aborted) await log("release_refused", { briefId, reason: status });
    throw error;
  } finally {
    await log("run_end", { status });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const unlisten = onShutdown(() => controller.abort(new Error("cancelled")));
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { reason: { type: "string" } } });
    if (positionals.length !== 1 || !values.reason) throw new Error(usage);
    await releaseHold({ root: process.cwd(), briefId: positionals[0], reason: values.reason, signal: controller.signal });
    console.log(`Released ${positionals[0]}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Release failed");
    process.exitCode = 1;
  } finally {
    unlisten();
  }
}
