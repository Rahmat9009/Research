import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { workspaceHash } from "../agent/revision.js";
import { configuredHours } from "../config.js";
import { runIdSchema } from "../recordings/index.js";
import { evidenceDisagreements } from "../workspace/agreement.js";
import type { Brief } from "../workspace/index.js";
import { findBriefCheck, findHold, heldReviews, type BriefCheck, type Store } from "./store.js";

export function holdReason(brief: Brief, store: Store, check = findBriefCheck(store, brief.id)): string | undefined {
  const hold = findHold(store, brief.id);
  if (!hold) return;
  if (check?.workspaceHash !== workspaceHash(brief)) check = undefined;
  if (check?.outcome === "held") return check.reason;
  const existing = `held: existing hold from run ${hold.runId ?? "unknown"} (${hold.reason}).`;
  if (check?.outcome === "unaffected") {
    const action = evidenceDisagreements(brief).length ? "The current brief disagrees with its evidence."
      : heldReviews(store, brief.id).some(review => review.kind === "retraction")
      ? "A retraction hold requires removing or replacing the claim and a fresh check."
      : "This run found the brief unaffected; a reviewer can release it.";
    return `${existing} ${action}`;
  }
  if (check) return `${existing} This run's finding: ${check.reason}`;
  return `${existing} A current check of this brief is required.`;
}

export function releaseBlock(brief: Brief, store: Store, check: BriefCheck | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (heldReviews(store, brief.id).some(review => review.kind === "retraction")) {
    return "retraction hold requires removing or replacing the claim and a fresh check";
  }
  if (!check) return "no successful check for this brief";
  if (brief.issues.length) return "the current brief or evidence has unresolved workspace issues";
  if (check.workspaceHash !== workspaceHash(brief)) return "the brief or its evidence changed since the latest check";
  if (check.outcome !== "unaffected") return `the latest check found the brief ${check.outcome} (${check.reason})`;
  const disagreement = evidenceDisagreements(brief)[0];
  if (disagreement) return disagreement.reason;
  const hours = configuredHours(env, "EXPORT_MAX_CHECK_AGE_HOURS", 24);
  if (Date.now() - Date.parse(check.observedAt) > hours * 3_600_000) {
    return `the latest successful check is older than ${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  if (brief.dois.some(doi => !store.checks[doi]?.checkedAt || check.notices[doi] !== store.checks[doi].notices)) {
    return "the recorded notice checks changed since the latest check";
  }
}

export async function recoverHoldOrigins(root: string, store: Store, signal: AbortSignal): Promise<void> {
  const pending = new Map(Object.entries(store.holds).filter(([, hold]) => !hold.runId));
  if (!pending.size) return;
  const directory = join(root, "traces");
  const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const name of files.filter(file => file.isFile() && file.name.endsWith(".jsonl")).map(file => file.name).sort().reverse()) {
    const runId = name.slice(0, -6);
    if (!runIdSchema.safeParse(runId).success) continue;
    const trace = await readFile(join(directory, name), { encoding: "utf8", signal }).catch(() => "");
    signal.throwIfAborted();
    for (const line of trace.split("\n")) {
      if (!line.includes('"type":"hold"')) continue;
      try {
        const entry = JSON.parse(line);
        const hold = pending.get(entry.briefId);
        if (entry.event === "write" && entry.type === "hold" && hold && entry.reason === hold.reason &&
          JSON.stringify(entry.reviewKeys) === JSON.stringify(hold.reviewKeys)) {
          hold.runId = runId;
          pending.delete(entry.briefId);
        }
      } catch {
        // A historical trace can end with an incomplete line.
      }
    }
    if (!pending.size) return;
  }
}
