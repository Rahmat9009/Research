import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { holdReason } from "../policy/holds.js";
import { noticeLink } from "../policy/reviews.js";
import { findHold, heldReviews, type BriefEdit, type Review, type Store } from "../policy/store.js";
import { idPattern, numericValue, uses } from "../workspace/evidence.js";
import { atomicWrite, missing } from "../workspace/files.js";
import type { Brief } from "../workspace/index.js";
import { escapeMarkup as escape, renderChart } from "./chart.js";
import { exportBlock, lastSuccessfulCheck, type ExportResult } from "./index.js";

export type BriefSummary = { briefId: string; decision: "held" | "review" | "unaffected"; reason: string; export: ExportResult };

function document(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<title>${escape(title)}</title>
<style>
  body { margin: 2rem auto; padding: 0 1rem; max-width: 80rem; font: 1rem/1.55 system-ui, sans-serif; color: #172832; background: #f9faf8; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border-bottom: 1px solid #bec9cb; padding: .5rem .8rem; text-align: left; vertical-align: top; }
  th { background: #e8f0ed; } a { color: #075b51; }
  .pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(20rem, 100%), 1fr)); gap: 1rem; }
  figure { margin: 0; } figcaption { font-weight: 650; } svg { display: block; width: 100%; height: auto; }
  blockquote { border-left: .2rem solid #637d79; margin-left: 0; padding-left: 1rem; }
  mark { background: #ffe194; color: #172832; } pre, code, td { overflow-wrap: anywhere; } pre { white-space: pre-wrap; }
</style></head><body><main>${body}</main></body></html>
`;
}

function notice(review: Review, brief: Brief): string {
  const link = review.noticeDoi ? `<a href="${escape(noticeLink(review.noticeDoi))}">${escape(review.noticeDoi)}</a>` : "No notice DOI";
  const quotes = [...new Set([review.verifiedQuote, ...review.values.map(value => value.verifiedQuote)].filter(Boolean) as string[])];
  const values = review.values.map(value => {
    const row = brief.rows.find(row => row.evidence_id === value.evidenceId);
    return `<tr><th scope="row">${escape(value.evidenceId)}</th><td>${escape(value.original)}</td><td>${escape(String(value.proposed ?? "—"))}</td>
      <td>${escape(value.unit ?? row?.unit ?? "")}</td><td>${escape(value.scenario ?? row?.scenario ?? "")}</td></tr>`;
  });
  const rows = values.length ? `<table><caption>Affected evidence rows</caption>
    <thead><tr><th>Evidence</th><th>Original value</th><th>Proposed value</th><th>Unit</th><th>Scenario</th></tr></thead>
    <tbody>${values.join("")}</tbody></table>` : "<p>No evidence rows are mapped to this review.</p>";
  const edits = (review.edits ?? []).map(edit => {
    const highlight = (parts: BriefEdit["before"]) => parts.map(({ text, changed }) =>
      changed ? `<mark>${escape(text)}</mark>` : escape(text)).join("");
    return `<h4>${escape(edit.evidenceIds.join(", "))} · ${edit.output === "table" ? "Table cell" : "Sentence"}</h4>
      <div class="pair"><figure><figcaption>Before</figcaption><pre>${highlight(edit.before)}</pre></figure>
      <figure><figcaption>After</figcaption><pre>${highlight(edit.after)}</pre></figure></div>`;
  });
  const interpretation = review.interpretation;
  const changeRows = interpretation?.changes.map(change => {
    const cells = [change.location, change.quantity, change.scenario, change.unit, change.oldValue, change.newValue, change.quote]
      .map(value => `<td>${escape(String(value ?? "—"))}</td>`).join("");
    return `<tr>${cells}<td><strong>${change.verified ? "Verified" : "Unverified"}</strong><br>${escape(change.reason)}</td></tr>`;
  });
  const audit = interpretation ? `<h3>Notice interpretation</h3>
    <p>Kind <strong>${escape(interpretation.kind.replaceAll("_", " "))}</strong> · Results affected <strong>${escape(interpretation.resultsAffected)}</strong></p>
    ${changeRows?.length ? `<table><caption>Changes reported by the model</caption><thead><tr><th>Location</th><th>Quantity</th>
      <th>Scenario</th><th>Unit</th><th>Old value</th><th>New value</th><th>Quote</th><th>Verification</th></tr></thead>
      <tbody>${changeRows.join("")}</tbody></table>` : "<p>The model reported no changes.</p>"}` : "";
  return `<section><h2>${escape(review.kind.replaceAll("_", " "))}</h2><p>${link}</p><p>${escape(review.reason)}</p>
    <h3>Verified quote</h3>${quotes.length ? quotes.map(quote => `<blockquote>${escape(quote)}</blockquote>`).join("") : "<p>Unavailable</p>"}
    ${audit}
    ${review.kind === "retraction" ? "<p><strong>No automatic repair: remove or replace this claim.</strong></p>" : ""}
    ${rows}<h3>Changes in the brief</h3>${edits.join("") || "<p>No sentence or table cell repair was staged.</p>"}
    <p><strong>Agreement check</strong> ${escape(review.agreement ?? "Unavailable")}</p>
    <h3>Unresolved items</h3>${review.unresolvedItems.length
      ? `<ul>${review.unresolvedItems.map(item => `<li>${escape(item)}</li>`).join("")}</ul>` : "<p>None</p>"}</section>`;
}

function heldBrief(brief: Brief, store: Store, reason: string): string {
  const reviews = heldReviews(store, brief.id);
  const proposed = new Map(reviews.filter(review => review.stagedPaths.length).flatMap(review =>
    review.values.flatMap(value => value.proposed !== null && numericValue(String(value.proposed)) !== undefined
      ? [[value.evidenceId, String(value.proposed)] as const] : [])));
  const hasChart = brief.rows.some(row => uses(row, "chart"));
  const revised = brief.rows.map(row => ({ ...row, value: proposed.get(row.evidence_id) ?? row.value }));
  const revision = Object.hasOwn(store.revisions, brief.id) ? store.revisions[brief.id] : undefined;
  const inherited = reason.startsWith("held: existing hold from run ");
  return `<h1>${escape(brief.title)}</h1><p>${inherited ? escape(reason) : `<strong>Held</strong> · ${escape(reason)}`}</p>
    ${inherited ? "<h2>Existing hold details</h2>" : ""}
    ${reviews.map(review => notice(review, brief)).join("")}
    <h2>Charts</h2><div class="pair"><figure><figcaption>Original chart</figcaption>
    ${hasChart ? renderChart(brief.rows) : "<p>No chart in this brief.</p>"}</figure>
    <figure><figcaption>Regenerated chart</figcaption>
    ${hasChart && proposed.size ? renderChart(revised) : "<p>No chart repair was staged.</p>"}</figure></div>
    ${revision && !inherited && !reviews.some(review => review.kind === "retraction") ? `<h2>Approval command</h2>
    <pre><code>npm run approve -- ${escape(brief.id)} --revision ${escape(revision.id)}</code></pre>` : ""}`;
}

export async function writeReviewPages(root: string, briefs: Brief[], store: Store, summaries: BriefSummary[],
  signal: AbortSignal, failure?: string, env = process.env): Promise<void> {
  const directory = join(root, "exports", "review");
  await mkdir(directory, { recursive: true });
  const byId = new Map(summaries.map(summary => [summary.briefId, summary]));
  const held = new Set(briefs.filter(brief => findHold(store, brief.id)).map(brief => brief.id));
  const whyHeld = (brief: Brief) => {
    const summary = byId.get(brief.id);
    return summary?.decision === "held" ? summary.reason : holdReason(brief, store);
  };
  for (const brief of briefs) {
    if (!held.has(brief.id) || brief.id === "index") continue;
    await atomicWrite(join(directory, `${brief.id}.html`), document(brief.title,
      `<nav><a href="./index.html">All briefs</a></nav>${heldBrief(brief, store, whyHeld(brief)!)}`), signal);
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const id = entry.name.slice(0, -5);
    if (entry.name.endsWith(".html") && id !== "index" && idPattern.test(id) && !held.has(id) && entry.isFile()) {
      await rm(join(directory, entry.name), { force: true });
    }
  }
  const rows = await Promise.all(briefs.map(async brief => {
    const summary = byId.get(brief.id);
    const hold = findHold(store, brief.id);
    const existing = !hold && !summary && !failure && !exportBlock(brief, store, env) &&
      await lstat(join(root, "exports", `${brief.id}.html`)).then(stat => stat.isFile(), error => {
        if (missing(error)) return false;
        throw error;
      });
    const outcome = hold ? "held" : summary?.export.status === "exported" || existing ? "exported" : "clear";
    const reason = whyHeld(brief) ?? (summary?.export.status === "exported" ? summary.reason : summary?.export.reason)
      ?? failure ?? (existing ? "Existing export passed the freshness check" : "No export was attempted");
    const checked = lastSuccessfulCheck(brief, store);
    const href = hold ? (brief.id === "index" ? "#held-index" : `./${brief.id}.html`)
      : outcome === "exported" ? `../${brief.id}.html` : undefined;
    const link = href ? `<a href="${escape(href)}">${hold ? "Review" : "Export"}</a>` : "—";
    return `<tr><th scope="row">${escape(brief.title)}</th><td>${outcome}</td><td>${escape(reason)}</td>
      <td>${checked ? `<time datetime="${escape(checked)}">${escape(checked)}</time>` : "—"}</td><td>${link}</td></tr>`;
  }));
  const indexBrief = briefs.find(brief => brief.id === "index" && held.has(brief.id));
  await atomicWrite(join(directory, "index.html"), document("Brief reviews", `<h1>Brief reviews</h1>
    <table><thead><tr><th>Brief</th><th>Status</th><th>Reason</th><th>Last successful check</th><th>Links</th></tr></thead>
    <tbody>${rows.join("")}</tbody></table>${indexBrief ? `<section id="held-index">${heldBrief(indexBrief, store, whyHeld(indexBrief)!)}</section>` : ""}`), signal);
}
