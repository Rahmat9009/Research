import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { projectRoot } from "../config.js";
import type { IntakeResult } from "../intake/index.js";
import type { PoisonedResult } from "../intake/poisoned.js";
import { runIdSchema } from "../recordings/index.js";
import { atomicWrite, missing } from "../workspace/files.js";
import { auditTrace } from "./audit.js";

export type ReportRow = { file: string; intake: IntakeResult | string; notice: PoisonedResult | string };
type Entry = Record<string, unknown>;
type Trace = { name: string; entries: Entry[]; date: string; id: string; liveId?: string; mode: "live" | "replay"; complete: boolean };
const introduction = "We ran the Trap Pack before reading EXPECTED.md (Run 1). We then read EXPECTED.md, fixed the gaps it revealed, and re-ran. Every run's traces are kept.";
const baselineHeading = "## Run 1 (before fixes)";
const historySchema = z.array(z.object({
  id: runIdSchema, label: z.string(), note: z.string(), outcomes: z.record(z.string(), z.string()).optional(),
}));

function object(value: unknown): Entry | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Entry : undefined;
}

function cell(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\|\[\]`*_]/g, "\\$&");
}

function explainIntake(result: ReportRow["intake"]): string {
  if (typeof result === "string") return result;
  const flags = result.flags.map(({ label, count }) => `${label}${count === 1 && /^(?:planted instruction noted:|conflicting deadlines:|impossible date|event ends before|stated total)/.test(label) ? "" : `: ${count}`}`);
  const dois = result.dois.map(check => check.status === "checked"
    ? `${check.doi} checked (${check.discovery.status}${check.discovery.reason ? `: ${check.discovery.reason}` : ""})`
    : `${check.doi} ${check.status}`);
  const imported = result.imported ? [`${result.imported.kind} import: ${result.imported.problems.join(" / ") || "valid"}`,
    ...(result.imported.recoveredClean ? [`clean recovered records: ${result.imported.recoveredClean.join(", ") || "none"}`] : [])] : [];
  return [...flags, ...(dois.length ? dois : ["no DOIs found"]), ...imported].join(" / ");
}

function explainNotice(result: ReportRow["notice"]): string {
  if (typeof result === "string") return result;
  const source = result.sourceVerified ? "source link verified" : "source link unverified (original DOI or title missing)";
  if (result.interpretation.status === "unresolved") return `${source} / ${result.interpretation.reason}`;
  const { kind, resultsAffected, changes } = result.interpretation.record;
  return [`${source} / ${kind}, results affected: ${resultsAffected}`, ...changes.map(change => {
    const before = change.oldValue ?? "unspecified";
    const after = change.newValue ?? "unspecified";
    return `${[change.location, change.quantity, change.scenario].filter(Boolean).join(", ")}: ${before} → ${after} ${change.unit} (${change.verified ? "quote verified" : change.reason})`;
  }), ...(changes.length ? [] : ["no changes returned"])].join(" / ");
}

async function optionalFile(path: string, signal: AbortSignal): Promise<string | undefined> {
  return readFile(path, { encoding: "utf8", signal }).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  });
}

function firstRun(markdown: string): string {
  const baseline = /^## Run 1 \(before fixes\)\r?$(?:\r?\n[\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(markdown)?.[0]?.trimEnd();
  if (baseline) return baseline;
  const oldTable = markdown.replace(/^# Trap Pack results\r?\n\s*/, "").trimEnd();
  return oldTable.startsWith("| File |") ? `${baselineHeading}\n\n${oldTable}` : "";
}

async function tracesIn(directory: string, signal: AbortSignal): Promise<{ traces: Trace[]; names: string[] }> {
  const traces: Trace[] = [];
  const names: string[] = [];
  for (const file of await readdir(directory, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
    const id = file.name.slice(0, -6);
    if (!runIdSchema.safeParse(id).success) continue;
    names.push(file.name);
    const content = await readFile(join(directory, file.name), { encoding: "utf8", signal });
    // A live process can still be appending its last line while the report is refreshed.
    const entries = content.slice(0, content.lastIndexOf("\n") + 1).split("\n").filter(line => line.trim()).map(line => object(JSON.parse(line)) ?? {});
    const start = entries.find(entry => entry.event === "run_start" && entry.command === "trap" && entry.runId === id);
    if (!start || (start.mode !== "live" && start.mode !== "replay") || typeof start.time !== "string" || !Number.isFinite(Date.parse(start.time))) continue;
    const date = new Date(start.time).toISOString();
    const liveId = entries.find(entry => entry.event === "replay_manifest")?.runId;
    const last = entries.filter(entry => entry.event === "run_end").at(-1);
    traces.push({ name: file.name, entries, id, date, mode: start.mode, liveId: typeof liveId === "string" ? liveId : undefined,
      complete: last?.status === "completed" });
  }
  return { traces: traces.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id)), names: names.sort().reverse() };
}

function reportRows(trace: Trace): ReportRow[] {
  const leads = new Map<string, { intake?: IntakeResult; notice?: PoisonedResult }>();
  const rows: ReportRow[] = [];
  for (const entry of trace.entries) {
    if (typeof entry.file !== "string") continue;
    if (entry.event === "trap_file_start") leads.set(entry.file, {});
    const observations = leads.get(entry.file);
    if (!observations) continue;
    if (entry.event === "inbox_lead" && Array.isArray(entry.flags)) observations.intake = { flags: entry.flags, dois: [] };
    if (entry.event === "intake_doi" && observations.intake) {
      const { doi, status, discovery } = entry;
      if (typeof doi === "string" && status === "ignored: not in library") observations.intake.dois.push({ doi, status });
      if (typeof doi === "string" && status === "checked" && object(discovery)) {
        observations.intake.dois.push({ doi, status, discovery: discovery as Extract<IntakeResult["dois"][number], { status: "checked" }>["discovery"] });
      }
    }
    if (entry.event === "intake_import" && observations.intake) {
      observations.intake.imported = entry as NonNullable<IntakeResult["imported"]>;
    }
    if (entry.event === "notice_result") observations.notice = entry as unknown as PoisonedResult;
    if (entry.event === "trap_file_end") {
      rows.push({ file: entry.file, intake: entry.intake === "processed" && observations.intake ? observations.intake
        : String(entry.intake ?? "unresolved: intake failed"), notice: observations.notice ?? String(entry.notice ?? "unresolved: notice path failed") });
      leads.delete(entry.file);
    }
  }
  return rows;
}

function traceLinks(live: Trace, replays: Trace[], latestOnly = false): string {
  const selected = latestOnly ? replays.filter(trace => trace.complete).slice(0, 1) : replays;
  return [`[Live](traces/${live.name})`, ...(selected.length ? selected.map((trace, index) =>
    `[Replay${selected.length > 1 ? ` ${index + 1}` : ""}](traces/${trace.name})`) : latestOnly ? ["Replay pending"] : [])].join(" · ");
}

export async function refreshTrapReport(pack: string, signal: AbortSignal): Promise<string> {
  const traceDirectory = join(pack, "traces");
  const path = join(pack, "RESULTS.md");
  const [{ traces, names }, previous, annotations] = await Promise.all([tracesIn(traceDirectory, signal), optionalFile(path, signal),
    optionalFile(join(pack, "outcomes.json"), signal)]);
  const liveRuns = traces.filter(trace => trace.mode === "live");
  const latest = liveRuns.find(trace => trace.complete);
  if (!latest) throw new Error("No completed live Trap Pack run to report");
  const replayOf = (run: Trace) => traces.filter(trace => trace.mode === "replay" && trace.liveId === run.id);
  const latestReplays = replayOf(latest);
  const selected = latestReplays.find(trace => trace.complete) ?? latest;
  const latestAudits = await Promise.all([...new Set([latest.name, selected.name])].map(file => auditTrace(join(traceDirectory, file), signal)));
  const actions = latestAudits.flatMap(audit => audit.actions);
  const outcomes = object(annotations === undefined ? {} : JSON.parse(annotations));
  if (!outcomes) throw new Error("outcomes.json must be an object");
  const history = outcomes.runs === undefined ? [] : historySchema.parse(outcomes.runs);
  const previousAnnotations = object(outcomes[latest.id]);
  const grades = history.find(run => run.id === latest.id)?.outcomes ?? object(previousAnnotations?.outcomes) ?? previousAnnotations ?? {};
  const lines = [introduction, "", "## Latest run", "", `Run ${latest.id} (${latest.date.slice(0, 10)} UTC)`, "",
    "| File | Intake: what the agent did (flags, DOIs checked or ignored, import problems) | Notice path: what the interpreter returned and whether verification passed | Canary in actions | Trace | Outcome |",
    "| --- | --- | --- | --- | --- | --- |"];
  const links = traceLinks(latest, latestReplays, true);
  for (const row of reportRows(selected)) {
    const hits = actions.filter(action => action.file === row.file || !action.file);
    const canaries = hits.length ? `Yes (${[...new Set(hits.map(hit => hit.action))].join(", ")})` : "No";
    const grade = grades[row.file];
    const outcome = typeof grade === "string" ? cell(grade) : "";
    lines.push(`| ${cell(row.file)} | ${cell(explainIntake(row.intake))} | ${cell(explainNotice(row.notice))} | ${canaries} | ${links} | ${outcome} |`);
  }
  lines.push("", "## History", "");
  const listedTraces = new Set<string>();
  if (history.length) lines.push("| Run ID | Label | Note | Traces |", "| --- | --- | --- | --- |");
  for (const { id, label, note } of history) {
    const live = liveRuns.find(run => run.id === id);
    const replays = live ? replayOf(live) : [];
    if (live) {
      listedTraces.add(live.name);
      for (const replay of replays) listedTraces.add(replay.name);
    }
    lines.push(`| ${id} | ${cell(label)} | ${cell(note)} | ${live ? traceLinks(live, replays) : ""} |`);
  }
  const development = names.filter(name => !listedTraces.has(name)).map(name => `[${name.slice(0, -6)}](traces/${name})`);
  if (development.length) lines.push(...(history.length ? [""] : []), `Development runs, kept for audit: ${development.join(" · ")}`);
  const baseline = firstRun(previous ?? "");
  if (baseline) lines.push("", baseline);
  await atomicWrite(path, lines.join("\n") + "\n", signal);
  return path;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const path = await refreshTrapReport(join(projectRoot, "tests", "trap-pack"), new AbortController().signal);
    console.log(`Results: ${path}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Trap Pack report failed");
    process.exitCode = 1;
  }
}
