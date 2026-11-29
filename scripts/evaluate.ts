import { readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "csv-parse/sync";
import { loadWorkspace } from "../src/workspace/index.js";

type Label = { brief_id: string; expected_export: "held" | "exports"; affected_evidence: string;
  expected_repair: "agrees" | "none"; first_run: string };
type TraceEntry = {
  event: string;
  time: string;
  runId?: string;
  mode?: string;
  command?: string;
  fresh?: boolean;
  step?: string;
  status?: string;
  reason?: string;
  briefId?: string;
  briefIds?: string[];
  evidenceId?: string;
  outcome?: string;
  agreement?: string;
  doi?: string;
  noticeDoi?: string;
  notices?: { type: string }[];
  doisScanned?: number;
  noticesFound?: number;
  scansUnresolved?: number;
  interpretationsUnresolved?: number;
  totalCost?: number;
};

async function readTrace(directory: URL, file: string) {
  const text = await readFile(new URL(file, directory), "utf8");
  const entries = text.split(/\r?\n/).filter(line => line.trim()).map((line, index) => {
    try {
      return JSON.parse(line) as TraceEntry;
    } catch {
      throw new Error(`Invalid JSON at ${file}:${index + 1}`);
    }
  });
  const start = entries.find(entry => entry.event === "run_start");
  if (start?.mode !== "live" || start.command) return;
  const end = entries.find(entry => entry.event === "run_end");
  const discoveries = entries.filter(entry => entry.event === "step" && entry.step === "discover");
  const corrected = new Set<string>();
  for (const { doi, notices } of discoveries) {
    if (doi && notices?.some(notice => ["correction", "retraction"].includes(notice.type.trim().toLowerCase()))) {
      corrected.add(doi.toLowerCase());
    }
  }
  const exports = new Map<string, string>();
  const affected = new Map<string, Set<string>>();
  const repairs = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.briefId) continue;
    if (entry.event === "export_result" && entry.status) exports.set(entry.briefId, entry.status);
    if (entry.event === "step_start" && entry.step === "stage_repair") repairs.set(entry.briefId, "incomplete");
    if (entry.event === "stage_check") repairs.set(entry.briefId, entry.agreement ?? "unknown");
    if (entry.event === "decision" && entry.outcome === "affected" && entry.evidenceId) {
      const ids = affected.get(entry.briefId) ?? new Set();
      ids.add(entry.evidenceId);
      affected.set(entry.briefId, ids);
    }
  }
  const checked = entries.filter(entry => entry.step === "discover" && ["step_start", "step"].includes(entry.event));
  const unresolved = entries.filter(entry => entry.event === "step" && entry.status === "unresolved");
  return {
    file, start, end, corrected, exports, affected, repairs,
    briefIds: entries.find(entry => entry.event === "step" && entry.step === "load_workspace")?.briefIds,
    outages: outageDetails(unresolved),
    doisScanned: end?.doisScanned ?? new Set(checked.map(entry => entry.doi)).size,
    noticesFound: end?.noticesFound ?? discoveries.reduce((total, entry) => total + (entry.notices?.length ?? 0), 0),
    scansUnresolved: end?.scansUnresolved ?? unresolved.filter(entry => entry.step === "discover").length,
    interpretationsUnresolved: end?.interpretationsUnresolved ?? unresolved.filter(entry => entry.step === "interpret").length,
  };
}

type LiveTrace = NonNullable<Awaited<ReturnType<typeof readTrace>>>;
const isLive = (trace: LiveTrace | undefined): trace is LiveTrace => trace !== undefined;
const expectedStatus = (label: Label) => label.expected_export === "exports" ? "exported" : "refused";
const traceLink = ({ start, file }: LiveTrace) => `[${start.time}](traces/${file})`;

function outageDetails(unresolved: TraceEntry[]): string[] {
  const crossref = new Map<string, number>();
  const model: string[] = [];
  for (const { step, reason = "", noticeDoi } of unresolved) {
    if (step === "discover" && /^(?:network request failed|request timed out|response body unavailable|HTTP (?:429|5\d\d))$/.test(reason)) {
      crossref.set(reason, (crossref.get(reason) ?? 0) + 1);
    }
    if (step === "interpret") {
      const failure = /^unresolved: model (?:request failed|unavailable) \((HTTP (?:429|500|502|503|504)|network request failed|request timed out|response body unavailable)\)$/.exec(reason)?.[1]
        ?? (reason === "unresolved: model rate-limited" ? "HTTP 429" : undefined);
      if (failure) {
        const doi = noticeDoi && /^10\.\d{4,9}\/[\w./:+%()-]+$/i.test(noticeDoi) ? noticeDoi : undefined;
        model.push(doi ? `${failure} for notice ${doi}` : failure);
      }
    }
  }
  return [
    ...[...crossref].map(([reason, count]) => `Crossref (${reason} on ${count} ${count === 1 ? "DOI" : "DOIs"})`),
    ...[...new Set(model)].map(reason => `Model provider (${reason})`),
  ];
}

function labelsInRun(trace: LiveTrace, labels: Label[]): Label[] {
  return labels.filter(label => trace.briefIds
    ? trace.briefIds.includes(label.brief_id)
    : !label.first_run || Date.parse(trace.start.time) >= Date.parse(label.first_run));
}

function differences(trace: LiveTrace, labels: Label[]) {
  return labels.flatMap(label => {
    const id = label.brief_id;
    const status = trace.exports.get(id);
    const expected = label.affected_evidence.split(";").map(value => value.trim()).filter(Boolean).sort();
    const actual = [...(trace.affected.get(id) ?? [])].sort();
    const exportMatches = status === expectedStatus(label);
    const problems = [];
    if (!exportMatches) problems.push(status ?? "no export decision");
    if (actual.join(";") !== expected.join(";")) problems.push(`affected evidence ${actual.join(", ") || "none"}`);
    const repair = trace.repairs.get(id) ?? "none";
    if (repair !== label.expected_repair) problems.push(`repair ${repair}, expected ${label.expected_repair}`);
    return problems.length ? [{ exportMatches, detail: `${id} (${problems.join(", ")})` }] : [];
  });
}

function metrics(labels: Label[], status: (id: string) => string | undefined, repairs = new Set<string>()) {
  const stale = labels.filter(label => label.expected_export === "held" && status(label.brief_id) === "exported").length;
  const blocked = labels.filter(label => label.expected_export === "exports" && status(label.brief_id) === "refused").length;
  return `${stale} | ${blocked} | ${labels.filter(label => repairs.has(label.brief_id)).length}`;
}

const { values: options } = parseArgs({ options: { run: { type: "string" }, write: { type: "boolean" } } });
const root = new URL("../", import.meta.url);
const traceDirectory = new URL("traces/", root);
const [labelsText, runNotesText, workspace, filenames] = await Promise.all([
  readFile(new URL("eval/labels.csv", root), "utf8"),
  readFile(new URL("eval/run-notes.json", root), "utf8").catch(error => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "{}";
    throw error;
  }),
  loadWorkspace(fileURLToPath(root), new AbortController().signal),
  readdir(traceDirectory, { withFileTypes: true }),
]);
const parsedRunNotes: unknown = JSON.parse(runNotesText);
if (!parsedRunNotes || typeof parsedRunNotes !== "object" || Array.isArray(parsedRunNotes) ||
    Object.values(parsedRunNotes).some(value => typeof value !== "string")) {
  throw new Error("eval/run-notes.json must be a JSON object mapping run IDs to strings.");
}
const runNotes = new Map<string, string>(Object.entries(parsedRunNotes));
const labels = parse<Label, Label[]>(labelsText, { columns: true, bom: true, skip_empty_lines: true });
const briefs = new Map(workspace.briefs.map(brief => [brief.id, brief]));
if (!labels.length || new Set(labels.map(label => label.brief_id)).size !== labels.length ||
    labels.some(label => !briefs.has(label.brief_id) || !["held", "exports"].includes(label.expected_export) ||
      typeof label.affected_evidence !== "string" || !["agrees", "none"].includes(label.expected_repair) ||
      typeof label.first_run !== "string" || (label.first_run && !Number.isFinite(Date.parse(label.first_run))))) {
  throw new Error("Evaluation labels must name distinct workspace briefs and include export, evidence, and repair expectations.");
}
const runs = (await Promise.all(filenames.filter(file => file.isFile() && file.name.endsWith(".jsonl"))
  .map(file => readTrace(traceDirectory, file.name)))).filter(isLive)
  .sort((a, b) => a.start.time.localeCompare(b.start.time) || a.file.localeCompare(b.file));
const selected = options.run ? runs.find(trace => trace.file === `${options.run}.jsonl`) : runs.at(-1);
if (!selected) throw new Error(options.run ? `No live trace for run ${options.run}` : "No live traces in traces/.");

// The fix was exercised locally before it was committed. This is the first trace with its change records.
const firstFixedRun = "2026-11-29T03:45:01.417Z";
const stabilityRuns = runs.filter(run => run.start.time >= firstFixedRun);
const freshLabel = (run: LiveTrace) => run.start.fresh === undefined ? "Not recorded" : run.start.fresh ? "Yes" : "No";
const runId = (run: LiveTrace) => run.start.runId ?? run.file.replace(/\.jsonl$/, "");
let freshRuns = 0;
let fullMatches = 0;
const stability = stabilityRuns.map(run => {
  const included = labelsInRun(run, labels);
  const excluded = labels.filter(label => !included.includes(label));
  const mismatches = differences(run, included);
  const exportCorrect = mismatches.every(match => match.exportMatches);
  const eligible = run.start.fresh === true && included.length > 0;
  const fullMatch = eligible && run.end?.status === "completed" && mismatches.length === 0;
  if (eligible) freshRuns++;
  if (fullMatch) fullMatches++;
  const staleExport = included.some(label => label.expected_export === "held" && run.exports.get(label.brief_id) === "exported");
  const outage = run.outages.length ? (staleExport ? "outage: stale export allowed" : "outage: failed closed") : "—";
  const details = [
    ...run.outages,
    ...mismatches.map(match => match.detail),
    ...excluded.map(label => `${label.brief_id} added later`),
  ];
  const note = runNotes.get(runId(run))?.trim().replace(/\s*\r?\n\s*/g, " ").replace(/\|/g, "\\|") || "—";
  return `| ${traceLink(run)} | ${freshLabel(run)} | ${included.length ? (exportCorrect ? "Yes" : "No") : "—"} | ${eligible ? (fullMatch ? "Yes" : "No") : "—"} | ${outage} | ${details.join(". ") || "—"} | ${note} |`;
});
const selectedLabels = labelsInRun(selected, labels);
const agreeingRepairs = new Set([...selected.repairs].filter(([, agreement]) => agreement === "agrees").map(([id]) => id));
const missing = selectedLabels.filter(label => !["exported", "refused"].includes(selected.exports.get(label.brief_id) ?? ""))
  .map(label => label.brief_id);
const runtime = selected.end ? `${((Date.parse(selected.end.time) - Date.parse(selected.start.time)) / 1000).toFixed(3)} s` : "Unavailable";
const cost = selected.end?.totalCost === undefined ? "Unavailable" : `$${selected.end.totalCost.toFixed(8)}`;
const report = [
  "# Evaluation",
  "",
  `The comparison covers ${selectedLabels.length} labelled briefs using notices and export decisions recorded in the [selected live trace](traces/${selected.file}).`,
  "",
  "Run `npm run eval` to evaluate the latest live trace. Use `npm run eval -- --run <id> --write` to regenerate this report for a specific trace.",
  "",
  "| Approach | Stale exports allowed | Valid exports blocked | Staged repairs whose agreement check passed |",
  "| --- | ---: | ---: | ---: |",
  `| Alert-only | ${metrics(selectedLabels, () => "exported")} |`,
  `| Whole-reference hold | ${metrics(selectedLabels, id => briefs.get(id)!.dois.some(doi => selected.corrected.has(doi))
    ? "refused" : "exported")} |`,
  `| This agent | ${metrics(selectedLabels, id => selected.exports.get(id), agreeingRepairs)} |`,
  "",
  ...(missing.length ? [`The selected trace has no export or refusal decision for ${missing.join(", ")}.`, ""] : []),
  "## Live run metrics",
  "",
  "All three approaches use the same notice discovery results. Run time and cost come from the agent’s trace.",
  "",
  "| Metric | Recorded value |",
  "| --- | ---: |",
  `| Started fresh | ${freshLabel(selected)} |`,
  `| DOIs scanned | ${selected.doisScanned} |`,
  `| Notices found | ${selected.noticesFound} |`,
  `| Unresolved scans | ${selected.scansUnresolved} |`,
  `| Unresolved interpretations | ${selected.interpretationsUnresolved} |`,
  `| Run time | ${runtime} |`,
  `| Cost (USD) | ${cost} |`,
  "",
  "## Stability after the fail-safe fix",
  "",
  "The first two runs used the fix before it was committed as `29345e3`. Each run is scored on the briefs that existed when it started. Full match evidence comes from runs whose start event records `fresh: true`. A full match requires a completed run with the expected exports, affected evidence IDs, and repair outcomes, including a passing agreement check for a and c. Runs from before the --fresh option existed don't record whether they started fresh.",
  "",
  `**Full matches among fresh runs** ${fullMatches} of ${freshRuns}.`,
  "",
  "| Live run (UTC) | Started fresh | Export decisions correct | Full match | Run classification | Details | Note |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...stability,
  "",
  "One live run before the fail-safe fix exported brief c, because the model described the PLOS correction differently and the matcher defaulted to unaffected. The fix makes unmatched corrections hold for review.",
  "",
].join("\n");

if (options.write) await writeFile(new URL("EVALUATION.md", root), report);
console.log(report.trimEnd());
