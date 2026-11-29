import { readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "csv-parse/sync";
import { loadWorkspace } from "../src/workspace/index.js";

type Label = { brief_id: string; expected_export: "held" | "exports"; affected_evidence: string };
type TraceEntry = {
  event: string;
  time: string;
  mode?: string;
  step?: string;
  status?: string;
  briefId?: string;
  evidenceId?: string;
  outcome?: string;
  agreement?: string;
  doi?: string;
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
  if (start?.mode !== "live") return;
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
  const agreeingRepairs = new Set<string>();
  for (const entry of entries) {
    if (!entry.briefId) continue;
    if (entry.event === "export_result" && entry.status) exports.set(entry.briefId, entry.status);
    if (entry.event === "stage_check" && entry.agreement === "agrees") agreeingRepairs.add(entry.briefId);
    if (entry.event === "decision" && entry.outcome === "affected" && entry.evidenceId) {
      const ids = affected.get(entry.briefId) ?? new Set();
      ids.add(entry.evidenceId);
      affected.set(entry.briefId, ids);
    }
  }
  const checked = entries.filter(entry => entry.step === "discover" && ["step_start", "step"].includes(entry.event));
  return {
    file, start, end, corrected, exports, affected, agreeingRepairs,
    doisScanned: end?.doisScanned ?? new Set(checked.map(entry => entry.doi)).size,
    noticesFound: end?.noticesFound ?? discoveries.reduce((total, entry) => total + (entry.notices?.length ?? 0), 0),
    scansUnresolved: end?.scansUnresolved ?? discoveries.filter(entry => entry.status === "unresolved").length,
    interpretationsUnresolved: end?.interpretationsUnresolved ?? entries.filter(entry =>
      entry.event === "step" && entry.step === "interpret" && entry.status === "unresolved").length,
  };
}

type LiveTrace = NonNullable<Awaited<ReturnType<typeof readTrace>>>;
const isLive = (trace: LiveTrace | undefined): trace is LiveTrace => trace !== undefined;
const expectedStatus = (label: Label) => label.expected_export === "exports" ? "exported" : "refused";
const traceLink = ({ start, file }: LiveTrace) => `[${start.time}](traces/${file})`;

function differences(trace: LiveTrace, labels: Label[]): string[] {
  return labels.flatMap(label => {
    const id = label.brief_id;
    const status = trace.exports.get(id);
    const expected = label.affected_evidence.split(";").map(value => value.trim()).filter(Boolean).sort();
    const actual = [...(trace.affected.get(id) ?? [])].sort();
    const problems = [];
    if (status !== expectedStatus(label)) problems.push(status ?? "no export decision");
    if (actual.join(";") !== expected.join(";")) problems.push(`affected evidence ${actual.join(", ") || "none"}`);
    return problems.length ? [`${id} (${problems.join(", ")})`] : [];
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
const [labelsText, workspace, filenames] = await Promise.all([
  readFile(new URL("eval/labels.csv", root), "utf8"),
  loadWorkspace(fileURLToPath(root), new AbortController().signal),
  readdir(traceDirectory, { withFileTypes: true }),
]);
const labels = parse<Label, Label[]>(labelsText, { columns: true, bom: true, skip_empty_lines: true });
const briefs = new Map(workspace.briefs.map(brief => [brief.id, brief]));
if (!labels.length || new Set(labels.map(label => label.brief_id)).size !== labels.length ||
    labels.some(label => !briefs.has(label.brief_id) || !["held", "exports"].includes(label.expected_export) ||
      typeof label.affected_evidence !== "string")) {
  throw new Error("Evaluation labels must name distinct workspace briefs and include export and evidence expectations.");
}
const runs = (await Promise.all(filenames.filter(file => file.isFile() && file.name.endsWith(".jsonl"))
  .map(file => readTrace(traceDirectory, file.name)))).filter(isLive)
  .sort((a, b) => a.start.time.localeCompare(b.start.time) || a.file.localeCompare(b.file));
const selected = options.run ? runs.find(trace => trace.file === `${options.run}.jsonl`) : runs.at(-1);
if (!selected) throw new Error(options.run ? `No live trace for run ${options.run}` : "No live traces in traces/.");

// The fix was exercised locally before it was committed. This is the first trace with its change records.
const firstFixedRun = "2026-11-29T03:45:01.417Z";
const stability = runs.filter(run => run.start.time >= firstFixedRun).map(run => {
  const mismatches = differences(run, labels);
  return `| ${traceLink(run)} | ${mismatches.length ? "No" : "Yes"} | ${run.scansUnresolved} | ${run.interpretationsUnresolved} | ${mismatches.join(", ") || "—"} |`;
});
const missing = labels.filter(label => !["exported", "refused"].includes(selected.exports.get(label.brief_id) ?? ""))
  .map(label => label.brief_id);
const runtime = selected.end ? `${((Date.parse(selected.end.time) - Date.parse(selected.start.time)) / 1000).toFixed(3)} s` : "Unavailable";
const cost = selected.end?.totalCost === undefined ? "Unavailable" : `$${selected.end.totalCost.toFixed(8)}`;
const report = [
  "# Evaluation",
  "",
  `The comparison covers ${labels.length} labelled briefs using notices and export decisions recorded in the [selected live trace](traces/${selected.file}).`,
  "",
  "Run `npm run eval` to evaluate the latest live trace. Use `npm run eval -- --run <id> --write` to regenerate this report for a specific trace.",
  "",
  "| Approach | Stale exports allowed | Valid exports blocked | Staged repairs whose agreement check passed |",
  "| --- | ---: | ---: | ---: |",
  `| Alert-only | ${metrics(labels, () => "exported")} |`,
  `| Whole-reference hold | ${metrics(labels, id => briefs.get(id)!.dois.some(doi => selected.corrected.has(doi))
    ? "refused" : "exported")} |`,
  `| This agent | ${metrics(labels, id => selected.exports.get(id), selected.agreeingRepairs)} |`,
  "",
  ...(missing.length ? [`The selected trace has no export or refusal decision for ${missing.join(", ")}.`, ""] : []),
  "## Live run metrics",
  "",
  "All three approaches use the same notice discovery results. Run time and cost come from the agent’s trace.",
  "",
  "| Metric | Recorded value |",
  "| --- | ---: |",
  `| DOIs scanned | ${selected.doisScanned} |`,
  `| Notices found | ${selected.noticesFound} |`,
  `| Unresolved scans | ${selected.scansUnresolved} |`,
  `| Unresolved interpretations | ${selected.interpretationsUnresolved} |`,
  `| Run time | ${runtime} |`,
  `| Cost (USD) | ${cost} |`,
  "",
  "## Stability after the fail-safe fix",
  "",
  "The first two runs used the fix before it was committed as `29345e3`. Brief f was added after both runs. A match requires the recorded export decision and affected evidence IDs to agree with each label.",
  "",
  "| Live run (UTC) | Matched every label | Unresolved scans | Unresolved interpretations | Differences |",
  "| --- | --- | ---: | ---: | --- |",
  ...stability,
  "",
  "One live run before the fail-safe fix exported brief c, because the model described the PLOS correction differently and the matcher defaulted to unaffected. The fix makes unmatched corrections hold for review.",
  "",
].join("\n");

if (options.write) await writeFile(new URL("EVALUATION.md", root), report);
console.log(report.trimEnd());
