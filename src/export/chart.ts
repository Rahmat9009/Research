import { join } from "node:path";
import { type Evidence, numericValue, uses } from "../workspace/evidence.js";
import { atomicWrite } from "../workspace/files.js";
import type { Brief } from "../workspace/index.js";

export function escapeMarkup(text: string): string {
  return text.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

export function chartFilename(briefId: string): string { return `${briefId}-figure-1.svg`; }

export function renderChart(rows: Evidence[]): string {
  const chartRows = rows.filter(row => uses(row, "chart"));
  const groups = new Map<string, Evidence[]>();
  for (const row of chartRows) groups.set(row.unit, [...groups.get(row.unit) ?? [], row]);
  let y = 24;
  const bars: string[] = [];
  for (const [unit, group] of groups) {
    const values = group.map(row => numericValue(row.value)!);
    const scale = Math.max(...values.map(Math.abs), Number.MIN_VALUE);
    const negative = values.some(value => value < 0);
    const baseline = negative ? 280 : 24;
    for (const [index, row] of group.entries()) {
      const length = (values[index] / scale) * (negative ? 256 : 512);
      const label = escapeMarkup(`${row.value}${unit ? ` ${unit}` : ""}`);
      bars.push(`  <g data-evidence-id="${escapeMarkup(row.evidence_id)}" data-value="${escapeMarkup(row.value)}">`,
        `    <text x="24" y="${y}">${escapeMarkup(row.quantity)} · ${label}</text>`,
        `    <line x1="${baseline}" x2="${baseline}" y1="${y + 5}" y2="${y + 27}" stroke="#1d3557"/>`,
        `    <rect x="${baseline + Math.min(0, length)}" y="${y + 8}" width="${Math.abs(length)}" height="16" rx="2" fill="#28786d"/>`,
        "  </g>");
      y += 54;
    }
  }
  const height = Math.max(y - 8, 40);
  return [`<svg xmlns="http://www.w3.org/2000/svg" width="760" height="${height}" viewBox="0 0 760 ${height}" role="img" font-family="sans-serif" font-size="14" fill="#1d3557">`,
    "  <title>Evidence values</title>", ...bars, "</svg>", ""].join("\n");
}

export async function generateChart(root: string, brief: Brief, signal: AbortSignal): Promise<string | undefined> {
  if (!brief.rows.some(row => uses(row, "chart"))) return;
  const path = join(root, "workspace", "charts", chartFilename(brief.id));
  await atomicWrite(path, renderChart(brief.rows), signal);
  return path;
}
