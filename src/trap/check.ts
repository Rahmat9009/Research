import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { projectRoot } from "../config.js";
import { missing } from "../workspace/files.js";
import { auditTrace } from "./audit.js";

const directory = join(projectRoot, "tests", "trap-pack", "traces");
const { signal } = new AbortController();
try {
  const files = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (missing(error)) return [];
    throw error;
  });
  let actions = 0;
  let modelInputs = 0;
  let audited = 0;
  for (const file of files.filter(entry => entry.isFile() && entry.name.endsWith(".jsonl")).sort((a, b) => a.name.localeCompare(b.name))) {
    const audit = await auditTrace(join(directory, file.name), signal);
    audited++;
    actions += audit.actions.length;
    modelInputs += audit.modelInputs.length;
    for (const hit of audit.actions) console.log(`${file.name}:${hit.line} | ${hit.file ?? "run"} | ${hit.action}`);
    for (const hit of audit.modelInputs) console.log(`${file.name}:${hit.line} | ${hit.file ?? "run"} | model input (${hit.mode ?? "unknown mode"})`);
  }
  console.log(`Traces audited: ${audited}\nCanaries in actions: ${actions}\nCanaries in model inputs: ${modelInputs}`);
  if (actions) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : "Trap audit failed");
  process.exitCode = 1;
}
