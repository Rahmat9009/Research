import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import MarkdownIt from "markdown-it";
import { checkStop } from "../agent/stop.js";
import { configuredHours } from "../config.js";
import { holdReason } from "../policy/holds.js";
import type { BriefCheck, Store } from "../policy/store.js";
import type { Log } from "../trace/index.js";
import { evidenceDisagreements } from "../workspace/agreement.js";
import { uses } from "../workspace/evidence.js";
import { atomicWrite } from "../workspace/files.js";
import type { Brief } from "../workspace/index.js";
import { chartFilename, escapeMarkup } from "./chart.js";

export type ExportResult = { status: "exported"; path: string } | { status: "refused" | "failed"; reason: string };

export function lastSuccessfulCheck(brief: Brief, store: Store): string | undefined {
  if (!brief.dois.length) return;
  const checks = brief.dois.map(doi => store.checks[doi]?.checkedAt);
  if (checks.every((check): check is string => !!check)) return checks.sort()[0];
}

export function exportBlock(brief: Brief, store: Store, env: NodeJS.ProcessEnv, check?: BriefCheck, now = Date.now()): string | undefined {
  const held = holdReason(brief, store, check);
  if (held && check?.outcome === "held") return held;
  const disagreements = evidenceDisagreements(brief).map(issue => issue.reason).filter(reason => !held?.includes(reason));
  if (held || disagreements.length) return [held, ...disagreements].filter(Boolean).join("; ");
  if (brief.issues.length) return brief.issues.map(issue => issue.reason).join("; ");
  if (!brief.dois.length) return;
  const hours = configuredHours(env, "EXPORT_MAX_CHECK_AGE_HOURS", 24);
  const unchecked = brief.dois.filter(doi => !store.checks[doi]?.checkedAt);
  const expired = brief.dois.filter(doi => {
    const checkedAt = store.checks[doi]?.checkedAt;
    return checkedAt && now - Date.parse(checkedAt) > hours * 3_600_000;
  });
  const reasons = [
    unchecked.length && `no successful check for DOI(s) ${unchecked.join(", ")}`,
    expired.length && `successful check older than ${hours} ${hours === 1 ? "hour" : "hours"} for DOI(s) ${expired.join(", ")}`,
  ].filter(Boolean);
  if (reasons.length) return reasons.join("; ");
}

export async function exportBrief(root: string, brief: Brief, store: Store, chartPath: string | undefined,
  signal: AbortSignal, log: Log, env = process.env, check?: BriefCheck, now?: number): Promise<ExportResult> {
  checkStop(signal);
  await log("export_attempt", { briefId: brief.id });
  const reason = exportBlock(brief, store, env, check, now);
  const path = join(root, "exports", `${brief.id}.html`);
  let result: ExportResult;
  if (reason) result = { status: "refused", reason };
  else if (!chartPath && brief.rows.some(row => uses(row, "chart"))) result = { status: "failed", reason: "could not generate chart" };
  else {
    try {
      const markdown = new MarkdownIt({ html: false });
      let chartEmbedded = false;
      const chart = chartPath ? await readFile(chartPath, { encoding: "utf8", signal }) : undefined;
      const chartSrc = chart && `data:image/svg+xml;base64,${Buffer.from(chart).toString("base64")}`;
      const image = markdown.renderer.rules.image!;
      markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
        const source = tokens[index].attrGet("src");
        if (source === `../charts/${chartFilename(brief.id)}`) {
          if (!chartSrc) return "";
          tokens[index].attrSet("src", chartSrc);
          chartEmbedded = true;
        }
        return image(tokens, index, options, env, renderer);
      };
      const html = markdown.render(brief.body);
      const figure = chartSrc && !chartEmbedded ? `<figure><img src="${chartSrc}" alt="Evidence values"></figure>\n` : "";
      await atomicWrite(path, `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeMarkup(brief.title)}</title></head><body><main>\n${html}${figure}</main></body></html>\n`, signal);
      result = { status: "exported", path };
      await log("write", { type: "export", briefId: brief.id, path });
    } catch {
      signal.throwIfAborted();
      result = { status: "failed", reason: "could not render or write export" };
    }
  }
  if (result.status !== "exported") {
    checkStop(signal);
    await rm(path, { force: true });
  }
  await log("export_result", { briefId: brief.id, ...result });
  return result;
}
