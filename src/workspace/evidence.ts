import { parse } from "csv-parse/sync";
import { z } from "zod";

export const idPattern = /^[a-z0-9][a-z0-9_-]*$/;
export const doiPattern = /^10\.\d{4,9}\/[^\s\p{C}]+$/u;
export const columns = ["evidence_id", "brief_id", "claim_id", "role", "citekey", "doi", "quantity",
  "scenario", "value", "unit", "used_in"] as const;
export const invalidEvidenceHeader = "unresolved: evidence.csv has an invalid header";
const required = z.string().trim().min(1);
const evidenceSchema = z.object({
  evidence_id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i),
  brief_id: z.string().regex(idPattern),
  claim_id: required,
  role: z.enum(["result", "method", "context"]),
  citekey: required,
  doi: required.toLowerCase().regex(doiPattern),
  quantity: required,
  scenario: z.string().trim(),
  value: z.string().trim(),
  unit: z.string().trim(),
  used_in: z.string().regex(/^(?:text|table|chart)(?:;(?:text|table|chart))*$/),
});

export type Evidence = z.infer<typeof evidenceSchema>;
export type WorkspaceIssue = { reason: string; briefId?: string; evidenceId?: string };

export function numericValue(value: string): number | undefined {
  const normalized = value.normalize("NFKC").trim().replace(/^\u2212/u, "-");
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(normalized)) return;
  const number = Number(normalized.replaceAll(",", ""));
  return Number.isFinite(number) ? number : undefined;
}

export function evidenceHeaderMatches(csv: string): boolean {
  try {
    const [header] = parse(csv, { bom: true, to: 1 }) as string[][];
    return JSON.stringify(header) === JSON.stringify(columns);
  } catch { return false; }
}

export function parseEvidence(csv: string): { rows: Evidence[]; issues: WorkspaceIssue[] } {
  if (!evidenceHeaderMatches(csv)) return { rows: [], issues: [{ reason: invalidEvidenceHeader }] };
  const issues: WorkspaceIssue[] = [];
  const rows: Evidence[] = [];
  const counts = new Map<string, number>();
  const count = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);
  try {
    const records = parse(csv, {
      bom: true,
      columns: true,
      info: true,
      raw: true,
      skip_empty_lines: true,
      skip_records_with_error: true,
      on_skip(error, raw) {
        issues.push({ reason: `unresolved: evidence.csv line ${error?.lines ?? "unknown"} (${error?.code ?? "invalid record"})` });
        const id = /^(?:"([a-z0-9][a-z0-9_-]*)"|([a-z0-9][a-z0-9_-]*))(?=,|\r?\n|$)/i.exec(raw ?? "");
        if (id) count(id[1] ?? id[2]);
      },
    }) as { record: Record<string, string>; info: { lines: number } }[];
    for (const { record } of records) count(record.evidence_id);
    for (const { record, info } of records) {
      const parsed = evidenceSchema.safeParse(record);
      const location = { briefId: idPattern.test(record.brief_id) ? record.brief_id : undefined,
        evidenceId: /^[a-z0-9][a-z0-9_-]*$/i.test(record.evidence_id) ? record.evidence_id : undefined };
      const problems = parsed.success ? [] : [...new Set(parsed.error.issues.map(issue => "invalid " + String(issue.path[0])))];
      if (counts.get(record.evidence_id) !== 1) problems.push("duplicate evidence ID");
      if (parsed.success && parsed.data.role === "result" && !parsed.data.value &&
          (parsed.data.unit || parsed.data.used_in !== "text")) problems.push("missing result value");
      if (parsed.success && uses(parsed.data, "chart") && numericValue(parsed.data.value) === undefined) problems.push("invalid chart value");
      for (const problem of problems) issues.push({ ...location, reason: `unresolved: evidence.csv line ${info.lines} (${problem})` });
      if (!problems.length && parsed.success) rows.push(parsed.data);
    }
  } catch {
    return { rows: [], issues: [{ reason: "unresolved: evidence.csv could not be parsed" }] };
  }
  return { rows, issues };
}

export function uses(row: Evidence, output: "text" | "table" | "chart"): boolean {
  return row.used_in.split(";").includes(output);
}

export function serializeEvidence(rows: Evidence[]): string {
  const escape = (value: string) => /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  return [columns.join(","), ...rows.map(row => columns.map(key => escape(row[key])).join(","))].join("\n") + "\n";
}
