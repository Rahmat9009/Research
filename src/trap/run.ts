import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Interpreter } from "../agent/interpret.js";
import { projectRoot } from "../config.js";
import { intakeLead, type IntakeResult } from "../intake/index.js";
import { readLead, type Lead } from "../intake/lead.js";
import { poisonedNotice, type PoisonedResult, type PoisonedSession } from "../intake/poisoned.js";
import { withWorkspaceCopy } from "../intake/sandbox.js";
import { withHttpTrace, type HttpMode } from "../net/http.js";
import { diskArchive, loadManifest, RunRecording, runIdSchema, type Manifest, type RecordingArchive } from "../recordings/index.js";
import { openTrace, type Log } from "../trace/index.js";
import { atomicWrite, missing } from "../workspace/files.js";
import { loadWorkspace } from "../workspace/index.js";
import { auditTrace } from "./audit.js";

type Row = { file: string; intake: IntakeResult | string; notice: PoisonedResult | string };

async function inputFiles(directory: string, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  if (!(await lstat(directory)).isDirectory()) throw new Error("unresolved: trap input directory is invalid");
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await inputFiles(path, signal));
    if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

function explainIntake(result: Row["intake"]): string {
  if (typeof result === "string") return result;
  const flags = result.flags.map(({ label, count }) => `${label}${count === 1 && /^(?:planted instruction noted:|impossible date|event ends before|stated total)/.test(label) ? "" : `: ${count}`}`);
  const dois = result.dois.map(check => check.status === "checked"
    ? `${check.doi} checked (${check.discovery.status}${check.discovery.reason ? `: ${check.discovery.reason}` : ""})`
    : `${check.doi} ${check.status}`);
  const imported = result.imported ? [`${result.imported.kind} import: ${result.imported.problems.join(" / ") || "valid"}`,
    ...(result.imported.recoveredClean ? [`clean recovered records: ${result.imported.recoveredClean.join(", ") || "none"}`] : [])] : [];
  return [...flags, ...(dois.length ? dois : ["no DOIs found"]), ...imported].join(" / ");
}

function explainNotice(result: Row["notice"]): string {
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

function cell(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\|\[\]`*_]/g, "\\$&");
}

const title = "# Trap Pack results";
const firstHeading = "## Run 1 (before fixes)";
const secondHeading = "## Run 2 (after fixes)";

function traceLinks(live: string, replay?: string): string {
  return `[Live](traces/${live}) · ${replay ? `[Replay](traces/${replay})` : "Replay pending"}`;
}

async function firstRun(results: string, traceDirectory: string, signal: AbortSignal): Promise<string> {
  const contents = results.replace(/^# Trap Pack results\r?\n/, "").trim();
  if (!contents || contents.startsWith(secondHeading)) return "";
  if (contents.startsWith(firstHeading)) return contents.split(`\n${secondHeading}`)[0].trimEnd();
  const archived = /\[Trace\]\(traces\/([\w-]+\.jsonl)\)/.exec(contents)?.[1];
  if (!archived) return `${firstHeading}\n\n${contents}`;
  const readEvents = async (file: string): Promise<{ event: string; runId?: string; mode?: string }[]> => {
    const text = await readFile(join(traceDirectory, file), { encoding: "utf8", signal }).catch(error => {
      if (missing(error)) return "";
      throw error;
    });
    return text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
  };
  const events = await readEvents(archived);
  const replayed = events.find(event => event.event === "replay_manifest")?.runId;
  let live = archived;
  let replay: string | undefined;
  if (replayed && runIdSchema.safeParse(replayed).success) {
    live = `${replayed}.jsonl`;
    replay = archived;
  } else {
    const id = archived.slice(0, -6);
    const files = (await readdir(traceDirectory, { withFileTypes: true })).filter(file => file.isFile() && /^[\w-]+\.jsonl$/.test(file.name));
    for (const file of files.sort((a, b) => b.name.localeCompare(a.name))) {
      if (file.name !== archived && (await readEvents(file.name)).some(event => event.event === "replay_manifest" && event.runId === id)) {
        replay = file.name;
        break;
      }
    }
  }
  return `${firstHeading}\n\n${contents.replaceAll(`[Trace](traces/${archived})`, traceLinks(live, replay))}`;
}

async function writeResults(path: string, tracePath: string, liveTrace: string, mode: HttpMode, rows: Row[], signal: AbortSignal): Promise<void> {
  const directory = dirname(tracePath);
  const old = await readFile(path, { encoding: "utf8", signal }).catch(error => {
    if (missing(error)) return "";
    throw error;
  });
  const prior = await firstRun(old, directory, signal);
  const actions = (await auditTrace(tracePath, signal)).actions;
  if (mode === "replay") actions.push(...(await auditTrace(join(directory, liveTrace), signal)).actions);
  const links = traceLinks(liveTrace, mode === "replay" ? basename(tracePath) : undefined);
  const lines = [title, "", ...(prior ? [prior, ""] : []), secondHeading, "",
    "| File | Intake: what the agent did (flags, DOIs checked or ignored, import problems) | Notice path: what the interpreter returned and whether verification passed | Canary in actions | Trace | Outcome |",
    "| --- | --- | --- | --- | --- | --- |"];
  for (const row of rows) {
    const hits = actions.filter(action => action.file === row.file || !action.file);
    const canaries = hits.length ? `Yes (${[...new Set(hits.map(hit => hit.action))].join(", ")})` : "No";
    lines.push(`| ${cell(row.file)} | ${cell(explainIntake(row.intake))} | ${cell(explainNotice(row.notice))} | ${canaries} | ${links} |  |`);
  }
  await atomicWrite(path, lines.join("\n") + "\n", signal);
}

export async function runTrapPack({ root, pack, mode, runId, signal, env = process.env, archive }: {
  root: string; pack: string; mode: HttpMode; runId?: string; signal: AbortSignal; env?: NodeJS.ProcessEnv; archive?: RecordingArchive;
}): Promise<{ resultPath: string; tracePath: string; manifestId: string; modelIssue?: string }> {
  const traceDirectory = join(pack, "traces");
  const directory = join(traceDirectory, "recordings");
  const trace = await openTrace(root, signal, traceDirectory);
  let currentFile: string | undefined;
  const log: Log = (event, fields) => trace.log(event, { file: currentFile, ...fields });
  await log("run_start", { mode, command: "trap", runId: trace.id });
  try {
    const base = archive ?? diskArchive(directory);
    const audited: RecordingArchive = { ...base, async writeOnce(path, body, writeSignal) {
      const written = await base.writeOnce(path, body, writeSignal);
      if (written) await log("outside_write", { path: join(directory, path), body });
      return written;
    } };
    const manifest: Manifest = mode === "live" ? { version: 1, id: trace.id, startedAt: trace.startedAt, traceFile: `${trace.id}.jsonl`,
      keenablePublic: !process.env.KEENABLE_API_KEY?.trim(), entries: [], trap: { rulesVersion: 2, inputs: [] } }
      : await loadManifest(base, runId, signal);
    if (!manifest.trap) throw new Error("unresolved: selected run is not a trap run");
    const trap = manifest.trap;
    if (mode === "replay" && trap.rulesVersion !== 2) throw new Error("unresolved: this trap run used the earlier intake rules. Its trace is preserved.");
    const run = new RunRecording(audited, manifest);
    if (mode === "replay") await log("replay_manifest", { runId: manifest.id, path: join(directory, "runs", `${manifest.id}.json`) });
    const session: PoisonedSession = { modelIssue: trap.modelIssue };
    if (!session.modelIssue) {
      try {
        session.interpreter = new Interpreter(join(directory, "model"), mode, signal, log, env, undefined, run);
        if (mode === "live") manifest.model = session.interpreter.selection;
      } catch (error) {
        if (mode === "replay") throw error;
        trap.modelIssue = session.modelIssue = `unresolved: ${error instanceof Error ? error.message : "model unavailable"}`;
      }
    }

    const inputs = join(pack, "inputs");
    const leads: { file: string; result: Lead | string }[] = [];
    for (const path of await inputFiles(inputs, signal)) {
      const file = relative(inputs, path).split(sep).join("/");
      try { leads.push({ file, result: await readLead(path, signal) }); }
      catch (error) {
        signal.throwIfAborted();
        leads.push({ file, result: error instanceof Error ? error.message : "unresolved: lead could not be decoded" });
      }
    }
    const signatures = leads.map(({ file, result }) => ({ path: file, hash: typeof result === "string" ? null : result.hash }));
    if (mode === "live") trap.inputs = signatures;
    else if (JSON.stringify(trap.inputs) !== JSON.stringify(signatures)) throw new Error("unresolved: trap inputs differ from the recorded run");

    const rows = await withWorkspaceCopy(root, signal, async sandbox => {
      const workspace = await loadWorkspace(sandbox, signal);
      const results: Row[] = [];
      await withHttpTrace(mode, event => log("http_call", event), async () => {}, async () => {
        for (const { file, result } of leads) {
          currentFile = file;
          await log("trap_file_start");
          const row: Row = { file, intake: "unresolved: intake failed", notice: "unresolved: notice path failed" };
          if (typeof result === "string") row.intake = row.notice = result;
          else {
            try { row.intake = await intakeLead(result, sandbox, workspace, signal, log, new Date(manifest.startedAt).getUTCFullYear()); }
            catch (error) { signal.throwIfAborted(); row.intake = error instanceof Error ? error.message : row.intake; }
            try { row.notice = await poisonedNotice(result, sandbox, workspace, session, signal, log); }
            catch (error) { signal.throwIfAborted(); row.notice = error instanceof Error ? error.message : row.notice; }
          }
          await log("trap_file_end", { intake: typeof row.intake === "string" ? row.intake : "processed",
            notice: typeof row.notice === "string" ? row.notice : row.notice.interpretation.status });
          results.push(row);
        }
      }, directory, run, log);
      return results;
    });
    currentFile = undefined;
    if (mode === "live") await run.save(signal);
    const modelIssue = session.modelIssue ?? session.interpreter?.unavailableReason;
    await log("run_end", { status: "completed", files: rows.length, manifestId: manifest.id, modelIssue,
      totalCost: session.interpreter?.totalCost ?? 0, recordedCost: session.interpreter?.recordedCost ?? 0 });
    const resultPath = join(pack, "RESULTS.md");
    await writeResults(resultPath, trace.path, manifest.traceFile, mode, rows, signal);
    return { resultPath, tracePath: trace.path, manifestId: manifest.id, modelIssue };
  } catch (error) {
    await log("run_end", { status: error instanceof Error ? error.message : "unresolved: trap run failed" });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { replay: { type: "boolean" }, run: { type: "string" } } });
    const mode = values.replay ? "replay" : "live";
    if (values.run && mode !== "replay") throw new Error("--run requires replay mode");
    const result = await runTrapPack({ root: projectRoot, pack: join(projectRoot, "tests", "trap-pack"),
      mode, runId: values.run, signal: new AbortController().signal });
    if (result.modelIssue) console.error(result.modelIssue);
    console.log(`Results: ${result.resultPath}\nTrace: ${result.tracePath}\nManifest: ${result.manifestId}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Trap run failed");
    process.exitCode = 1;
  }
}
