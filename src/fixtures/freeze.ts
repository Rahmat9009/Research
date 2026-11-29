import { lstat, mkdir, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { projectRoot, recordingsDirectory } from "../config.js";
import { diskArchive, loadManifest } from "../recordings/index.js";
import { atomicWrite, missing } from "../workspace/files.js";
import { frozenRunFiles } from "./snapshot.js";

async function checkDirectory(path: string, optional = false): Promise<boolean> {
  const info = await lstat(path).catch(error => {
    if (optional && missing(error)) return undefined;
    throw error;
  });
  if (info && !info.isDirectory()) throw new Error(`Expected a directory at ${path}`);
  return !!info;
}

async function recordingFiles(path: string, name: RegExp): Promise<string[]> {
  if (!await checkDirectory(path, true)) return [];
  const files = await readdir(path, { withFileTypes: true });
  if (files.some(file => !file.isFile() || !name.test(file.name))) {
    throw new Error(`Unexpected entry in ${path}`);
  }
  return files.map(file => file.name).sort();
}

async function freeze(): Promise<void> {
  const { values } = parseArgs({ options: { run: { type: "string" } } });
  const source = recordingsDirectory();
  await checkDirectory(source);
  const tests = join(projectRoot, "tests");
  const fixtures = join(tests, "fixtures");
  const target = join(fixtures, "recordings");
  await checkDirectory(tests);
  await checkDirectory(fixtures, true);
  await checkDirectory(target, true);
  const { signal } = new AbortController();
  const archive = diskArchive(source);
  const manifest = await loadManifest(archive, values.run, signal);
  const tracePath = join(projectRoot, "traces", manifest.traceFile);
  const trace = await readFile(tracePath, { encoding: "utf8", signal });
  const events = trace.trim().split("\n").map(line => JSON.parse(line));
  const start = events[0];
  if (start?.event !== "run_start" || start.mode !== "live" || start.runId !== manifest.id || start.fresh !== true ||
    !events.some(event => event.event === "run_end" && event.status === "completed") ||
    !events.some(event => event.event === "export_result" && event.briefId === "f" && event.status === "exported")) {
    throw new Error("Freeze requires a completed live run started with --fresh that exported brief f.");
  }
  const files = await frozenRunFiles(archive, manifest, trace, signal);
  const kinds = {
    http: /^[a-f0-9]{64}\.json$/,
    model: /^[a-f0-9]{64}\.json$/,
    runs: /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\.json$/,
    traces: /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\.jsonl$/,
  };
  const stale = [];
  for (const [kind, pattern] of Object.entries(kinds)) {
    for (const name of await recordingFiles(join(target, kind), pattern)) {
      if (!files.has(`${kind}/${name}`)) stale.push(join(target, kind, name));
    }
  }
  await mkdir(target, { recursive: true });
  for (const [path, content] of files) await atomicWrite(join(target, path), content, signal);
  for (const path of stale) await unlink(path);
  console.log(`Frozen run ${manifest.id} with ${files.size - 2} HTTP and model recordings`);
}

try {
  await freeze();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not freeze recordings");
  process.exitCode = 1;
}
