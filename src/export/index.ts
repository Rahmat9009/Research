import { readFile } from "node:fs/promises";
import { join } from "node:path";
import MarkdownIt from "markdown-it";
import { checkStop } from "../agent/stop.js";
import { findHold, type Store } from "../policy/store.js";
import type { Log } from "../trace/index.js";
import { uses } from "../workspace/evidence.js";
import { atomicWrite } from "../workspace/files.js";
import type { Brief } from "../workspace/index.js";
import { chartFilename, escapeMarkup } from "./chart.js";

export type ExportResult = { status: "exported"; path: string } | { status: "refused" | "failed"; reason: string };

export async function exportBrief(root: string, brief: Brief, store: Store, chartPath: string | undefined,
  signal: AbortSignal, log: Log): Promise<ExportResult> {
  checkStop(signal);
  await log("export_attempt", { briefId: brief.id });
  const hold = findHold(store, brief.id);
  let result: ExportResult;
  if (hold) result = { status: "refused", reason: hold.reason };
  else if (brief.issues.length) result = { status: "refused", reason: brief.issues.map(issue => issue.reason).join("; ") };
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
      const path = join(root, "exports", `${brief.id}.html`);
      await atomicWrite(path, `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeMarkup(brief.title)}</title></head><body><main>\n${html}${figure}</main></body></html>\n`, signal);
      result = { status: "exported", path };
      await log("write", { type: "export", briefId: brief.id, path });
    } catch {
      signal.throwIfAborted();
      result = { status: "failed", reason: "could not render or write export" };
    }
  }
  await log("export_result", { briefId: brief.id, ...result });
  return result;
}
